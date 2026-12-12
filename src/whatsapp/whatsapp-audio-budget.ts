import type { Model, Types } from 'mongoose';
import type { RestaurantDevelopmentSettings } from '../restaurants/restaurant-development-settings.schema';
import type { WhatsappAiUsage } from './whatsapp-ai.schema';
import { effectiveLimits, installationLimits, quotaReached, type AiLimits } from './whatsapp-ai-budget';
import { audioConfig, VoiceError, voiceCost } from './whatsapp-audio';

export const audioFields='aiEnabled aiAudioEnabled aiAudioMonthlyCents +aiAudioMonth +aiAudioReservedMicros';
type AudioSettings=Partial<RestaurantDevelopmentSettings>|null;
export function parseAudioBudget(input:unknown){
 if(!input||typeof input!=='object'||Array.isArray(input))throw Error('Configuração de áudio inválida.');
 const {enabled,monthlyCents}=input as Record<string,unknown>;
 if(Object.keys(input).length!==2||typeof enabled!=='boolean'||typeof monthlyCents!=='number'||
    !Number.isSafeInteger(monthlyCents)||monthlyCents<0||monthlyCents>10000000)
  throw Error('Informe a ativação e um limite de áudio de até R$ 100.000,00.');
 return {aiAudioEnabled:enabled,aiAudioMonthlyCents:monthlyCents};
}
export function audioReport(store:AudioSettings,month:string){
 const config=audioConfig();
 const monthlyCents=store?.aiAudioMonthlyCents??0;
 const usedMicros=store?.aiAudioMonth===month?store.aiAudioReservedMicros??0:0;
 return {enabled:store?.aiAudioEnabled===true,aiEnabled:store?.aiEnabled===true,monthlyCents,
  reservedBrl:usedMicros/1e6,ready:config.ready,code:config.code,model:config.model,
  maxSeconds:config.maxSeconds,minuteBrl:config.ready?voiceCost(60,config.usdBrl,config.model):null};
}
export function checkAudioStore(store:AudioSettings,month:string){
 const report=audioReport(store,month);
 if(!report.ready||!report.aiEnabled||!report.enabled)throw new VoiceError('audio_disabled');
 if(!Number.isSafeInteger(report.monthlyCents)||report.monthlyCents<=0||report.reservedBrl>=report.monthlyCents/100)
  throw new VoiceError('audio_quota');
}

// A write on the same store serializes concurrent reservations even on different
// dynos. A duplicate usage key aborts the counter change. No network call inside
// the transaction, including automatic MongoDB transaction retries.
export async function reserveVoice(settings:Model<RestaurantDevelopmentSettings>,usage:Model<WhatsappAiUsage>,
 request:{rid:Types.ObjectId;cid:Types.ObjectId;key:string;seconds:number;day:string;sessionStartedAt?:Date;held:AiLimits}){
 const {rid,cid,key,seconds,day,held}=request;
 const month=day.slice(0,7);
 const config=audioConfig();
 const price=voiceCost(seconds,config.usdBrl,config.model);
 if(!config.ready||price===null||seconds>config.maxSeconds)throw new VoiceError('audio_disabled');
 const micros=Math.ceil(price*1e6);
 if(!Number.isSafeInteger(micros)||micros<1)throw new VoiceError('audio_quota');
 return settings.db.transaction(async session=>{
  const store=await settings.findById(rid).select(audioFields+' aiBudget').session(session).lean();
  checkAudioStore(store,month);
  if(!store)throw new VoiceError('audio_disabled');
  // A reservation retried across midnight must never reset a newer month.
  if(store.aiAudioMonth && store.aiAudioMonth>month)throw new VoiceError('audio_quota');
  const used=store.aiAudioMonth===month?(store.aiAudioReservedMicros??0):0;
  if(!Number.isSafeInteger(used)||used<0||used+micros>store.aiAudioMonthlyCents*10000)throw new VoiceError('audio_quota');
  const limits=effectiveLimits(store.aiBudget,installationLimits(process.env));
  const daily=await usage.countDocuments({restaurantId:rid,day}).session(session);
  const monthly=await usage.countDocuments({restaurantId:rid,month}).session(session);
  const perChat=await usage.countDocuments({restaurantId:rid,conversationId:cid,
   ...(request.sessionStartedAt?{createdAt:{$gte:request.sessionStartedAt}}:{day})}).session(session);
  if(quotaReached(limits,daily+held.daily,monthly+held.monthly,perChat+held.conversation))
   throw new VoiceError('audio_quota');
  const updated=await settings.updateOne({_id:rid,aiEnabled:true,aiAudioEnabled:true},
   {$set:{aiAudioMonth:month,aiAudioReservedMicros:used+micros}},{session,timestamps:false});
  if(!updated.matchedCount)throw new VoiceError('audio_disabled');
  await usage.create([{restaurantId:rid,conversationId:cid,key,day,month,model:config.model,
   kind:'AUDIO',status:'RESERVED',audioSeconds:seconds,estimatedCostBrl:micros/1e6}],{session});
  return config.model;
 });
}
