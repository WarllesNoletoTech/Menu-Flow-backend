import { createHash } from 'node:crypto';
export const MAX_SETTLEMENT_ENTRIES=2000;
export type SettlementRow={_id:unknown;amount:number;type:string;at:Date};
export type SettlementScope={restaurantId:string;driver:string;start:string;end:string};
export function settlementSnapshot(scope:SettlementScope,entries:readonly SettlementRow[]){
  if(entries.length>MAX_SETTLEMENT_ENTRIES)throw new Error('LIMIT');
  const sorted=entries.map(e=>({id:String(e._id),amount:e.amount,type:e.type,at:e.at.toISOString()})).sort((a,b)=>a.id.localeCompare(b.id));
  const ids=new Set(sorted.map(e=>e.id));
  if(ids.size!==sorted.length||sorted.some(e=>!Number.isSafeInteger(e.amount)||e.amount<0))throw new Error('INVALID');
  const amount=sorted.reduce((sum,e)=>sum+e.amount,0);
  if(!Number.isSafeInteger(amount))throw new Error('INVALID');
  return {count:sorted.length,amount,fingerprint:createHash('sha256').update(JSON.stringify([
    scope.restaurantId,scope.driver,scope.start,scope.end,sorted
  ])).digest('hex')};
}
export function matchesSnapshot(a:{fingerprint:string;count:number;amount:number},b:{fingerprint:string;count:number;amount:number}){
  return a.fingerprint===b.fingerprint&&a.count===b.count&&a.amount===b.amount;
}
