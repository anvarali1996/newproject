-- Repair for a database where upgrade_v2.sql and/or upgrade_v2_2.sql never ran,
-- but later migrations did (typical sign: the Neon SQL Editor says
-- relation "swap_projects" does not exist, or buying credits fails).
-- Check first which tables you have:
--   SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1;
-- A complete database has credit_rates, jobs, rate_limits, referral_awards,
-- star_payments, swap_projects, topup_orders and users.
--
-- Do NOT re-run upgrade_v2.sql for this: it recreates jobs_mode_check with only
-- image/video/act, which fails on (or breaks) hd and text2img jobs.
--
-- This script only creates what is missing: the Stars payment tables, the swap
-- table, and swap_projects.submitted_at (upgrade_swap_submitted.sql). It does
-- not touch jobs, users or existing rows, and it is safe to run more than once.
-- Run it in Neon SQL Editor on the database in Vercel's DATABASE_URL.
BEGIN;
-- Telegram Stars payments (as in upgrade_v2.sql)
CREATE TABLE IF NOT EXISTS topup_orders (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  pack_id TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars > 0),
  credits INTEGER NOT NULL CHECK (credits > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS star_payments (
  charge_id TEXT PRIMARY KEY,
  order_id UUID UNIQUE NOT NULL REFERENCES topup_orders(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  stars INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS topup_user_idx ON topup_orders(user_id,created_at DESC);

-- Multi-person replacement (as in upgrade_v2_2.sql)
CREATE TABLE IF NOT EXISTS swap_projects (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  video_key TEXT NOT NULL,
  provider_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'ANALYZING',
  detected_cast JSONB NOT NULL DEFAULT '[]'::jsonb,
  seconds INTEGER,
  credits_charged INTEGER NOT NULL DEFAULT 0,
  image_keys JSONB NOT NULL DEFAULT '{}'::jsonb,
  output_key TEXT,
  error_message TEXT,
  progress INTEGER NOT NULL DEFAULT 0,
  notification_state TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS swap_projects_user_idx ON swap_projects(user_id,created_at DESC);
CREATE INDEX IF NOT EXISTS swap_projects_active_idx ON swap_projects(status) WHERE status IN ('ANALYZING','RENDERING','STITCHING','SAVING');

-- Stuck render refunds (as in upgrade_swap_submitted.sql)
ALTER TABLE swap_projects ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ;
COMMIT;
