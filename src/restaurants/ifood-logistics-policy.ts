import { verify } from 'node:crypto';
// The official API flag or an explicitly designated test merchant is the
// only basis for test isolation. Never infer a test from product names.
export const DETACHED = 'DESVINCULADO';
export function homologationMerchants() {
  return String(process.env.IFOOD_HOMOLOGATION_MERCHANT_IDS || '').split(',')
    .map(id => id.trim().toLowerCase()).filter(id => /^[0-9a-f-]{36}$/.test(id));
}
export function isHomologationOrder(order: { test?: boolean; merchantId?: string }) {
  return order.test === true || (!!order.merchantId && homologationMerchants().includes(order.merchantId.toLowerCase()));
}
// Only for stores independently verified as never using the Rappidex transport.
// Missing transport credentials alone never prove that delivery is unclaimed.
export function standaloneIntake(order: { merchantId: string; test?: boolean }) {
  if (isHomologationOrder(order) || process.env.RAPPIDEX_API_URL?.trim() ||
      process.env.RAPPIDEX_INTEGRATION_SECRET?.trim()) return false;
  return String(process.env.IFOOD_STANDALONE_MERCHANT_IDS || '').split(',')
    .some(id => id.trim().toLowerCase() === order.merchantId.toLowerCase() &&
      /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(order.merchantId));
}
export function hasRappidexTransport() {
  return !!process.env.RAPPIDEX_API_URL?.trim() && !!process.env.RAPPIDEX_INTEGRATION_SECRET?.trim();
}
export function hasRappidexResponsibility(order: { rappidexStatus?: string; rappidexDeliveryId?: string;
  rappidexSyncAfter?: Date; test?: boolean; merchantId?: string }) {
  if (order.rappidexStatus === DETACHED) return false;
  return !!order.rappidexDeliveryId || !!order.rappidexStatus ||
    (hasRappidexTransport() && (!!order.rappidexSyncAfter || isHomologationOrder(order)));
}

/** Read-only routing classification. Never treat an unknown remote link as
 * permission to create a local delivery. Historical links take precedence. */
export function logisticsOwner(order: Parameters<typeof hasRappidexResponsibility>[0] & {
  orderType?: string; deliveredBy?: string; courierStage?: string;
  owner?: LogisticsOwner; ownIntake?: boolean; rappidexNoLink?: boolean;
}, mode?: string) {
  if (order.orderType !== 'DELIVERY') return order.orderType ? 'NONE' : 'UNRESOLVED';
  if (order.deliveredBy === 'IFOOD') return 'IFOOD';
  if (order.deliveredBy !== 'MERCHANT') return 'UNRESOLVED';
  if (order.rappidexStatus !== DETACHED && (order.rappidexDeliveryId || order.rappidexStatus)) return 'RAPPIDEX';
  if (order.courierStage) return 'OWN';
  if (order.owner) return order.owner;
  if (order.rappidexStatus === DETACHED || order.ownIntake || order.rappidexNoLink) {
    return mode === 'OWN' ? 'OWN' : mode === 'MANUAL' ? 'MANUAL' : 'UNRESOLVED';
  }
  return 'UNRESOLVED';
}


export type LogisticsOwner = 'OWN'|'MANUAL'|'RAPPIDEX'|'IFOOD'|'NONE'|'UNRESOLVED';
type Mode = 'OWN'|'MANUAL'|'RAPPIDEX';

// Offline proof issued by the operator controlling merchant exclusivity, never
// the web client. A grant only covers orders placed within its signed window.
export function exclusiveWindow(restaurantId:string,merchantId:string,placedAt:Date,now=Date.now()) {
  try {
    const publicKey=process.env.IFOOD_EXCLUSIVITY_PUBLIC_KEY?.replace(/\\n/g,'\n');
    const grants=process.env.IFOOD_EXCLUSIVITY_GRANTS;
    if(!publicKey||!grants)return;
    const grant=JSON.parse(grants)[restaurantId + ':' + merchantId];
    if(!grant || typeof grant.signature!=='string')return;
    const {since,until}=grant;
    if(!Number.isSafeInteger(since)||!Number.isSafeInteger(until)||!(since<=+placedAt&&+placedAt<until&&since<=now&&now<until))return;
    const claim=['menuflow-exclusive-v1',restaurantId,merchantId,since,until].join(':');
    if(verify(null,Buffer.from(claim),publicKey,Buffer.from(grant.signature,'base64')))return new Date(until);
  }catch{ /* Invalid or rotated grants never establish exclusive ownership. */ }
}
export function initialRoute(order:{merchantId:string;restaurantId:string;placedAt:Date;test:boolean;orderType?:string;deliveredBy?:string},mode?:Mode) {
  const requestedMode=mode;
  let owner:LogisticsOwner='UNRESOLVED';
  if(order.orderType&&order.orderType!=='DELIVERY')owner='NONE';
  else if(order.orderType==='DELIVERY'&&order.deliveredBy==='IFOOD')owner='IFOOD';
  else if(order.orderType==='DELIVERY'&&order.deliveredBy==='MERCHANT'&&(mode==='OWN'||mode==='MANUAL')&&!isHomologationOrder(order)){
    const exclusiveUntil=exclusiveWindow(order.restaurantId,order.merchantId,order.placedAt);
    // A legacy allowlist narrows eligibility on standalone installations.
    // It cannot attest to the state of an independent system by itself.
    const restricted=!hasRappidexTransport()&&!!process.env.IFOOD_STANDALONE_MERCHANT_IDS?.trim();
    if(exclusiveUntil&&(!restricted||standaloneIntake(order)))return {owner:mode,requestedMode,ownIntake:true,exclusiveUntil};
  }
  return {owner,requestedMode,ownIntake:false};
}

// Safe to apply an administrator's new preference only before any ownership,
// courier or remote reservation has been established. The worker's lease is
// invalidated when this filter is used to re-arm an unresolved order.
export const unclaimedIfoodRoute={
  owner:{$in:[null,'UNRESOLVED'] as const},courierStage:null,rappidexDeliveryId:null,rappidexStatus:null,
  ownIntake:{$ne:true},rappidexLocalReserved:{$ne:true},rappidexNoLink:{$ne:true},
  rappidexTestIsolated:{$ne:true},exclusiveUntil:null,
};
export function canAttachLogistics(order:{
  owner?:LogisticsOwner;courierStage?:string;rappidexDeliveryId?:string;rappidexStatus?:string;
  ownIntake?:boolean;rappidexLocalReserved?:boolean;rappidexNoLink?:boolean;
  rappidexTestIsolated?:boolean;exclusiveUntil?:Date;logisticsChannel?:string;
}){
  return !order.logisticsChannel&&(!order.owner||order.owner==='UNRESOLVED')&&
    !order.courierStage&&!order.rappidexDeliveryId&&!order.rappidexStatus&&!order.ownIntake&&
    !order.rappidexLocalReserved&&!order.rappidexNoLink&&!order.rappidexTestIsolated&&!order.exclusiveUntil;
}
