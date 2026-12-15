import { sharedIfoodApplication } from './ifood-application-mode';
import type { LogisticsAction,Pending,TrialEvent } from './ifood-logistics-trial-policy';
export type LogisticsMode='OFF'|'TEST'|'LIVE';
export type OperationalMode=Exclude<LogisticsMode,'OFF'>;
export type OperationalState={mode:OperationalMode;step:number;pending?:Pending;retryAt?:Date;codeRequested?:boolean;verified?:boolean;
  reconcileAfter?:Date;completionEvidence?:'CODE_VERIFIED'|'OFFICIAL_CONCLUSION'};
export type Binding={ifoodLogisticsMode?:LogisticsMode;ifoodLogisticsMerchantId?:string;ifoodLogisticsSince?:Date;ifoodWidgetMerchantId?:string};
export function channelFor(store:Binding,order:{merchantId:string;test?:boolean;orderType?:string;deliveredBy?:string;placedAt:Date},isTestMerchant=false):OperationalMode|undefined{
  if(store.ifoodWidgetMerchantId!==order.merchantId||store.ifoodLogisticsMerchantId!==order.merchantId||
    !store.ifoodLogisticsSince||order.placedAt<store.ifoodLogisticsSince||
    order.orderType!=='DELIVERY'||order.deliveredBy!=='MERCHANT')return;
  if(store.ifoodLogisticsMode==='TEST'&&order.test===true)return 'TEST';
  if(store.ifoodLogisticsMode==='LIVE'&&!sharedIfoodApplication()&&order.test!==true&&!isTestMerchant)return 'LIVE';
}
export const operationByStep:LogisticsAction[]=['assignDriver','goingToOrigin','arrivedAtOrigin','dispatch','arrivedAtDestination','verifyDeliveryCode'];
export const commandByStep=['LOGISTICS_ASSIGN','GOING_ORIGIN','AT_ORIGIN','PICKED','ARRIVED','DONE'];
export function nextOperation(state:OperationalState,command:string,now=new Date()){
  if(state.pending||state.retryAt&&state.retryAt>now||commandByStep[state.step]!==command)return;
  if(state.step===5&&!state.codeRequested)return;
  return operationByStep[state.step];
}
export function stageAfter(step:number):'ASSIGNED'|'OUT'|'ARRIVED'|'VERIFYING'{
  return step<=3?'ASSIGNED':step===4?'OUT':step===5?'ARRIVED':'VERIFYING';
}
export function canFinishOfficially(state:OperationalState,requiresCode:boolean){
  return state.step>=5&&(!state.codeRequested&&!requiresCode||state.verified===true);
}
// A terminal event is not, by itself, proof that the local courier
// completed delivery. Recover only a previously sent final verification
// after all five movements were confirmed, with a closely related terminal
// timestamp. Never turn an old auto-conclusion into proof of delivery.
// In LIVE, require the actual successful HTTP receipt as well.
export function canReconcileFinalVerification(state:OperationalState,concludedAt:Date,officialTest:boolean,now=new Date()){
  const pending=state.pending;
  if(state.step!==5||!state.codeRequested||pending?.action!=='verifyDeliveryCode'||!pending.sentAt)return false;
  const sent=+pending.sentAt,at=+concludedAt;
  if(!Number.isFinite(+pending.at)||!Number.isFinite(sent)||!Number.isFinite(at)||sent<+pending.at||
    Math.floor(at/1000)<Math.floor(sent/1000)||at-sent>300000||at>+now+60000)return false;
  if(pending.http!=null)return [200,202,204].includes(pending.http);
  // A lost response is recoverable in the isolated environment only, after
  // the request timeout. No real money may depend on an unknown receipt.
  return state.mode==='TEST'&&officialTest&&+now-sent>=30000;
}
export function exactDetails(o:any,order:{merchantId:string;orderId:string;mode:OperationalMode;placedAt:Date}){
  const placed=new Date(o?.createdAt);
  return o?.id===order.orderId&&o?.merchant?.id===order.merchantId&&
    (o?.test===true||o?.isTest===true)===(order.mode==='TEST')&&
    o?.orderType==='DELIVERY'&&o?.delivery?.deliveredBy==='MERCHANT'&&
    Number.isFinite(placed.getTime())&&placed.getTime()===order.placedAt.getTime()&&
    !['CANCELLED','CANCELED','CONCLUDED'].includes(String(o?.orderStatus??o?.status??'').toUpperCase());
}
export function officialTerminal(events:TrialEvent[]){
  const terminal=events.filter(e=>e.code==='CONCLUDED'||e.code==='CANCELLED');
  if(new Set(terminal.map(e=>e.code)).size>1)return 'CONFLICT';
  return terminal[0]?.code;
}
