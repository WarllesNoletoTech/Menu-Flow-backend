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
    !(process.env.IFOOD_PDV_ENABLED==='true'&&(
      process.env.IFOOD_LOGISTICS_CLIENT_ID?.trim()===process.env.IFOOD_CLIENT_ID?.trim()||
      process.env.IFOOD_LOGISTICS_CLIENT_SECRET?.trim()===process.env.IFOOD_CLIENT_SECRET?.trim()||
      process.env.IFOOD_LOGISTICS_CLIENT_SECRET?.trim()===process.env.IFOOD_WEBHOOK_SECRET?.trim())) &&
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
export function verifiedCode(body:any,id:string) {
  return body?.orderId===id && body?.status==='VERIFIED';
}
export function signatureOk(raw:Buffer|undefined,signature:string|undefined,secret:string,
    mac:(secret:string,raw:Buffer)=>Buffer,compare:(a:Buffer,b:Buffer)=>boolean){
  return !!raw&&!!signature&&/^[0-9a-f]{64}$/i.test(signature)&&!!secret&&compare(mac(secret,raw),Buffer.from(signature,'hex'));
}
