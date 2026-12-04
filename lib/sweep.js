// Background sweeper, run on a schedule through GET /api/cron/sweep.
// The status routes only move work forward while a user is polling. Someone who
// closes the Mini App mid-generation would otherwise never get the result saved
// (the provider's link expires) or a failure refunded. The sweeper advances
// every unfinished job and swap exactly as the status routes do.
import { timingSafeEqual } from 'node:crypto';
import { advanceJob } from './job-progress.js';
import { advanceSwap } from './swap-progress.js';

// Leave fresh work to the user's own polling.
const MIN_AGE_MINUTES = 5;
export const SWEEP_LIMIT = 25;
// Stop starting new items after this long; one item can take ~90s (a video
// download) and the route has maxDuration=120.
export const SWEEP_BUDGET_MS = 25_000;

// Vercel Cron and our GitHub workflow both send "Authorization: Bearer <CRON_SECRET>".
export function isCronAuthorized(header, secret) {
  if (typeof secret !== 'string' || secret.length < 20) return false;
  const got = Buffer.from(String(header || ''));
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

function tally(summary, status) {
  summary.checked++;
  if (status === 'SUCCEEDED' || status === 'FAILED') summary[status.toLowerCase()]++;
  else summary.waiting++;
}

async function run(rows, advance, summary, outOfTime, label) {
  for (const row of rows) {
    if (outOfTime()) { summary.skipped = rows.length - summary.checked - summary.errors; break; }
    try { tally(summary, (await advance(row)).status); }
    catch (error) {
      summary.errors++;
      console.error(`[Sweep] ${label} ${row.id}:`, error?.message ?? error);
    }
  }
}

// Returns a summary of what it did. now and budgetMs are for tests.
export async function sweep(sql, { now = Date.now(), budgetMs = SWEEP_BUDGET_MS, limit = SWEEP_LIMIT } = {}) {
  const started = Date.now();
  const outOfTime = () => Date.now() - started >= budgetMs;
  const empty = () => ({ checked: 0, succeeded: 0, failed: 0, waiting: 0, errors: 0, skipped: 0 });
  const jobs = empty(), swaps = empty();

  // Oldest first, so work nearest its deadline is handled first.
  const jobRows = await sql`
    SELECT * FROM jobs
    WHERE status NOT IN ('SUCCEEDED', 'FAILED')
      AND created_at < now() - make_interval(mins => ${MIN_AGE_MINUTES}::int)
    ORDER BY created_at LIMIT ${limit}::int`;
  await run(jobRows, row => advanceJob(sql, row, { now }), jobs, outOfTime, 'job');

  // Unfinished swaps, plus finished ones whose video was never sent to Telegram.
  const swapRows = await sql`
    SELECT * FROM swap_projects
    WHERE (status IN ('ANALYZING', 'SUBMITTING', 'RENDERING', 'STITCHING', 'SAVING')
           OR (status = 'SUCCEEDED' AND output_key IS NOT NULL AND notification_state = 'pending'))
      AND created_at < now() - make_interval(mins => ${MIN_AGE_MINUTES}::int)
    ORDER BY created_at LIMIT ${limit}::int`;
  await run(swapRows, row => advanceSwap(sql, row, { now }), swaps, outOfTime, 'swap');

  return { jobs, swaps };
}
