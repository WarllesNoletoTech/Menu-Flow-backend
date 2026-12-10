/** Bounded fan-out. Every task settles before its caller releases the tenant lease. */
export function queueLimit(value:unknown,fallback:number,max:number):number {
 const n=Number(value??fallback);return Number.isInteger(n)&&n>=1&&n<=max?n:fallback;
}
export const queueEnabled=()=>process.env.WHATSAPP_AI_QUEUE_V2!=='false';
export const queueLeaseMs=300_000;
export const queueHeartbeatMs=30_000;
export const queueRetryMs=10_000;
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
