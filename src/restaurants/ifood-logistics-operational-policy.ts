import { sharedIfoodApplication } from './ifood-application-mode';
import type { LogisticsAction,Pending,TrialEvent } from './ifood-logistics-trial-policy';
export type LogisticsMode='OFF'|'TEST'|'LIVE';
export type OperationalMode=Exclude<LogisticsMode,'OFF'>;
export type OperationalState={mode:OperationalMode;step:number;pending?:Pending;retryAt?:Date;codeRequested?:boolean;verified?:boolean};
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
