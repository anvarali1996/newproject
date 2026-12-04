// Runs the credit SQL against a real Postgres engine (PGlite, in-process) with
// the project's own migrations, so billing regressions fail CI, not users.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createDb } from './support/pg.js';
import * as B from '../lib/billing.js';

let sql;
const credits = async id => (await sql`SELECT credits FROM users WHERE id=${id}`)[0].credits;
const user = async credits => { const id = `u${randomUUID().slice(0, 8)}`; await sql`INSERT INTO users(id,credits) VALUES (${id},${credits})`; return id; };
const job = (userId, o = {}) => ({ id: randomUUID(), userId, sourceKey: `uploads/${userId}/a.jpg`, secondaryKey: null,
  mode: 'image', prompt: 'Animate it', seconds: 5, cost: 5, provider: 'runway', ...o });
const project = async (userId, status = 'SUBMITTING') => {
  const id = randomUUID();
  await sql`INSERT INTO swap_projects(id,user_id,video_key,seconds,status) VALUES (${id},${userId},'k',4,${status})`;
  return id;
};

before(async () => { sql = await createDb(); });

test('debitAndCreateJob charges and records the job together', async () => {
  const u = await user(20), j = job(u);
  assert.equal(await B.debitAndCreateJob(sql, j), 15);
  assert.equal((await sql`SELECT status FROM jobs WHERE id=${j.id}`)[0].status, 'STARTING');
});

test('upgrade_text_image allows text2img jobs with no source file or duration, at 1 credit per image', async () => {
  const u = await user(5), j = job(u, { mode: 'text2img', sourceKey: null, seconds: null, cost: 1, provider: 'gemini' });
  assert.equal(await B.debitAndCreateJob(sql, j), 4);
  const [row] = await sql`SELECT mode,provider,source_key,duration_seconds FROM jobs WHERE id=${j.id}`;
  assert.deepEqual([row.mode, row.provider, row.source_key, row.duration_seconds], ['text2img', 'gemini', null, null]);
  const [{ credits_per_second }] = await sql`SELECT credits_per_second FROM credit_rates WHERE mode='text2img'`;
  assert.equal(Number(credits_per_second), 1);
  assert.equal(await B.failAndRefundJob(sql, j.id, 'gemini generation failed'), true);
  assert.equal(await credits(u), 5);
});

test('debitAndCreateJob with too few credits charges nothing and creates nothing', async () => {
  const u = await user(3), j = job(u, { cost: 10 });
  assert.equal(await B.debitAndCreateJob(sql, j), null);
  assert.equal(await credits(u), 3);
  assert.equal((await sql`SELECT count(*)::int AS n FROM jobs WHERE id=${j.id}`)[0].n, 0);
});

test('upgrade_omni allows hd jobs and prices hd at 2 credits per second', async () => {
  const u = await user(20), j = job(u, { mode: 'hd', cost: 10, provider: 'omni' });
  assert.equal(await B.debitAndCreateJob(sql, j), 10);
  assert.equal((await sql`SELECT mode,provider FROM jobs WHERE id=${j.id}`)[0].provider, 'omni');
  const [{ credits_per_second }] = await sql`SELECT credits_per_second FROM credit_rates WHERE mode='hd'`;
  assert.equal(Number(credits_per_second), 2);
});

test('a failed job insert rolls the debit back (credits were lost before)', async () => {
  const u = await user(20);
  await assert.rejects(B.debitAndCreateJob(sql, job(u, { mode: 'bogus' })));
  assert.equal(await credits(u), 20);
});

test('failAndRefundJob refunds exactly once', async () => {
  const u = await user(20), j = job(u);
  await B.debitAndCreateJob(sql, j);
  assert.equal(await B.failAndRefundJob(sql, j.id, 'Task could not start'), true);
  assert.equal(await B.failAndRefundJob(sql, j.id, 'again'), false);
  assert.equal(await credits(u), 20);
});

test('failAndRefundJob never refunds a succeeded job', async () => {
  const u = await user(20), j = job(u);
  await B.debitAndCreateJob(sql, j);
  await sql`UPDATE jobs SET status='SUCCEEDED' WHERE id=${j.id}`;
  assert.equal(await B.failAndRefundJob(sql, j.id, 'x'), false);
  assert.equal(await credits(u), 15);
});

test('refundStuckJob refunds only old STARTING jobs without a provider task', async () => {
  const u = await user(20), fresh = job(u), started = job(u);
  await B.debitAndCreateJob(sql, fresh);
  assert.equal(await B.refundStuckJob(sql, fresh.id), false, 'a fresh job may still be starting');
  await sql`UPDATE jobs SET created_at=now()-interval '11 minutes' WHERE id=${fresh.id}`;
  assert.equal(await B.refundStuckJob(sql, fresh.id), true);
  assert.equal(await B.refundStuckJob(sql, fresh.id), false);

  await B.debitAndCreateJob(sql, started);
  await sql`UPDATE jobs SET created_at=now()-interval '1 hour', runway_id='task_1', status='PENDING' WHERE id=${started.id}`;
  assert.equal(await B.refundStuckJob(sql, started.id), false, 'job with a provider task is not stuck');
  assert.equal(await credits(u), 15);
});

test('recordTaskStarted saves the provider task on a STARTING job, once', async () => {
  const u = await user(20), j = job(u);
  await B.debitAndCreateJob(sql, j);
  assert.equal(await B.recordTaskStarted(sql, j.id, 'task_1'), true);
  const [row] = await sql`SELECT status,runway_id FROM jobs WHERE id=${j.id}`;
  assert.deepEqual([row.status, row.runway_id], ['PENDING', 'task_1']);
  assert.equal(await B.recordTaskStarted(sql, j.id, 'task_2'), false, 'never overwrites a recorded task');
  const failed = job(u);
  await B.debitAndCreateJob(sql, failed);
  await B.failAndRefundJob(sql, failed.id, 'x');
  assert.equal(await B.recordTaskStarted(sql, failed.id, 'task_3'), false, 'a refunded job gets no task');
});

test('recordTaskStarted retries a failed write, then gives up with the error', async () => {
  const u = await user(20), j = job(u);
  await B.debitAndCreateJob(sql, j);
  let calls = 0;
  const flaky = failures => async (...args) => { calls++; if (calls <= failures) throw Error('connection reset'); return sql(...args); };
  assert.equal(await B.recordTaskStarted(flaky(2), j.id, 'task_ok', { delayMs: 1 }), true);
  assert.equal(calls, 3);
  calls = 0;
  const other = job(u);
  await B.debitAndCreateJob(sql, other);
  await assert.rejects(B.recordTaskStarted(flaky(9), other.id, 'task_x', { delayMs: 1 }), /connection reset/);
  assert.equal(calls, 3);
});

test('debitForSwap records the charge on the project atomically', async () => {
  const u = await user(10), p = await project(u);
  assert.equal(await B.debitForSwap(sql, { projectId: p, userId: u, cost: 8 }), 2);
  assert.equal((await sql`SELECT credits_charged FROM swap_projects WHERE id=${p}`)[0].credits_charged, 8);
});

test('debitForSwap refuses unaffordable, unclaimed or foreign projects', async () => {
  const u = await user(10), other = await user(10), p = await project(u);
  assert.equal(await B.debitForSwap(sql, { projectId: p, userId: u, cost: 50 }), null);
  assert.equal(await B.debitForSwap(sql, { projectId: p, userId: other, cost: 1 }), null);
  const ready = await project(u, 'READY');
  assert.equal(await B.debitForSwap(sql, { projectId: ready, userId: u, cost: 1 }), null);
  assert.equal(await credits(u), 10);
  assert.equal(await credits(other), 10);
  assert.equal((await sql`SELECT credits_charged FROM swap_projects WHERE id=${p}`)[0].credits_charged, 0);
});

test('releaseSwapCharge refunds once and reopens the project', async () => {
  const u = await user(10), p = await project(u);
  await B.debitForSwap(sql, { projectId: p, userId: u, cost: 8 });
  await B.releaseSwapCharge(sql, { projectId: p, userId: u, cost: 8 });
  await B.releaseSwapCharge(sql, { projectId: p, userId: u, cost: 8 });
  assert.equal(await credits(u), 10);
  const row = (await sql`SELECT status,credits_charged FROM swap_projects WHERE id=${p}`)[0];
  assert.deepEqual([row.status, row.credits_charged], ['READY', 0]);
});

test('failAndRefundSwap refunds once and blocks a later release', async () => {
  const u = await user(10), p = await project(u);
  await B.debitForSwap(sql, { projectId: p, userId: u, cost: 6 });
  await B.failAndRefundSwap(sql, p, 'Video replacement failed');
  await B.failAndRefundSwap(sql, p, 'Video replacement failed');
  await B.releaseSwapCharge(sql, { projectId: p, userId: u, cost: 6 });
  assert.equal(await credits(u), 10);
});

test('failAndRefundSwap on an uncharged analysis refunds nothing', async () => {
  const u = await user(10), p = await project(u, 'ANALYZING');
  await B.failAndRefundSwap(sql, p, 'x');
  assert.equal(await credits(u), 10);
  assert.equal((await sql`SELECT status FROM swap_projects WHERE id=${p}`)[0].status, 'FAILED');
});

const submittedAgo = (id, minutes) =>
  sql`UPDATE swap_projects SET submitted_at = now() - make_interval(mins => ${minutes}::int) WHERE id=${id}`;
const swapRow = async id => (await sql`SELECT status,credits_charged,submitted_at FROM swap_projects WHERE id=${id}`)[0];

test('claimSwapForRender claims a READY project once and stamps the time', async () => {
  const u = await user(10), other = await user(10), p = await project(u, 'READY');
  assert.equal(await B.claimSwapForRender(sql, { projectId: p, userId: other }), null, 'not their project');
  const claimed = await B.claimSwapForRender(sql, { projectId: p, userId: u });
  assert.equal(claimed.id, p);
  assert.equal(claimed.status, 'SUBMITTING');
  assert.ok(claimed.submitted_at, 'submitted_at is set');
  assert.equal(await B.claimSwapForRender(sql, { projectId: p, userId: u }), null, 'second click claims nothing');
});

test('releaseStuckSwap refunds a stale claim once and reopens the project', async () => {
  const u = await user(10), p = await project(u, 'READY');
  await B.claimSwapForRender(sql, { projectId: p, userId: u });
  await B.debitForSwap(sql, { projectId: p, userId: u, cost: 8 });
  assert.equal(await B.releaseStuckSwap(sql, p), false, 'a fresh claim may still be in flight');
  assert.equal(await credits(u), 2);
  await submittedAgo(p, B.STUCK_SWAP_MINUTES + 1);
  assert.equal(await B.releaseStuckSwap(sql, p), true);
  assert.equal(await B.releaseStuckSwap(sql, p), false, 'refunds only once');
  assert.equal(await credits(u), 10);
  const row = await swapRow(p);
  assert.deepEqual([row.status, row.credits_charged, row.submitted_at], ['READY', 0, null]);
  // The reopened project can be rendered (and charged) again.
  assert.ok(await B.claimSwapForRender(sql, { projectId: p, userId: u }));
  assert.equal(await B.debitForSwap(sql, { projectId: p, userId: u, cost: 8 }), 2);
});

test('releaseStuckSwap reopens a stale claim that was never charged, refunding nothing', async () => {
  const u = await user(10), p = await project(u, 'READY');
  await B.claimSwapForRender(sql, { projectId: p, userId: u });
  await submittedAgo(p, B.STUCK_SWAP_MINUTES + 1);
  assert.equal(await B.releaseStuckSwap(sql, p), true);
  assert.equal(await credits(u), 10);
  assert.equal((await swapRow(p)).status, 'READY');
});

test('releaseStuckSwap leaves started, finished and pre-migration projects alone', async () => {
  const u = await user(10);
  for (const status of ['RENDERING', 'SUCCEEDED', 'FAILED']) {
    const p = await project(u, status);
    await sql`UPDATE swap_projects SET credits_charged=5 WHERE id=${p}`;
    await submittedAgo(p, 60);
    assert.equal(await B.releaseStuckSwap(sql, p), false, status);
    assert.equal((await swapRow(p)).status, status);
  }
  const legacy = await project(u, 'SUBMITTING'); // submitted_at NULL
  assert.equal(await B.releaseStuckSwap(sql, legacy), false);
  assert.equal(await credits(u), 10);
});

const order = async (userId, { stars = 100, credits = 10 } = {}) => {
  const id = randomUUID();
  await sql`INSERT INTO topup_orders(id,user_id,pack_id,stars,credits) VALUES (${id},${userId},'starter',${stars},${credits})`;
  return id;
};

test('creditStarsPayment credits a matching order exactly once, even if Telegram repeats the update', async () => {
  const u = await user(0), o = await order(u);
  assert.equal(await B.isPayableOrder(sql, { orderId: o, userId: u, stars: 100 }), true);
  const pay = { chargeId: `ch_${randomUUID()}`, orderId: o, userId: u, stars: 100 };
  assert.equal(await B.creditStarsPayment(sql, pay), true);
  assert.equal(await B.creditStarsPayment(sql, pay), false);
  assert.equal(await credits(u), 10);
  assert.equal((await sql`SELECT status FROM topup_orders WHERE id=${o}`)[0].status, 'paid');
  assert.equal(await B.isPayableOrder(sql, { orderId: o, userId: u, stars: 100 }), false);
});

test('creditStarsPayment refuses a wrong amount, a wrong payer or a second charge for a paid order', async () => {
  const u = await user(0), other = await user(0), o = await order(u);
  assert.equal(await B.isPayableOrder(sql, { orderId: o, userId: u, stars: 1 }), false);
  assert.equal(await B.isPayableOrder(sql, { orderId: o, userId: other, stars: 100 }), false);
  assert.equal(await B.creditStarsPayment(sql, { chargeId: `ch_${randomUUID()}`, orderId: o, userId: u, stars: 1 }), false);
  assert.equal(await B.creditStarsPayment(sql, { chargeId: `ch_${randomUUID()}`, orderId: o, userId: other, stars: 100 }), false);
  assert.equal(await B.creditStarsPayment(sql, { chargeId: `ch_${randomUUID()}`, orderId: o, userId: u, stars: 100 }), true);
  assert.equal(await B.creditStarsPayment(sql, { chargeId: `ch_${randomUUID()}`, orderId: o, userId: u, stars: 100 }), false);
  assert.equal(await credits(u), 10);
  assert.equal(await credits(other), 0);
  assert.equal(await B.isPayableOrder(sql, { orderId: randomUUID(), userId: u, stars: 100 }), false);
});
