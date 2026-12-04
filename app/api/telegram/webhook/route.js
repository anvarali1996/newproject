import { timingSafeEqual } from 'node:crypto';
import { db } from '../../../../lib/db.js';
import { isUuid } from '../../../../lib/ids.js';
import { creditStarsPayment, isPayableOrder } from '../../../../lib/billing.js';
export const runtime='nodejs';

function equalSecret(a,b){
  if(!a||!b)return false;
  const x=Buffer.from(a),y=Buffer.from(b);
  return x.length===y.length&&timingSafeEqual(x,y);
}
async function telegram(method,data){
  const r=await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${method}`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(8000)
  });
  const result=await r.json();
  if(!result.ok)throw Error(`Telegram ${method} failed`);
}
export async function POST(req){
  if(!equalSecret(req.headers.get('x-telegram-bot-api-secret-token'),process.env.TELEGRAM_WEBHOOK_SECRET))
    return new Response('Unauthorized',{status:401});
  try{
    const update=await req.json(),sql=db();
    if(update.pre_checkout_query){
      const q=update.pre_checkout_query;
      // Payloads are our order UUIDs; comparing as uuid (not id::text) uses the primary key.
      const ok=isUuid(q.invoice_payload)&&!!q.from?.id&&q.currency==='XTR'&&
        await isPayableOrder(sql,{orderId:q.invoice_payload,userId:String(q.from.id),stars:q.total_amount});
      await telegram('answerPreCheckoutQuery',{
        pre_checkout_query_id:q.id,ok,
        ...(ok?{}:{error_message:'Order not found or already paid. Please try a new purchase.'})
      });
      return Response.json({ok:true});
    }
    if(update.message?.successful_payment){
      const pay=update.message.successful_payment;
      const sender=String(update.message.from?.id||'');
      const charge=pay.telegram_payment_charge_id;
      if(pay.currency!=='XTR'||!sender||!charge||!isUuid(pay.invoice_payload)){
        console.error('[Telegram Stars webhook] PAID BUT NOT CREDITED - unexpected payment, review manually',
          {charge,order:pay.invoice_payload,user:sender,currency:pay.currency,stars:pay.total_amount});
        return Response.json({ok:true});
      }
      const credited=await creditStarsPayment(sql,{chargeId:charge,orderId:pay.invoice_payload,userId:sender,stars:pay.total_amount});
      if(!credited){
        // A duplicate webhook is expected; a paid charge that matched no order means
        // the user paid Stars and got nothing, so it must be visible for a manual fix.
        const seen=await sql`SELECT 1 FROM star_payments WHERE charge_id=${charge}`;
        if(!seen.length)console.error('[Telegram Stars webhook] PAID BUT NOT CREDITED - review manually',
          {charge,order:pay.invoice_payload,user:sender,stars:pay.total_amount});
      }
      return Response.json({ok:true});
    }
    return Response.json({ok:true});
  }catch(e){
    console.error('[Telegram Stars webhook]',e);
    return new Response('Temporary error',{status:500});
  }
}
