export const SESSION_IDLE_MS=60*60*1000;
export const TERMINAL_ORDER_STATUSES=['COMPLETED','CANCELLED','REJECTED'];
export function isIdle(last:unknown,now=Date.now()){const at=last?new Date(last as string|number|Date).getTime():NaN;return Number.isFinite(at)&&now-at>=SESSION_IDLE_MS;}
export function closeReason(input:{lastIncomingAt?:unknown;activeOrders:string[];hasDraft:boolean;pendingConfirmation:boolean},now=Date.now()):'INACTIVITY'|'ORDER_COMPLETED'|'ORDER_ENDED'|null{
 if(input.pendingConfirmation)return null;
 if(input.activeOrders.some(s=>!TERMINAL_ORDER_STATUSES.includes(s)))return null;
 if(input.activeOrders.length&&!input.hasDraft)return input.activeOrders.every(s=>s==='COMPLETED')?'ORDER_COMPLETED':'ORDER_ENDED';
 return isIdle(input.lastIncomingAt,now)?'INACTIVITY':null;
}
