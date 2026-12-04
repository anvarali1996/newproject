// Moves one generation job forward: asks its provider how it is going, saves a
// finished result to R2, refunds a failure. Both GET /api/status/:id (the user
// polling) and the background sweeper (user gone) call advanceJob, so a result
// is saved and a failure refunded whether or not the user comes back.
import { DEFAULT_PROVIDER, cleanupTask, pollTask } from './providers/index.js';
import { downloadResult, imageKind, saveResult, saveResultBytes, signedDownload } from './r2.js';
import { isTransient } from './errors.js';
import { failAndRefundJob, refundStuckJob } from './billing.js';

const MAX_IMAGE_RESULT_BYTES = 20 * 1024 * 1024;
const DONE = new Set(['SUCCEEDED', 'FAILED']);

// A job still unfinished this long after it started is given up on: refunded,
// and the provider task cancelled. Generations take minutes; by now the
// provider's output link has usually expired, so the result cannot be saved.
export const JOB_TIMEOUT_HOURS = 24;

export function isOverdue(since, now = Date.now(), hours = JOB_TIMEOUT_HOURS) {
  const started = new Date(since).getTime();
  return Number.isFinite(started) && now - started > hours * 3600 * 1000;
}

// One step for a job row. Returns what the client is shown:
// { status, media: 'video' | 'image', url?, message? }
export async function advanceJob(sql, job, { now = Date.now() } = {}) {
  const media = job.mode === 'text2img' ? 'image' : 'video';
  const overdue = isOverdue(job.created_at, now);
  let reply;
  try {
    reply = { ...(await step(sql, job, media)), media };
  } catch (error) {
    // A provider that keeps refusing (e.g. it lost the task) would otherwise
    // hold the user's credits for ever: past the deadline it ends the job.
    if (!overdue) throw error;
    console.warn(`[VisionAI] job ${job.id} is overdue and its status check failed:`, error?.message ?? error);
    reply = { status: 'RUNNING', media };
  }
  if (DONE.has(reply.status) || !overdue) return reply;
  // false: it finished (or was refunded) in the meantime, so leave it.
  if (!(await failAndRefundJob(sql, job.id, 'Generation timed out'))) return reply;
  if (job.runway_id) await cleanupTask(job.provider || DEFAULT_PROVIDER, job.runway_id);
  return { status: 'FAILED', media, message: `This ${media} took too long, so we stopped it. Your credits were refunded.` };
}

async function step(sql, job, media) {
  const id = job.id;
  // Already saved to R2.
  if (job.output_key) return { status: 'SUCCEEDED', url: await signedDownload(job.output_key, 3600) };
  if (job.status === 'FAILED') return { status: 'FAILED', message: job.error_message || `The ${media} could not be created` };

  // No provider task ID yet.
  if (!job.runway_id) {
    // The start request died before saving the provider task: give credits back.
    if (await refundStuckJob(sql, id)) return { status: 'FAILED', message: 'Generation could not start. Credits refunded.' };
    return { status: 'STARTING', message: `Starting ${media} generation...` };
  }

  // Ask the provider that started the job (runway_id holds any provider's task ID).
  const provider = job.provider || DEFAULT_PROVIDER;
  let task;
  try {
    task = await pollTask(provider, job.runway_id);
  } catch (error) {
    // Temporary 429/5xx or a timeout: the job goes on, check again next time.
    if (isTransient(error)) {
      console.warn(`[${provider}] Temporary status error:`, error.cause ?? error.message);
      return { status: 'RUNNING', message: `The AI service is busy. Checking your ${media} again...` };
    }
    throw error;
  }

  // The provider really failed or cancelled it: refund exactly once (atomic).
  if (task.state === 'FAILED') {
    await failAndRefundJob(sql, id, `${provider} generation failed`);
    await cleanupTask(provider, job.runway_id);
    return { status: 'FAILED', message: 'Generation failed. Credits refunded.' };
  }
  if (task.state !== 'SUCCEEDED') return { status: task.state, message: `AI is creating your ${media}...` };
  // Done, but the download link has not arrived yet.
  if (!task.outputUrl && !task.outputBytes) {
    return { status: 'RUNNING', message: `Your ${media} is ready. Waiting for download URL...` };
  }

  try {
    // Save the result to R2 and mark the job SUCCEEDED.
    let resultKey;
    if (media === 'image') {
      const bytes = task.outputBytes || await downloadResult(task.outputUrl, MAX_IMAGE_RESULT_BYTES);
      // The file type comes from the bytes, so the stored name and type are always right.
      const kind = imageKind(bytes);
      if (!kind) {
        await failAndRefundJob(sql, id, `${provider} returned an unreadable image`);
        await cleanupTask(provider, job.runway_id);
        return { status: 'FAILED', message: 'Generation failed. Credits refunded.' };
      }
      resultKey = `results/${job.user_id}/${id}.${kind.ext}`;
      await saveResultBytes(bytes, resultKey, kind.type);
    } else {
      resultKey = `results/${job.user_id}/${id}.mp4`;
      if (task.outputBytes) await saveResultBytes(task.outputBytes, resultKey);
      else await saveResult(task.outputUrl, resultKey);
    }
    await sql`UPDATE jobs SET status = 'SUCCEEDED', output_key = ${resultKey}
      WHERE id = ${id} AND status <> 'FAILED'`;
    // Saved on our side: the provider's copy (inputs + output) is no longer needed.
    await cleanupTask(provider, job.runway_id);
    return { status: 'SUCCEEDED', url: await signedDownload(resultKey, 3600) };
  } catch (error) {
    // The result is not generated again; saving is retried on the next check.
    console.error('[VisionAI] Result saving failed:', error);
    return { status: 'SAVING', message: `Your ${media} is ready. Saving to storage...` };
  }
}
