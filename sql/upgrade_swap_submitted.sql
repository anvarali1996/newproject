-- Run once in Neon SQL Editor, on the same database as Vercel's DATABASE_URL,
-- after upgrade_text_image.sql, and BEFORE deploying the code that uses it
-- (/api/swap/render writes this column; without it every render fails).
--
-- When a render starts, the project is claimed (status SUBMITTING) and the
-- user is charged. If that request dies before the provider accepts the
-- render (e.g. a timeout), the project used to stay SUBMITTING with the
-- credits held forever. submitted_at lets the status route see that the
-- claim is stale, refund it and reopen the project.
ALTER TABLE swap_projects ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;

-- Projects already stuck count from now, so they are refunded a few minutes
-- after this migration instead of racing a render that is in flight right now.
UPDATE swap_projects SET submitted_at = now()
WHERE status = 'SUBMITTING' AND submitted_at IS NULL;
