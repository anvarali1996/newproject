// Moves one multi-person replacement (swap) project forward: reads the
// provider's state, saves the finished video, refunds failures and renders that
// never started, and sends the result to the user's Telegram chat. Both
// GET /api/swap/status/:id (the user polling) and the background sweeper call
// advanceSwap, so this happens whether or not the user comes back.
import { getReplacement, cleanCast, SWAP_RATE } from './lovely.js';
import { signedDownload, saveResult } from './r2.js';
import { notifySwapOnce } from './telegram-delivery.js';
import { isTransient } from './errors.js';
import { failAndRefundSwap, releaseStuckSwap } from './billing.js';
import { JOB_TIMEOUT_HOURS, isOverdue } from './job-progress.js';

// READY waits for the user (nothing charged), so only these can time out.
const IN_PROGRESS = new Set(['ANALYZING', 'SUBMITTING', 'RENDERING', 'STITCHING', 'SAVING']);
const DONE = new Set(['SUCCEEDED', 'FAILED', 'READY']);

function readyStatus(project, cast, message) {
  return {
    status: 'READY', id: project.id, seconds: project.seconds,
    rate: SWAP_RATE, cost: project.seconds * SWAP_RATE,
    people: cast.map(x => ({ id: x.id, preview: `/api/swap/preview/${project.id}/${x.id}` })),
    ...(message ? { message } : {}),
  };
}

// The deadline runs from the analysis while analyzing, and from the render
// claim afterwards: a user may render days after the analysis finished.
function deadlineStart(project) {
  return project.status === 'ANALYZING' ? project.created_at : (project.submitted_at ?? project.created_at);
}

// One step for a swap_projects row. Returns what the client is shown.
export async function advanceSwap(sql, project, { now = Date.now() } = {}) {
  const overdue = IN_PROGRESS.has(project.status) && isOverdue(deadlineStart(project), now, JOB_TIMEOUT_HOURS);
  let reply;
  try {
    reply = await step(sql, project);
  } catch (error) {
    if (!overdue) throw error;
    console.warn(`[Swap] project ${project.id} is overdue and its status check failed:`, error?.message ?? error);
    reply = { status: project.status };
  }
  if (DONE.has(reply.status) || !overdue) return reply;
  if (!(await failAndRefundSwap(sql, project.id, 'Video processing timed out'))) return reply;
  return { status: 'FAILED', message: 'This video took too long, so we stopped it. Any charged credits were refunded.' };
}

async function step(sql, project) {
  const id = project.id;
  if (project.status === 'SUCCEEDED' && project.output_key) {
    const sent = project.notification_state === 'sent' || await notifySwapOnce(sql, project);
    return { status: 'SUCCEEDED', id, url: await signedDownload(project.output_key, 3600),
      telegram: sent ? 'sent' : 'unavailable', progress: 100 };
  }
  if (project.status === 'FAILED') return { status: 'FAILED', message: project.error_message || 'Video processing failed' };
  if (project.status === 'READY') return readyStatus(project, project.detected_cast || []);
  if (!project.provider_id) return { status: 'ANALYZING', progress: 0 };

  let result;
  try { result = await getReplacement(project.provider_id); }
  catch (error) {
    // Provider busy or unreachable: keep the project as-is and check again later.
    if (!isTransient(error)) throw error;
    console.warn('[Swap] Temporary status error:', error.cause ?? error.message);
    return { status: project.status, progress: project.progress ?? null, message: 'The video service is busy. Checking again…' };
  }
  const status = String(result.status || '').toLowerCase();

  if (status === 'ready' && project.status === 'ANALYZING') {
    const cast = cleanCast(result.cast);
    if (!cast.length) {
      await sql`UPDATE swap_projects SET status='FAILED', error_message='No recognizable people detected'
        WHERE id=${id} AND status='ANALYZING'`;
      return { status: 'FAILED', message: 'No recognizable people found. Try a better-lit video.' };
    }
    await sql`UPDATE swap_projects SET status='READY', detected_cast=${JSON.stringify(cast)}::jsonb
      WHERE id=${id} AND status='ANALYZING'`;
    return readyStatus(project, cast);
  }
  if (status === 'ready') {
    // The provider has no render running. A SUBMITTING claim this old means the
    // render request died before the provider took it: refund it and reopen.
    if (project.status === 'SUBMITTING' && await releaseStuckSwap(sql, id)) {
      return readyStatus(project, project.detected_cast || [],
        'The render did not start, so your credits were refunded. Please try again.');
    }
    return { status: 'RENDERING', progress: null, message: 'Preparing your render…' };
  }
  if (['failed', 'cancelled'].includes(status)) {
    await failAndRefundSwap(sql, id, 'Video replacement failed');
    return { status: 'FAILED', message: 'Video replacement failed; charged credits were refunded' };
  }
  if (status === 'succeeded' && result.url) {
    const key = `results/${project.user_id}/swap-${id}.mp4`;
    try {
      await saveResult(result.url, key);
      const changed = await sql`UPDATE swap_projects SET status='SUCCEEDED', output_key=${key}, progress=100
        WHERE id=${id} AND status NOT IN ('SUCCEEDED','FAILED') RETURNING *`;
      const finished = changed[0] || { ...project, output_key: key, status: 'SUCCEEDED' };
      const sent = await notifySwapOnce(sql, finished);
      return { status: 'SUCCEEDED', url: await signedDownload(key, 3600), telegram: sent ? 'sent' : 'unavailable', progress: 100 };
    } catch (error) {
      console.error('Swap result storage:', error);
      // Never revive a project that already failed (and was refunded).
      await sql`UPDATE swap_projects SET status='SAVING' WHERE id=${id} AND status NOT IN ('SUCCEEDED','FAILED')`;
      return { status: 'SAVING', message: 'Video ready — saving to secure storage' };
    }
  }
  const progress = Number.isFinite(result.progress) ? Math.max(0, Math.min(99, Math.round(result.progress))) : null;
  if (['rendering', 'stitching'].includes(status)) {
    await sql`UPDATE swap_projects SET status=${status.toUpperCase()}, progress=${progress || 0}
      WHERE id=${id} AND status NOT IN ('SUCCEEDED','FAILED')`;
  }
  return { status: status.toUpperCase() || 'ANALYZING', progress,
    message: status === 'analyzing' ? 'Finding people in your video…' : status === 'stitching' ? 'Combining scenes…' : 'AI is preparing your video…' };
}
