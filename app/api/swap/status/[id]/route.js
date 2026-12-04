import {auth,jsonError} from '../../../../../lib/auth.js';
import {db} from '../../../../../lib/db.js';
import {badRequest} from '../../../../../lib/errors.js';
import {isUuid} from '../../../../../lib/ids.js';
import {advanceSwap} from '../../../../../lib/swap-progress.js';
export const runtime='nodejs';
export const maxDuration=120;

export async function GET(req,{params}){
  try{
    const user=auth(req);const {id}=await params;
    if(!isUuid(id))throw badRequest('Invalid analysis ID');
    const sql=db();
    const rows=await sql`SELECT * FROM swap_projects WHERE id=${id} AND user_id=${user.id}`;
    if(!rows.length)return Response.json({error:'Not found'},{status:404});
    return Response.json(await advanceSwap(sql,rows[0]));
  }catch(e){return jsonError(e);}
}
