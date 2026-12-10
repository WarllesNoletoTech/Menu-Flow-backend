import { commerceLanguage } from './whatsapp-language';
import { estimatedAiCost } from './whatsapp-ai.logic';

export const AI_MODELS = { luna:'gpt-6-luna', sol:'gpt-6.2-sol', astra:'gpt-6.2-astra' } as const;
export const AI_MODES = ['CONFIGURED','HYBRID','ECONOMY','ADVANCED','PREMIUM'] as const;
export type AiMode = typeof AI_MODES[number];
export function parseAiMode(value:unknown):AiMode {
 if(typeof value!=='string'||!AI_MODES.includes(value as AiMode))throw new Error('Modo de inteligência inválido.');
 return value as AiMode;
}
export function effectiveAiMode(saved:unknown):AiMode {try{return parseAiMode(saved);}catch{return 'CONFIGURED';}}
export type RoutingContext={request:string;recent?:string[];cartSize?:number;candidateCount?:number};
export type ModelUsage={total:number;sol:number;astra:number};
// Classification is local, deterministic and uses no extra paid model call.
export function complexity(ctx:RoutingContext):'SIMPLE'|'COMPLEX'|'EXCEPTIONAL' {
 const text=commerceLanguage(ctx.request);
 const edit=/\b(troc[aeor]|trocar|substitu\w*|retir[aeor]|remov\w*|corrig\w*|muda\w*|altera\w*|cancela\w*|em vez de|no lugar)\b/.test(text);
 const split=/\b(metade|meia|dois sabores|tres sabores|quatro sabores|1\/2|2 sabores)\b/.test(text);
 const conjunction=(text.match(/\b(e|mais|tambem|alem|com|sem)\b/g)||[]).length;
 const multi=conjunction>=2||(text.match(/[,;\n]/g)||[]).length>=2;
 const qualifiers=/\b(borda|adicional|separad[oa]|observacao|sem|exceto|menos|mas|s[oó] que)\b/.test(text);
 const cart=Math.max(0,ctx.cartSize||0), candidates=Math.max(0,ctx.candidateCount||0);
 if((edit&&cart>=2&&(multi||qualifiers||split))||(split&&multi&&qualifiers&&text.length>=65)||(text.length>=180&&multi&&qualifiers))return 'EXCEPTIONAL';
 if(edit||split||multi||qualifiers&&cart>0||text.length>=85||candidates>=8&&text.length>=25)return 'COMPLEX';
 return 'SIMPLE';
}
// Monthly share ceilings for text/simulation reservations, including unconfirmed calls.
// Reserve room for the entire tool turn. The final call is the strictest point
// of the turn for each paid tier, so every prefix also fits the monthly share.
// Explicit fixed modes are intentional exceptions and still obey the existing call quotas.
export function hybridCapacityAllows(model:string,usage:ModelUsage,calls=1):boolean {
 const projected=Math.max(0,usage.total)+calls;
 if(model===AI_MODELS.sol)return usage.sol+calls<=Math.floor(projected*18/100);
 if(model===AI_MODELS.astra)return usage.astra+calls<=Math.floor(projected*2/100);
 return true;
}
export function routeModel(mode:AiMode,configured:string,ctx:RoutingContext,usage:ModelUsage,calls=1):string {
 if(mode==='CONFIGURED')return configured;
 if(mode==='ECONOMY')return AI_MODELS.luna;
 if(mode==='ADVANCED')return AI_MODELS.sol;
 if(mode==='PREMIUM')return AI_MODELS.astra;
 const level=complexity(ctx);
 if(level==='EXCEPTIONAL'&&hybridCapacityAllows(AI_MODELS.astra,usage,calls))return AI_MODELS.astra;
 if(level!=='SIMPLE'&&hybridCapacityAllows(AI_MODELS.sol,usage,calls))return AI_MODELS.sol;
 return AI_MODELS.luna;
}
// Standard short-context list prices as of 2026-12-07. Conservative estimate, without cache discounts.
const standard:Record<string,[number,number]>={ [AI_MODELS.luna]:[0.10,0.50], [AI_MODELS.sol]:[2,10], [AI_MODELS.astra]:[8,40] };
export function modelCost(model:string,input:number,output:number,env:Record<string,string|undefined>):number|null {
 // Explicit rates belong to the configured model only; hybrid tiers retain their own
 // list prices. Never silently disregard the operator's configured current tariff.
 const configuredOverride=env.WHATSAPP_AI_MODEL?.trim()===model&&[env.WHATSAPP_AI_INPUT_USD_PER_MILLION,env.WHATSAPP_AI_OUTPUT_USD_PER_MILLION].some(value=>value?.trim());
 const configuredRates=[env.WHATSAPP_AI_INPUT_USD_PER_MILLION,env.WHATSAPP_AI_OUTPUT_USD_PER_MILLION].map(value=>value?.trim()?Number(value):NaN);
 const rates=configuredOverride?configuredRates:Object.prototype.hasOwnProperty.call(standard,model)?standard[model]:configuredRates;
 // Missing usage must not be treated as a free call.
 if(!Number.isSafeInteger(input)||!Number.isSafeInteger(output)||input<=0||output<0)return null;
 return estimatedAiCost(input,output,rates[0],rates[1],Number(env.WHATSAPP_AI_USD_BRL));
}
