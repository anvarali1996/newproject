// Every function here moves credits in ONE SQL statement, so the credit change
// and the job/project state change commit together or not at all. A crash or
// timeout between two separate statements can otherwise lose a refund, or
// charge a user for a job that was never recorded.

// A job still STARTING (no provider task ID) after this long belongs to a
// request that died (generate has maxDuration=60s), so its credits come back.
export const STUCK_JOB_MINUTES = 10;

// Debits the user and creates the job row atomically.
// Returns the remaining balance, or null if the user cannot afford it.
export async function debitAndCreateJob(sql, job) {
  const rows = await sql`
    WITH debit AS (
      UPDATE users SET credits = credits - ${job.cost}::int
      WHERE id = ${job.userId} AND credits >= ${job.cost}::int
      RETURNING credits
    ), created AS (
      INSERT INTO jobs (id, user_id, source_key, secondary_source_key, mode, prompt,
                        duration_seconds, cost, status, provider)
      SELECT ${job.id}::uuid, ${job.userId}::text, ${job.sourceKey}::text, ${job.secondaryKey}::text,
             ${job.mode}::text, ${job.prompt}::text, ${job.seconds}::int, ${job.cost}::int,
             'STARTING', ${job.provider}::text
      FROM debit
      RETURNING id
    )
    SELECT debit.credits AS remaining FROM debit, created`;
  return rows.length ? Number(rows[0].remaining) : null;
}

// Records the provider task a STARTING job is now running on. From here on the
// provider is working (and charging us), so a brief database error must not
// lose the task ID: the write is retried before the error is passed on.
// Returns false if the job is no longer STARTING (it was refunded meanwhile).
export async function recordTaskStarted(sql, jobId, taskId, { attempts = 3, delayMs = 400 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const rows = await sql`
        UPDATE jobs SET runway_id = ${taskId}::text, status = 'PENDING'
        WHERE id = ${jobId}::uuid AND status = 'STARTING' AND runway_id IS NULL
        RETURNING id`;
      return rows.length > 0;
    } catch (error) {
      if (attempt >= attempts) throw error;
      await new Promise(resolve => setTimeout(resolve, delayMs * attempt));
    }
  }
}

// Marks an unfinished job FAILED and refunds its cost exactly once.
// Returns true if this call performed the refund.
export async function failAndRefundJob(sql, jobId, message) {
  const rows = await sql`
    WITH failed AS (
      UPDATE jobs SET status = 'FAILED', error_message = ${message}::text
      WHERE id = ${jobId}::uuid AND status NOT IN ('FAILED', 'SUCCEEDED')
      RETURNING user_id, cost
    )
    UPDATE users u SET credits = u.credits + f.cost
    FROM failed f WHERE u.id = f.user_id
    RETURNING u.credits`;
  return rows.length > 0;
}

// Refunds a job whose start request died before the provider task ID was saved.
// Returns true if the job was stuck and has now been failed and refunded.
export async function refundStuckJob(sql, jobId) {
  const rows = await sql`
    WITH failed AS (
      UPDATE jobs SET status = 'FAILED', error_message = 'Generation could not start'
      WHERE id = ${jobId}::uuid AND status = 'STARTING' AND runway_id IS NULL
        AND created_at < now() - make_interval(mins => ${STUCK_JOB_MINUTES}::int)
      RETURNING user_id, cost
    )
    UPDATE users u SET credits = u.credits + f.cost
    FROM failed f WHERE u.id = f.user_id
    RETURNING u.credits`;
  return rows.length > 0;
}

// A swap still SUBMITTING this long after its claim belongs to a render request
// that died (/api/swap/render has maxDuration=45s) before the provider took it.
export const STUCK_SWAP_MINUTES = 10;

// Claims a READY project for rendering, once: concurrent clicks cannot both
// pass. submitted_at lets releaseStuckSwap tell a dead claim from a live one.
// Returns the claimed project row, or null.
export async function claimSwapForRender(sql, { projectId, userId }) {
  const rows = await sql`
    UPDATE swap_projects SET status = 'SUBMITTING', submitted_at = now()
    WHERE id = ${projectId}::uuid AND user_id = ${userId}::text AND status = 'READY'
    RETURNING *`;
  return rows[0] || null;
}

// Debits the user and records the charge on a SUBMITTING swap project atomically,
// so a later failure can always refund exactly what was taken.
// Returns the remaining balance, or null if the user cannot afford it.
export async function debitForSwap(sql, { projectId, userId, cost }) {
  const rows = await sql`
    WITH debit AS (
      UPDATE users SET credits = credits - ${cost}::int
      WHERE id = ${userId} AND credits >= ${cost}::int
        AND EXISTS (SELECT 1 FROM swap_projects
                    WHERE id = ${projectId}::uuid AND user_id = ${userId} AND status = 'SUBMITTING')
      RETURNING credits
    ), held AS (
      UPDATE swap_projects SET credits_charged = ${cost}::int
      FROM debit WHERE swap_projects.id = ${projectId}::uuid
      RETURNING swap_projects.id
    )
    SELECT debit.credits AS remaining FROM debit, held`;
  return rows.length ? Number(rows[0].remaining) : null;
}

// Render submission failed: give the charge back and let the user retry.
// Matches only while the project still holds this charge, so it cannot
// double-refund against the status poller's failure refund.
export async function releaseSwapCharge(sql, { projectId, userId, cost }) {
  await sql`
    WITH reset AS (
      UPDATE swap_projects SET status = 'READY', credits_charged = 0
      WHERE id = ${projectId}::uuid AND user_id = ${userId}
        AND status = 'SUBMITTING' AND credits_charged = ${cost}::int
      RETURNING user_id
    )
    UPDATE users u SET credits = u.credits + ${cost}::int
    FROM reset WHERE u.id = reset.user_id`;
}

// The render request died after claiming (and maybe charging) the project but
// before the provider accepted the render: refund what it holds and reopen it
// so the user can try again. Only the status route calls this, and only while
// the provider still reports the analysis as ready (no render running).
// The row lock and the status re-check make a concurrent poll refund nothing.
// Returns true if this call reopened the project.
export async function releaseStuckSwap(sql, projectId) {
  const rows = await sql`
    WITH stuck AS (
      SELECT id, user_id, credits_charged FROM swap_projects
      WHERE id = ${projectId}::uuid AND status = 'SUBMITTING'
        AND submitted_at < now() - make_interval(mins => ${STUCK_SWAP_MINUTES}::int)
      FOR UPDATE
    ), reset AS (
      UPDATE swap_projects p SET status = 'READY', credits_charged = 0, submitted_at = NULL
      FROM stuck s WHERE p.id = s.id AND p.status = 'SUBMITTING'
      RETURNING s.user_id, s.credits_charged
    ), refunded AS (
      UPDATE users u SET credits = u.credits + r.credits_charged
      FROM reset r WHERE u.id = r.user_id AND r.credits_charged > 0
      RETURNING u.id
    )
    SELECT (SELECT count(*) FROM reset)::int AS reopened`;
  return rows[0]?.reopened > 0;
}

// Provider reported failure (or it took too long): mark the project FAILED and
// refund whatever it holds, once. Returns true if this call failed the project.
export async function failAndRefundSwap(sql, projectId, message) {
  const rows = await sql`
    WITH failed AS (
      UPDATE swap_projects SET status = 'FAILED', error_message = ${message}::text
      WHERE id = ${projectId}::uuid AND status NOT IN ('FAILED', 'SUCCEEDED')
      RETURNING user_id, credits_charged
    ), refunded AS (
      UPDATE users u SET credits = u.credits + f.credits_charged
      FROM failed f WHERE u.id = f.user_id AND f.credits_charged > 0
      RETURNING u.id
    )
    SELECT (SELECT count(*) FROM failed)::int AS failed`;
  return rows[0]?.failed > 0;
}

// Telegram Stars: whether this order can still be paid, for pre_checkout_query.
// orderId must already be a validated UUID.
export async function isPayableOrder(sql, { orderId, userId, stars }) {
  const rows = await sql`
    SELECT 1 FROM topup_orders
    WHERE id = ${orderId}::uuid AND user_id = ${userId}::text
      AND stars = ${stars}::int AND status = 'pending'`;
  return rows.length === 1;
}

// Telegram Stars successful_payment: records the charge, marks the order paid
// and adds its credits in one statement. Telegram may deliver the same update
// more than once; the charge_id primary key makes the repeat a no-op.
// The sender and amount must match the stored order exactly.
// Returns true if this call credited the user. orderId must be a validated UUID.
export async function creditStarsPayment(sql, { chargeId, orderId, userId, stars }) {
  const rows = await sql`
    WITH inserted AS (
      INSERT INTO star_payments(charge_id, order_id, user_id, stars)
      SELECT ${chargeId}::text, o.id, o.user_id, o.stars FROM topup_orders o
      WHERE o.id = ${orderId}::uuid AND o.user_id = ${userId}::text
        AND o.stars = ${stars}::int AND o.status = 'pending'
      ON CONFLICT DO NOTHING
      RETURNING order_id
    ), paid AS (
      UPDATE topup_orders SET status = 'paid'
      WHERE id IN (SELECT order_id FROM inserted) AND status = 'pending'
      RETURNING user_id, credits
    )
    UPDATE users SET credits = users.credits + paid.credits
    FROM paid WHERE users.id = paid.user_id
    RETURNING users.id`;
  return rows.length > 0;
}
