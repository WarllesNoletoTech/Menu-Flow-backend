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
export type Pending={nonce:string;action:LogisticsAction;at:Date;http?:number};
export function trialMerchant(id?:string) {
  const configured=process.env.IFOOD_LOGISTICS_TEST_MERCHANT_ID?.trim().toLowerCase();
  return process.env.IFOOD_LOGISTICS_ENABLED==='true' && !!configured && uuid.test(configured) &&
    id?.toLowerCase()===configured &&
    String(process.env.IFOOD_HOMOLOGATION_MERCHANT_IDS||'').split(',').some(x=>x.trim().toLowerCase()===configured);
}
export function trialScope() {
  const merchantId=process.env.IFOOD_LOGISTICS_TEST_MERCHANT_ID?.trim().toLowerCase();
  const driverId=process.env.IFOOD_LOGISTICS_TEST_DRIVER_ID?.trim().toLowerCase();
  const since=new Date(process.env.IFOOD_LOGISTICS_TEST_SINCE||'');
  if (!merchantId||!trialMerchant(merchantId)||!driverId||!/^[0-9a-f]{24}$/.test(driverId)||
      !Number.isFinite(since.getTime())||since.getTime()>Date.now()||
      !process.env.IFOOD_LOGISTICS_CLIENT_ID?.trim()||!process.env.IFOOD_LOGISTICS_CLIENT_SECRET?.trim()||
      !process.env.RAPPIDEX_API_URL?.trim()||!process.env.RAPPIDEX_INTEGRATION_SECRET?.trim()) return;
  return {merchantId,driverId,since};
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
