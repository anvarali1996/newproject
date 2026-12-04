import { auth, jsonError } from '../../../../lib/auth.js';
import { db } from '../../../../lib/db.js';
import { badRequest } from '../../../../lib/errors.js';
import { isUuid } from '../../../../lib/ids.js';
import { advanceJob } from '../../../../lib/job-progress.js';

export const runtime = 'nodejs';
export const maxDuration = 120;

export async function GET(req, context) {
  try {
    const user = auth(req);
    const { id } = await context.params;
    if (!isUuid(id)) throw badRequest('Invalid job ID');
    const sql = db();
    // Only this user's own job.
    const rows = await sql`SELECT * FROM jobs WHERE id = ${id} AND user_id = ${user.id}`;
    if (!rows.length) return Response.json({ error: 'Job not found' }, { status: 404 });
    return Response.json(await advanceJob(sql, rows[0]));
  } catch (error) {
    return jsonError(error);
  }
}
