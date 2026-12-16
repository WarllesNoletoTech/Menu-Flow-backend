import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { IfoodLogisticsEvidence, EvidenceTrace, EvidenceDecision, safeEvidencePath } from './ifood-logistics-evidence';
import { LogisticsAction, deliveryCodeError } from './ifood-logistics-trial-policy';

const base='https://merchant-api.ifood.com.br';
export class LogisticsHttpError extends Error {
  constructor(readonly status:number,readonly retryMs=0,readonly invalidCode=false,readonly alreadyVerified=false){super('iFood Logistics HTTP '+status);}
}
export function retryMs(value:string|null){
  if(!value)return 30000;
  const n=Number(value);
  const ms=Number.isFinite(n)?n*1000:Date.parse(value)-Date.now();
  return Number.isFinite(ms)?Math.min(3600000,Math.max(1000,ms)):30000;
}
@Injectable()
export class IfoodLogisticsClient {
  private token?:{value:string;expires:number};
  private inflight?:Promise<string>;
  private pausedUntil=0;
  constructor(@Optional() private readonly evidence?:IfoodLogisticsEvidence){}
  protected credentials(){return {clientId:process.env.IFOOD_LOGISTICS_CLIENT_ID?.trim(),clientSecret:process.env.IFOOD_LOGISTICS_CLIENT_SECRET?.trim()};}
  protected transport(url:string,init:RequestInit):Promise<Response>{return fetch(url,init);}
  protected emitEvidence(row:EvidenceTrace){this.evidence?.record(row);}
  private trace(path:string,method:EvidenceTrace['method'],requestId:string,started:number,decision:EvidenceDecision,origin:EvidenceTrace['origin'],httpStatus?:number,delay?:number){
    try{this.emitEvidence({at:new Date().toISOString(),requestId,origin,method,...safeEvidencePath(path),
      durationMs:Math.max(0,Date.now()-started),decision,...(httpStatus!==undefined&&{httpStatus}),...(delay!==undefined&&{retryMs:delay})});}
    catch{/* Observability cannot change the operational response. */}
  }
  recordWebhook(path:'/integrations/ifood/webhook'|'/integrations/ifood/logistics/webhook',started:number){
    this.trace(path,'POST',randomUUID(),started,'WEBHOOK_ACCEPTED','WEBHOOK_MENU_FLOW',200);
  }
  recordDuplicateBlocked(orderId:string){
    this.trace('/logistics/v1.0/orders/'+encodeURIComponent(orderId)+'/assignDriver','LOCAL',randomUUID(),Date.now(),'DUPLICATE_BLOCKED','CONTROLE_LOCAL');
  }
  observeRateLimit(response:Response){
    if(response.status===429)this.pausedUntil=Math.max(this.pausedUntil,Date.now()+retryMs(response.headers.get('retry-after')));
  }
  invalidateToken(value:string){if(this.token?.value===value)this.token=undefined;}
  private async checked(response:Response){
    if(response.status===429){
      const delay=retryMs(response.headers.get('retry-after'));
      this.observeRateLimit(response);
      throw new LogisticsHttpError(429,delay);
    }
    if(!response.ok)throw new LogisticsHttpError(response.status);
    return response;
  }
  private guardRate(){
    if(Date.now()<this.pausedUntil){
      const delay=Math.max(0,this.pausedUntil-Date.now());
      this.trace('','LOCAL',randomUUID(),Date.now(),'RATE_LIMIT_WAIT','CONTROLE_LOCAL',undefined,delay);
      throw new LogisticsHttpError(429,delay);
    }
  }
  async accessToken(){
    this.guardRate();
    if(this.token&&this.token.expires>Date.now())return this.token.value;
    if(!this.inflight)this.inflight=(async()=>{
      const {clientId,clientSecret}=this.credentials();
      if(!clientId||!clientSecret)throw new Error('Logistics credentials missing');
      const path='/authentication/v1.0/oauth/token',started=Date.now(),requestId=randomUUID();
      let response:Response;
      try{
        response=await this.transport(base+path,{
          method:'POST',redirect:'error',signal:AbortSignal.timeout(6000),
          body:new URLSearchParams({grantType:'client_credentials',clientId,clientSecret}),
        });
      }catch(error){this.trace(path,'POST',requestId,started,'NETWORK_ERROR','HTTP_IFOOD');throw error;}
      this.trace(path,'POST',requestId,started,response.status===429?'RATE_LIMIT':'RESPONSE','HTTP_IFOOD',
        response.status,response.status===429?retryMs(response.headers.get('retry-after')):undefined);
      const res=await this.checked(response);
      const auth=await res.json() as {accessToken?:string;expiresIn?:number};
      if(!auth.accessToken||typeof auth.expiresIn!=='number'||auth.expiresIn<=0)throw new Error('Invalid OAuth reply');
      this.token={value:auth.accessToken,expires:Date.now()+Math.max(1,auth.expiresIn-60)*1000};
      return this.token.value;
    })().finally(()=>{this.inflight=undefined;});
    return this.inflight;
  }
  private async request(path:string,method:'GET'|'POST',payload?:object,extraHeaders:Record<string,string>={}){
    this.guardRate();
    const requestId=randomUUID();
    for(let i=0;i<2;i++){
      const token=await this.accessToken(),started=Date.now();
      let res:Response;
      try{
        res=await this.transport(base+path,{method,redirect:'error',signal:AbortSignal.timeout(8000),
          headers:{Authorization:'Bearer '+token,...(payload?{'Content-Type':'application/json'}:{}),...extraHeaders},
          ...(payload?{body:JSON.stringify(payload)}:{})});
      }catch(error){this.trace(path,method,requestId,started,'NETWORK_ERROR','HTTP_IFOOD');throw error;}
      if(res.status===401&&i===0){
        this.trace(path,method,requestId,started,'TOKEN_REFRESH','HTTP_IFOOD',res.status);
        if(this.token?.value===token)this.token=undefined;continue;
      }
      if(path.endsWith('/verifyDeliveryCode')&&[400,409,422].includes(res.status)){
        const body=await res.json().catch(()=>undefined);
        const failure=deliveryCodeError(body);
        this.trace(path,method,requestId,started,failure==='invalid'?'INVALID_CODE':failure==='already_verified'?'ALREADY_VERIFIED':'RESPONSE','HTTP_IFOOD',res.status);
        throw new LogisticsHttpError(res.status,0,failure==='invalid',failure==='already_verified');
      }
      this.trace(path,method,requestId,started,res.status===429?'RATE_LIMIT':'RESPONSE','HTTP_IFOOD',
        res.status,res.status===429?retryMs(res.headers.get('retry-after')):undefined);
      return this.checked(res);
    }
    throw new LogisticsHttpError(401);
  }
  async poll(merchants:string[],excludeHeartbeat=true):Promise<any[]>{
    if(!merchants.length)return [];
    const res=await this.request('/events/v1.0/events:polling'+(excludeHeartbeat?'?excludeHeartbeat=true':''),'GET',undefined,{'x-polling-merchants':merchants.join(',')});
    if(res.status===204)return [];
    const body=await res.json();
    const events=Array.isArray(body)?body:body?.events;
    if(!Array.isArray(events))throw new Error('Invalid Logistics events reply');
    return events;
  }
  async acknowledge(ids:string[]){
    if(ids.length)await this.request('/events/v1.0/events/acknowledgment','POST',ids.map(id=>({id})));
  }
  async details(orderId:string){return (await this.request('/logistics/v1.0/orders/'+encodeURIComponent(orderId),'GET')).json();}
  async merchantStatus(merchantId:string){return (await this.request('/merchant/v1.0/merchants/'+encodeURIComponent(merchantId)+'/status','GET')).status;}
  async action(orderId:string,action:LogisticsAction,payload?:object){
    const res=await this.request('/logistics/v1.0/orders/'+encodeURIComponent(orderId)+'/'+action,'POST',payload);
    let body:unknown;
    if(action==='verifyDeliveryCode'&&res.status===200)body=await res.json().catch(()=>undefined);
    return {status:res.status,body};
  }
}
