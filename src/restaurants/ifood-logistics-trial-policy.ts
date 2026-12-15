import { ifoodApplicationMode } from './ifood-application-mode';
// Separate, fail-closed scope for official Logistics certification.
// Do not infer test orders from product/customer names.
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const logisticsActions=['assignDriver','goingToOrigin','arrivedAtOrigin','dispatch','arrivedAtDestination','verifyDeliveryCode'] as const;
export type LogisticsAction=typeof logisticsActions[number];
export const confirmations: Record<string,string> = {
  assignDriver:'ASSIGN_DRIVER',goingToOrigin:'GOING_TO_ORIGIN',arrivedAtOrigin:'ARRIVED_AT_ORIGIN',
  dispatch:'DISPATCHED',arrivedAtDestination:'ARRIVED_AT_DESTINATION',
};
export const acceptedEvents=new Set(['PLACED','CONFIRMED','PREPARATION_STARTED','READY_TO_PICKUP','CONCLUDED','CANCELLED',
  'DELIVERY_DROP_CODE_REQUESTED',...Object.values(confirmations)]);
export type TrialEvent={id:string;code:string;at:Date};
export type Pending={nonce:string;action:LogisticsAction;at:Date;http?:number;sentAt?:Date};
export function logisticsConfigured() {
  return process.env.IFOOD_LOGISTICS_ENABLED==='true' &&
    !(process.env.IFOOD_PDV_ENABLED==='true'&&ifoodApplicationMode()==='conflict') &&
    !!process.env.IFOOD_LOGISTICS_CLIENT_ID?.trim() && !!process.env.IFOOD_LOGISTICS_CLIENT_SECRET?.trim();
}
export type TrialWindow={since:Date;endedAt?:Date;active:boolean};
export function inTrialWindow(placedAt:Date,window:TrialWindow) {
  const time=placedAt.getTime();
  return Number.isFinite(time)&&time>=window.since.getTime()&&
    (window.active||!!window.endedAt&&time<=window.endedAt.getTime());
}
export function trialHasUnfinishedWork(order:{step:number;pending?:Pending;terminal?:string}) {
  return !order.terminal&&(order.step>0||!!order.pending);
}
export function validTrialDetails(o:any,orderId:string,merchantId:string,since:Date) {
  const placed=new Date(o?.createdAt);
  return o?.id===orderId && o?.merchant?.id===merchantId && (o?.test===true||o?.isTest===true) &&
    o?.orderType==='DELIVERY' && o?.delivery?.deliveredBy==='MERCHANT' &&
    Number.isFinite(placed.getTime()) && placed>=since &&
    !['CANCELLED','CANCELED','CONCLUDED'].includes(String(o?.orderStatus??o?.status??'').toUpperCase());
}
export function validIsolation(result:any,orderId:string,merchantId:string) {
  return result?.orderId===orderId && result?.merchantId===merchantId &&
    ((result.found===false&&result.isolated===true&&result.linked===false)||
     (result.found===true&&result.status==='DESVINCULADO'&&typeof result.deliveryId==='string'&&uuid.test(result.deliveryId)));
}
export function confirmed(p:Pending|undefined,events:TrialEvent[]) {
  if(!p||!confirmations[p.action])return;
  return events.find(e=>e.code===confirmations[p.action]&&e.at>=p.at);
}
export function nextTrialAction(step:number,events:TrialEvent[],pending?:Pending,terminal?:string) {
  if(pending||terminal||step<0||step>=logisticsActions.length)return;
  // Never attribute a job that already advanced outside this workspace.
  if(step===0 && events.some(e=>Object.values(confirmations).includes(e.code)))return;
  if(!events.some(e=>['PLACED','CONFIRMED','PREPARATION_STARTED','READY_TO_PICKUP'].includes(e.code)))return;
  const action=logisticsActions[step];
  if(action==='dispatch'&&!events.some(e=>e.code==='READY_TO_PICKUP'))return;
  if(action==='verifyDeliveryCode'&&!events.some(e=>e.code==='DELIVERY_DROP_CODE_REQUESTED'))return;
  return action;
}
// The successful response belongs to the exact POST URL. Some provider
// responses use a boolean rather than a VERIFIED status; a supplied identity
// must always match, and an explicit rejection takes precedence.
// Provider 422 also covers other business failures and previously verified
// codes. Classify only explicit code errors; never expose the raw payload.
export function deliveryCodeError(body:any):'invalid'|'already_verified'|undefined{
  if(!body||typeof body!=='object')return;
  const status=typeof body.status==='string'?body.status.trim().toUpperCase():'';
  const description=[body.message,body.description,body.error?.message,body.error?.description,
    ...(Array.isArray(body.details)?body.details.map((d:any)=>d?.message):[])]
    .filter(value=>typeof value==='string').join(' ').slice(0,2000);
  if(['ALREADY_VERIFIED','ALREADY_VALIDATED','CODE_ALREADY_VERIFIED'].includes(status)||
    /already (?:been )?(?:verified|validated)|j[aá] (?:foi )?(?:validado|verificado)/i.test(description))return 'already_verified';
  if(body.valid===false||['INVALID_CODE','INVALID_DELIVERY_CODE','CODE_MISMATCH','INCORRECT_CODE'].includes(status)||
    /(?:invalid|incorrect) (?:delivery )?code|\bcode (?:is )?(?:invalid|incorrect|does not match)|c[oó]digo.{0,35}(?:inv[aá]lido|incorret|n[aã]o confere|n[aã]o corresponde)/i.test(description))return 'invalid';
}
export function verificationRejected(body:any){
  const status=typeof body?.status==='string'?body.status.trim().toUpperCase():'';
  return body?.success===false||body?.accepted===false||body?.valid===false||body?.verified===false||
    ['INVALID','REJECTED','INCORRECT','FAILED'].includes(status);
}
export function verifiedCode(body:any,id:string) {
  if(!body||typeof body!=='object'||deliveryCodeError(body)||verificationRejected(body))return false;
  if(body.orderId!=null&&body.orderId!==id)return false;
  const status=typeof body.status==='string'?body.status.trim().toUpperCase():'';
  return (!status||status==='VERIFIED')&&(status==='VERIFIED'||body.valid===true||body.verified===true);
}
export function signatureOk(raw:Buffer|undefined,signature:string|undefined,secret:string,
    mac:(secret:string,raw:Buffer)=>Buffer,compare:(a:Buffer,b:Buffer)=>boolean){
  return !!raw&&!!signature&&/^[0-9a-f]{64}$/i.test(signature)&&!!secret&&compare(mac(secret,raw),Buffer.from(signature,'hex'));
}
