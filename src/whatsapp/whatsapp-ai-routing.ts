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
// Floor, not round: at most 18% Sol and 2% Astra after admitting this call.
// Explicit fixed modes are intentional exceptions and still obey the existing call quotas.
export function routeModel(mode:AiMode,configured:string,ctx:RoutingContext,usage:ModelUsage):string {
 if(mode==='CONFIGURED')return configured;
 if(mode==='ECONOMY')return AI_MODELS.luna;
 if(mode==='ADVANCED')return AI_MODELS.sol;
 if(mode==='PREMIUM')return AI_MODELS.astra;
 const level=complexity(ctx),next=Math.max(0,usage.total)+1;
 if(level==='EXCEPTIONAL'&&usage.astra<Math.floor(next*2/100))return AI_MODELS.astra;
 if(level!=='SIMPLE'&&usage.sol<Math.floor(next*18/100))return AI_MODELS.sol;
 return AI_MODELS.luna;
}
// Standard short-context list prices as of 2026-12-07. Conservative estimate, without cache discounts.
const standard:Record<string,[number,number]>={ [AI_MODELS.luna]:[0.10,0.50], [AI_MODELS.sol]:[2,10], [AI_MODELS.astra]:[8,40] };
export function modelCost(model:string,input:number,output:number,env:Record<string,string|undefined>):number|null {
 const rates=Object.prototype.hasOwnProperty.call(standard,model)?standard[model]:[Number(env.WHATSAPP_AI_INPUT_USD_PER_MILLION),Number(env.WHATSAPP_AI_OUTPUT_USD_PER_MILLION)];
 // Missing usage must not be treated as a free call.
 if(!Number.isSafeInteger(input)||!Number.isSafeInteger(output)||input<=0||output<0)return null;
 return estimatedAiCost(input,output,rates[0],rates[1],Number(env.WHATSAPP_AI_USD_BRL));
}
