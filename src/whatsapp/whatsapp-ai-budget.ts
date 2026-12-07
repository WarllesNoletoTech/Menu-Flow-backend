import { aiLimit } from './whatsapp-ai.logic';
export type AiBudget = {daily:number|null;monthly:number|null;conversation:number|null};
export type AiLimits = {daily:number;monthly:number;conversation:number};
const maximum:AiLimits={daily:10000,monthly:200000,conversation:100};
const keys=['daily','monthly','conversation'] as const;
// Null inherits the installation limit. Zero explicitly disables paid calls.
export function parseBudget(input:unknown):AiBudget {
 if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('Informe os três limites.');
 const row=input as Record<string,unknown>;const result:AiBudget={daily:null,monthly:null,conversation:null};
 if(Object.keys(row).some(k=>!keys.some(key=>key===k)))throw new Error('Campo de limite inválido.');
 for(const k of keys){const v=row[k];if(v===null){result[k]=null;continue;}if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0||v>maximum[k])throw new Error(`Limite ${k} inválido (0 a ${maximum[k]}, ou nulo).`);result[k]=v;}
 return result;
}
export function effectiveLimits(saved:unknown,global:AiLimits):AiLimits {
 let budget:AiBudget;try{budget=saved===undefined||saved===null?{daily:null,monthly:null,conversation:null}:parseBudget(saved);}catch{return {...global};}
 return {daily:Math.min(global.daily,budget.daily??global.daily),monthly:Math.min(global.monthly,budget.monthly??global.monthly),conversation:Math.min(global.conversation,budget.conversation??global.conversation)};
}
export function installationLimits(env:Record<string,string|undefined>):AiLimits {return {daily:aiLimit(env.WHATSAPP_AI_DAILY_CALLS,200,maximum.daily),monthly:aiLimit(env.WHATSAPP_AI_MONTHLY_CALLS,3000,maximum.monthly),conversation:aiLimit(env.WHATSAPP_AI_CONVERSATION_CALLS,20,maximum.conversation)};}
export function quotaReached(limits:AiLimits,daily:number,monthly:number,conversation?:number){return daily>=limits.daily||monthly>=limits.monthly||limits.conversation===0||(conversation!==undefined&&conversation>=limits.conversation);}
export function summarizeUsage(rows:{_id:string|null;requests:number;inputTokens:number;outputTokens:number;audioSeconds:number;cost:number;unknown:number}[]){return rows.map(r=>({kind:r._id||'TEXT',requests:r.requests,inputTokens:r.inputTokens,outputTokens:r.outputTokens,audioSeconds:r.audioSeconds,estimatedCostBrl:r.unknown?null:r.cost,unknown:r.unknown}));}
