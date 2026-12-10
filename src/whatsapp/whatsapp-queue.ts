/** Bounded fan-out. Every task settles before its caller releases the tenant lease. */
export function queueLimit(value:unknown,fallback:number,max:number):number {
 const n=Number(value??fallback);return Number.isInteger(n)&&n>=1&&n<=max?n:fallback;
}
export const queueEnabled=()=>process.env.WHATSAPP_AI_QUEUE_V2!=='false';
export const queueLeaseMs=300_000;
export const queueHeartbeatMs=30_000;
export const queueRetryMs=10_000;
export const queueMaxAttempts=6;
/** Full jitter is bounded away from zero so a rejected provider never creates a hot loop. */
export function queueRetryDelay(attempt:number,retryAfterMs=0,random=Math.random):number {
 const exponent=Math.max(0,Math.min(8,Math.floor(attempt)-1));
 const ceiling=Math.min(60_000,queueRetryMs*2**exponent);
 const providerDelay=Number.isFinite(retryAfterMs)&&Number.isSafeInteger(Math.ceil(retryAfterMs))?Math.max(0,retryAfterMs):0;
 return Math.max(providerDelay,Math.round(ceiling*(0.5+Math.min(1,Math.max(0,random()))*0.5)));
}
export function retryAfterMilliseconds(value:string|null,now=Date.now()):number {
 if(!value)return 0;const seconds=Number(value);
 const delay=Number.isFinite(seconds)?seconds*1000:Date.parse(value)-now;
 return Number.isFinite(delay)&&Number.isSafeInteger(Math.ceil(delay))?Math.max(0,delay):0;
}
/** Only successful/explicitly cancelled records expire. Unknown sends and failures need review. */
export const expirableMessageStatuses=['received','sent','delivered','read','cancelled'];
export function messageRetention(status:string,now=Date.now()):Record<string,Date> {
 return expirableMessageStatuses.includes(status)?{retentionExpiresAt:new Date(now+30*24*60*60*1000)}:{};
}
export async function parallelQueue<T>(rows:readonly T[],limit:number,task:(row:T)=>Promise<void>,onError:(error:unknown)=>void=()=>{}):Promise<void>{
 let next=0;
 await Promise.all(Array.from({length:Math.min(Math.max(1,limit),rows.length)},async()=>{
  while(next<rows.length){const row=rows[next++];try{await task(row);}catch(error){try{onError(error);}catch{/* logging must not release a live lease */}}}
 }));
}
/** Rotation prevents a stable ordering of tenant IDs from starving shops beyond the batch. */
export function rotateQueue<T>(rows:readonly T[],offset:number,count:number):T[]{
 if(!rows.length)return [];const start=offset%rows.length;return [...rows.slice(start),...rows.slice(0,start)].slice(0,count);
}
export const interruptedTurnText='Houve uma interrupção no atendimento. Vou manter os dados registrados. Antes de repetir um pedido, podemos conferir seu carrinho ou o status do último pedido. Como prefere continuar?';
