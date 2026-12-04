// The job/swap progress steps and the background sweeper, against real SQL
// (PGlite) with every provider mocked through fetch. Nothing leaves the box.
import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb } from './support/pg.js';
import { advanceJob, JOB_TIMEOUT_HOURS } from '../lib/job-progress.js';
import { advanceSwap } from '../lib/swap-progress.js';
import { isCronAuthorized, sweep } from '../lib/sweep.js';

const HOUR = 3600 * 1000;
const RUNWAY = 'https://api.dev.runwayml.com/v1/tasks/';
const LOVELY = 'https://lovelyrouter.com/v1/videos/replacements/';
let sql, calls;

before(async () => { sql = await createDb(); });
beforeEach(t => {
  calls = [];
  Object.assign(process.env, {
    RUNWAY_API_KEY: 'test-runway', LOVELY_API_KEY: 'test-lovely',
    R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'AKIDEXAMPLE', R2_SECRET_ACCESS_KEY: 'secret', R2_BUCKET: 'bucket',
  });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
});

// replies: { [urlPrefix]: { status?, body? } }; DELETEs always get 204.
function mockProviders(t, replies) {
  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    url = String(url);
    calls.push({ url, method: init.method || 'GET' });
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    const key = Object.keys(replies).find(prefix => url.startsWith(prefix));
    if (!key) throw Error(`unexpected fetch ${url}`);
    const { status = 200, body = {} } = replies[key];
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  });
}
const deletes = () => calls.filter(c => c.method === 'DELETE').map(c => c.url);

const credits = async id => (await sql`SELECT credits FROM users WHERE id=${id}`)[0].credits;
async function user(credits = 0) {
  const id = `u${randomUUID().slice(0, 8)}`;
  await sql`INSERT INTO users(id,credits) VALUES (${id},${credits})`;
  return id;
}
// A job that was already charged `cost` credits, started `hoursAgo` hours ago.
async function job(userId, { hoursAgo = 1, status = 'PENDING', task = `task_${randomUUID().slice(0, 8)}`, cost = 5, ...rest } = {}) {
  const row = { id: randomUUID(), mode: 'image', provider: 'runway', output_key: null, ...rest };
  await sql`INSERT INTO jobs(id,user_id,source_key,mode,prompt,cost,status,provider,runway_id,output_key,created_at)
    VALUES (${row.id},${userId},'uploads/x/a.jpg',${row.mode},'Animate',${cost},${status},${row.provider},${task},${row.output_key},
            now() - make_interval(mins => ${Math.round(hoursAgo * 60)}::int))`;
  return (await sql`SELECT * FROM jobs WHERE id=${row.id}`)[0];
}
const jobStatus = async id => (await sql`SELECT status,error_message FROM jobs WHERE id=${id}`)[0];

test('isCronAuthorized needs the exact bearer secret, and a real secret configured', () => {
  const secret = 's'.repeat(24);
  assert.equal(isCronAuthorized(`Bearer ${secret}`, secret), true);
  for (const header of [null, '', secret, `Bearer ${secret}x`, `bearer ${secret}`]) assert.equal(isCronAuthorized(header, secret), false, String(header));
  assert.equal(isCronAuthorized('Bearer short', 'short'), false, 'too short to be a secret');
  assert.equal(isCronAuthorized('Bearer ', undefined), false);
});

test('advanceJob refunds a job the provider failed, and cancels it there', async t => {
  const u = await user(0), j = await job(u);
  mockProviders(t, { [RUNWAY]: { body: { status: 'FAILED' } } });
  const reply = await advanceJob(sql, j);
  assert.equal(reply.status, 'FAILED');
  assert.equal(await credits(u), 5);
  assert.deepEqual(deletes(), [RUNWAY + j.runway_id]);
});

test('advanceJob keeps waiting on a running job before the deadline', async t => {
  const u = await user(0), j = await job(u, { hoursAgo: JOB_TIMEOUT_HOURS - 1 });
  mockProviders(t, { [RUNWAY]: { body: { status: 'RUNNING' } } });
  assert.deepEqual(await advanceJob(sql, j), { status: 'RUNNING', message: 'AI is creating your video...', media: 'video' });
  assert.equal(await credits(u), 0);
  assert.equal((await jobStatus(j.id)).status, 'PENDING');
  assert.deepEqual(deletes(), []);
});

test('advanceJob gives up on a job past the deadline: refund once, cancel the task', async t => {
  const u = await user(0), j = await job(u, { hoursAgo: JOB_TIMEOUT_HOURS + 1 });
  mockProviders(t, { [RUNWAY]: { body: { status: 'RUNNING' } } });
  const reply = await advanceJob(sql, j);
  assert.equal(reply.status, 'FAILED');
  assert.match(reply.message, /took too long.*refunded/);
  assert.deepEqual(await jobStatus(j.id), { status: 'FAILED', error_message: 'Generation timed out' });
  assert.equal(await credits(u), 5);
  assert.deepEqual(deletes(), [RUNWAY + j.runway_id]);
  // The next check sees a finished job and refunds nothing more.
  assert.equal((await advanceJob(sql, (await sql`SELECT * FROM jobs WHERE id=${j.id}`)[0])).status, 'FAILED');
  assert.equal(await credits(u), 5);
});

test('a provider that keeps refusing holds credits only until the deadline', async t => {
  const u = await user(0);
  mockProviders(t, { [RUNWAY]: { status: 404, body: { error: 'Task not found' } } });
  const fresh = await job(u, { hoursAgo: 2 });
  await assert.rejects(advanceJob(sql, fresh), e => e.status === 502);
  assert.equal(await credits(u), 0);
  const old = await job(u, { hoursAgo: JOB_TIMEOUT_HOURS + 2 });
  assert.equal((await advanceJob(sql, old)).status, 'FAILED');
  assert.equal(await credits(u), 5);
});

test('advanceJob never refunds a job whose result is saved, however old', async t => {
  const u = await user(0), j = await job(u, { hoursAgo: 72, status: 'SUCCEEDED', output_key: 'results/x/y.mp4' });
  mockProviders(t, {});
  const reply = await advanceJob(sql, j);
  assert.equal(reply.status, 'SUCCEEDED');
  assert.match(reply.url, /results\/x\/y\.mp4/);
  assert.equal(await credits(u), 0);
  assert.equal(calls.length, 0);
});

// --- swaps ------------------------------------------------------------------
const providerId = () => `rpl_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
async function swap(userId, { status = 'RENDERING', createdHoursAgo = 1, submittedHoursAgo = null, charged = 24 } = {}) {
  const id = randomUUID();
  await sql`INSERT INTO swap_projects(id,user_id,video_key,provider_id,status,seconds,credits_charged,detected_cast,created_at,submitted_at)
    VALUES (${id},${userId},'uploads/x/v.mp4',${providerId()},${status},2,${charged},'[{"id":"p1","seconds":2}]',
      now() - make_interval(mins => ${Math.round(createdHoursAgo * 60)}::int),
      CASE WHEN ${submittedHoursAgo}::int IS NULL THEN NULL
           ELSE now() - make_interval(mins => ${Math.round((submittedHoursAgo ?? 0) * 60)}::int) END)`;
  return (await sql`SELECT * FROM swap_projects WHERE id=${id}`)[0];
}

test('advanceSwap times a render out from its claim, not from the analysis', async t => {
  mockProviders(t, { [LOVELY]: { body: { status: 'rendering', progress: 40 } } });
  const u = await user(0);
  // Analysed 3 days ago, rendering for an hour: keeps going.
  const recent = await swap(u, { createdHoursAgo: 72, submittedHoursAgo: 1 });
  assert.equal((await advanceSwap(sql, recent)).status, 'RENDERING');
  assert.equal(await credits(u), 0);
  // Rendering for over a day: stopped and refunded, once.
  const stuck = await swap(u, { createdHoursAgo: 72, submittedHoursAgo: JOB_TIMEOUT_HOURS + 1 });
  const reply = await advanceSwap(sql, stuck);
  assert.equal(reply.status, 'FAILED');
  assert.equal(await credits(u), 24);
  assert.equal((await sql`SELECT status FROM swap_projects WHERE id=${stuck.id}`)[0].status, 'FAILED');
});

test('advanceSwap leaves an old READY analysis alone: it waits for the user and holds no credits', async t => {
  mockProviders(t, {});
  const u = await user(0), ready = await swap(u, { status: 'READY', createdHoursAgo: 200, charged: 0 });
  assert.equal((await advanceSwap(sql, ready)).status, 'READY');
  assert.equal((await sql`SELECT status FROM swap_projects WHERE id=${ready.id}`)[0].status, 'READY');
  assert.equal(calls.length, 0);
});

test('a refunded swap is never revived by a late provider update', async t => {
  mockProviders(t, { [LOVELY]: { body: { status: 'rendering', progress: 50 } } });
  const u = await user(0), s = await swap(u, { submittedHoursAgo: 1 });
  await sql`UPDATE swap_projects SET status='FAILED' WHERE id=${s.id}`;
  await advanceSwap(sql, s); // stale row still says RENDERING
  assert.equal((await sql`SELECT status FROM swap_projects WHERE id=${s.id}`)[0].status, 'FAILED');
});

// --- the sweeper ------------------------------------------------------------
test('sweep advances only unfinished work older than a few minutes, and reports what it did', async t => {
  const db = await createDb(); // its own database, so other tests' rows do not count
  const u = `u${randomUUID().slice(0, 8)}`;
  await db`INSERT INTO users(id,credits) VALUES (${u},0)`;
  const add = (status, minutes, task) => db`INSERT INTO jobs(id,user_id,mode,prompt,cost,status,provider,runway_id,created_at)
    VALUES (${randomUUID()},${u},'image','Animate',5,${status},'runway',${task},now() - make_interval(mins => ${minutes}::int))`;
  await add('PENDING', 30, 'task_running');
  await add('PENDING', 60 * (JOB_TIMEOUT_HOURS + 1), 'task_overdue');
  await add('PENDING', 1, 'task_fresh');       // the user is probably still polling it
  await add('SUCCEEDED', 60, 'task_done');
  await add('FAILED', 60, 'task_failed');
  mockProviders(t, { [RUNWAY]: { body: { status: 'RUNNING' } } });

  const summary = await sweep(db);
  assert.deepEqual(summary.jobs, { checked: 2, succeeded: 0, failed: 1, waiting: 1, errors: 0, skipped: 0 });
  assert.deepEqual(summary.swaps, { checked: 0, succeeded: 0, failed: 0, waiting: 0, errors: 0, skipped: 0 });
  const polled = calls.filter(c => c.method === 'GET').map(c => c.url.slice(RUNWAY.length)).sort();
  assert.deepEqual(polled, ['task_overdue', 'task_running']);
  assert.equal((await db`SELECT credits FROM users WHERE id=${u}`)[0].credits, 5, 'only the overdue job is refunded');
});

test('sweep stops starting new work when its time budget is spent, and survives errors', async t => {
  const db = await createDb();
  const u = `u${randomUUID().slice(0, 8)}`;
  await db`INSERT INTO users(id,credits) VALUES (${u},0)`;
  for (let i = 0; i < 3; i++) {
    await db`INSERT INTO jobs(id,user_id,mode,prompt,cost,status,provider,runway_id,created_at)
      VALUES (${randomUUID()},${u},'image','Animate',5,'PENDING','runway',${`task_${i}`},now() - interval '1 hour')`;
  }
  mockProviders(t, { [RUNWAY]: { status: 401, body: { error: 'bad key' } } });
  const failing = await sweep(db);
  assert.equal(failing.jobs.errors, 3, 'each failure is counted and the rest still run');
  calls = [];
  const none = await sweep(db, { budgetMs: 0 });
  assert.equal(none.jobs.skipped, 3);
  assert.equal(calls.length, 0);
});
