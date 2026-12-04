// Called every 15 minutes by .github/workflows/sweep.yml (see README).
// Not a user endpoint: it needs "Authorization: Bearer <CRON_SECRET>".
import { db } from '../../../../lib/db.js';
import { isCronAuthorized, sweep } from '../../../../lib/sweep.js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function GET(req) {
  if (!process.env.CRON_SECRET) return Response.json({ error: 'CRON_SECRET is not set' }, { status: 503 });
  if (!isCronAuthorized(req.headers.get('authorization'), process.env.CRON_SECRET)) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  try {
    const summary = await sweep(db());
    console.log('[Sweep]', JSON.stringify(summary));
    return Response.json(summary);
  } catch (error) {
    console.error('[Sweep] failed:', error);
    return Response.json({ error: 'Sweep failed' }, { status: 500 });
  }
}
