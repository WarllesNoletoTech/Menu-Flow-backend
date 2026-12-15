import { Injectable } from '@nestjs/common';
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
    if(Date.now()<this.pausedUntil)throw new LogisticsHttpError(429,this.pausedUntil-Date.now());
  }
  async accessToken(){
    this.guardRate();
    if(this.token&&this.token.expires>Date.now())return this.token.value;
    if(!this.inflight)this.inflight=(async()=>{
      const clientId=process.env.IFOOD_LOGISTICS_CLIENT_ID?.trim();
      const clientSecret=process.env.IFOOD_LOGISTICS_CLIENT_SECRET?.trim();
      if(!clientId||!clientSecret)throw new Error('Logistics credentials missing');
      const res=await this.checked(await fetch(base+'/authentication/v1.0/oauth/token',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(6000),
        body:new URLSearchParams({grantType:'client_credentials',clientId,clientSecret}),
      }));
      const auth=await res.json() as {accessToken?:string;expiresIn?:number};
      if(!auth.accessToken||typeof auth.expiresIn!=='number'||auth.expiresIn<=0)throw new Error('Invalid OAuth reply');
      this.token={value:auth.accessToken,expires:Date.now()+Math.max(1,auth.expiresIn-60)*1000};
      return this.token.value;
    })().finally(()=>{this.inflight=undefined;});
    return this.inflight;
  }
  private async request(path:string,method:'GET'|'POST',payload?:object,extraHeaders:Record<string,string>={}){
    this.guardRate();
    for(let i=0;i<2;i++){
      const token=await this.accessToken();
      const res=await fetch(base+path,{method,redirect:'error',signal:AbortSignal.timeout(8000),
        headers:{Authorization:'Bearer '+token,...(payload?{'Content-Type':'application/json'}:{}),...extraHeaders},
        ...(payload?{body:JSON.stringify(payload)}:{})});
      if(res.status===401&&i===0){if(this.token?.value===token)this.token=undefined;continue;}
      if(path.endsWith('/verifyDeliveryCode')&&[400,409,422].includes(res.status)){
        const body=await res.json().catch(()=>undefined);
        const failure=deliveryCodeError(body);
        throw new LogisticsHttpError(res.status,0,failure==='invalid',failure==='already_verified');
      }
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
