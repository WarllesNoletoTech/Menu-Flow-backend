import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { OptionalIndexReadiness } from '../common/optional-index-readiness';
import { ifoodApplicationMode } from './ifood-application-mode';

export type EvidenceOrigin='HTTP_IFOOD'|'WEBHOOK_MENU_FLOW'|'CONTROLE_LOCAL';
export type EvidenceDecision='RESPONSE'|'NETWORK_ERROR'|'TOKEN_REFRESH'|'RATE_LIMIT'|'RATE_LIMIT_WAIT'|'INVALID_CODE'|'ALREADY_VERIFIED'|'WEBHOOK_ACCEPTED'|'DUPLICATE_BLOCKED';
export type EvidenceTrace={
  at:string; requestId:string; origin:EvidenceOrigin; method:'GET'|'POST'|'LOCAL';
  endpoint:string; orderRef?:string; httpStatus?:number; durationMs:number;
  decision:EvidenceDecision; retryMs?:number;
};
type StoredEvidence=Omit<EvidenceTrace,'at'>&{at:Date;expiresAt:Date;applicationMode:'shared'|'independent'|'conflict'};
const days=7,limit=200;
const uuid='[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const orderPattern=new RegExp('^/logistics/v1\\.0/orders/('+uuid+')(?:/(assignDriver|goingToOrigin|arrivedAtOrigin|dispatch|arrivedAtDestination|verifyDeliveryCode))?$','i');
const merchantPattern=new RegExp('^/merchant/v1\\.0/merchants/'+uuid+'/status$','i');

// Explicit endpoint allowlist. Never persist URLs, query strings, payloads,
// Authorization headers, customer/driver data, raw errors or delivery codes.
export function safeEvidencePath(path:string):{endpoint:string;orderRef?:string}{
  const match=orderPattern.exec(path);
  if(match)return {endpoint:'/logistics/v1.0/orders/:orderId'+(match[2]?'/'+match[2]:''),orderRef:match[1].toLowerCase().slice(-8)};
  if(merchantPattern.test(path))return {endpoint:'/merchant/v1.0/merchants/:merchantId/status'};
  if(path==='/authentication/v1.0/oauth/token'||path==='/events/v1.0/events/acknowledgment'||
     path==='/integrations/ifood/webhook'||path==='/integrations/ifood/logistics/webhook')return {endpoint:path};
  if(path==='/events/v1.0/events:polling'||path==='/events/v1.0/events:polling?excludeHeartbeat=true')return {endpoint:'/events/v1.0/events:polling'};
  return {endpoint:'Endpoint não identificado'};
}
@Injectable()
export class IfoodLogisticsEvidence {
  private readonly logger=new Logger(IfoodLogisticsEvidence.name);
  private pending=0;
  private dropped=0;
  constructor(@InjectConnection() private readonly db:Connection){}
  private get collection(){return this.db.db!.collection<StoredEvidence>('ifood_logistics_http_evidence');}
  private readonly indexes=new OptionalIndexReadiness(async()=>{
    await this.collection.createIndex({expiresAt:1},{expireAfterSeconds:0});
    await this.collection.createIndex({at:-1,_id:-1});
  },()=>this.logger.warn('Registro técnico Logistics temporariamente indisponível.'));
  // Best effort only, bounded queue; no delivery, webhook, OAuth or PDV waits
  // for evidence writes. Failure is surfaced, not treated as API failure.
  record(row:EvidenceTrace):void{
    if(this.pending>=32||this.db.readyState!==1){this.dropped++;return;}
    const at=new Date(row.at);
    const doc:StoredEvidence={
      at,expiresAt:new Date(at.getTime()+days*86400000),applicationMode:ifoodApplicationMode(),
      requestId:row.requestId,origin:row.origin,method:row.method,endpoint:row.endpoint,
      ...(row.orderRef&&{orderRef:row.orderRef}),...(row.httpStatus!==undefined&&{httpStatus:row.httpStatus}),
      durationMs:row.durationMs,decision:row.decision,...(row.retryMs!==undefined&&{retryMs:row.retryMs}),
    };
    this.pending++;
    void (async()=>{
      if(!await this.indexes.wait())throw new Error('Evidence unavailable');
      await this.collection.insertOne(doc);
    })().catch(()=>{this.dropped++;}).finally(()=>{this.pending--;});
  }
  async list(){
    if(!await this.indexes.wait())return {available:false,records:[],droppedOnInstance:this.dropped,retentionDays:days,limit};
    try{
      const rows=await this.collection.find({expiresAt:{$gt:new Date()}}).sort({at:-1,_id:-1}).limit(limit).toArray();
      return {available:true,records:rows.map(({_id,expiresAt,...row})=>({id:String(_id),...row,at:row.at.toISOString()})),
        droppedOnInstance:this.dropped,retentionDays:days,limit};
    }catch{return {available:false,records:[],droppedOnInstance:this.dropped,retentionDays:days,limit};}
  }
}
