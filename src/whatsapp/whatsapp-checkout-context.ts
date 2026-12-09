import { foldLanguage } from './whatsapp-language';
import { checkoutCommand } from './whatsapp-ai.logic';
import { conversationalQuestion, operationalQuestion } from './whatsapp-conversation';
export const checkoutIntents=['CHOOSE_DELIVERY','CHOOSE_PICKUP','CHOOSE_PIX','CHOOSE_CASH','CHOOSE_CREDIT','CHOOSE_DEBIT','ACCEPT_OPTION','DECLINE_OPTION','REPEAT_RECENT'] as const;
export function contextualCheckoutEnabled(){return process.env.WHATSAPP_AI_CONTEXTUAL_TURNS!=='false';}
// A single typo in a standalone fulfillment answer is unambiguous only in that stage.
function oneEdit(a:string,b:string){if(a===b)return true;if(Math.abs(a.length-b.length)>1)return false;if(a.length===b.length){const diff=[...a].map((x,i)=>x!==b[i]?i:-1).filter(i=>i>=0);return diff.length===1||diff.length===2&&diff[1]===diff[0]+1&&a[diff[0]]===b[diff[1]]&&a[diff[1]]===b[diff[0]];}const [short,long]=a.length<b.length?[a,b]:[b,a];let i=0;while(i<short.length&&short[i]===long[i])i++;return short.slice(i)===long.slice(i+1);}
export function fulfillmentTypo(text:string,stage?:string){if(stage!=='fulfillment'||/[?？]/u.test(text))return undefined;const s=foldLanguage(text).replace(/[.!]+$/,'');if(!/^[a-z]{6,9}$/.test(s))return undefined;return oneEdit(s,'entrega')?'entrega':oneEdit(s,'retirada')?'retirada':undefined;}
export function checkoutIntentCommand(intent:string,stage:string|undefined,text:string):string|undefined{
 if(/[?？]/u.test(text)||conversationalQuestion(text)||operationalQuestion(text)||/\b(?:nao|nem|talvez|mas|ou|troca|tira|adiciona|acrescenta|cancela)\b/.test(foldLanguage(text)))return undefined;
 // Only a short answer to the currently pending question. Do not swallow a compound order.
 const folded=foldLanguage(text);
 if(text.length>80||/[,;\n]|\b(?:e|tambem|mais|tanto faz|qualquer|indiferente|nao sei|sei la)\b/.test(folded))return undefined;
 if((stage==='fulfillment'||stage==='payment')&&/^(?:sim|s|ss|ok|okay|blz|isso|isso mesmo|pode|certo|beleza|combinado)[.! ]*$/.test(folded))return undefined;
 if(stage==='fulfillment')return intent==='CHOOSE_DELIVERY'?'entrega':intent==='CHOOSE_PICKUP'?'retirada':undefined;
 if(stage==='payment'){if(/^(?:cartao|no cartao|maquininha|vou pagar no cartao|pago no cartao)$/.test(foldLanguage(text)))return undefined;const values:Record<string,string>={CHOOSE_PIX:'PIX',CHOOSE_CASH:'CASH',CHOOSE_CREDIT:'CREDIT_CARD',CHOOSE_DEBIT:'DEBIT_CARD'};if(Object.hasOwn(values,intent))return 'pagamento '+values[intent];}
 if(stage==='offer'||stage==='memoryAddress'){if(!/\b(?:sim|pode|quero|aceito|manda|bota|coloca|inclui|acrescenta|isso|mesmo|anterior|dispenso|prefiro|outro|outra|sem|obrigad[oa]|nada|nao)\b/.test(foldLanguage(text)))return undefined;return intent==='ACCEPT_OPTION'?'sim':intent==='DECLINE_OPTION'?'nao':undefined;}
 return undefined;
}
// No names, addresses, coordinates, private links, or payment instrument details leave this local path.
export function checkoutModelInput(text:string,stage:string|undefined,command=checkoutCommand(text)){
 if(/https?:\/\/|www\.|\btoken=|\b(?:cpf|cnpj|senha|chave pix)\b/i.test(text))return '[dado privado recebido; backend valida]';
 if(/\b(?:meu nome|endere[cç]o|rua|avenida|travessa|alameda|rodovia|estrada|bairro|complemento|refer[eê]ncia|cep)\b/i.test(text)&&!operationalQuestion(text)&&!conversationalQuestion(text)||/^nome\b/i.test(text))return '[dado de cadastro recebido; backend valida]';
 if(['name','address','location'].includes(stage||'')&&!conversationalQuestion(text)&&!operationalQuestion(text)&&!['entrega','retirada','sem troco'].includes(command)&&!command.startsWith('pagamento '))return '[resposta de cadastro recebida; backend valida]';
 return text;
}
export function webOrderProof(text:string,base:string):{orderNumber:string;token:string}|undefined{
 const match=text.match(/https?:\/\/[^\s<>]+/gi);if(match?.length!==1)return undefined;
 try{const url=new URL(match[0]),official=new URL(base);if(url.protocol!=='https:'||url.origin!==official.origin||url.username||url.password||url.hash)return undefined;const number=/^\/acompanhar\/([A-Za-z0-9-]{4,40})\/?$/.exec(url.pathname)?.[1];const tokens=url.searchParams.getAll('token');if(!number||tokens.length!==1||!/^[-_A-Za-z0-9]{43}$/.test(tokens[0]))return undefined;return {orderNumber:number,token:tokens[0]};}catch{return undefined;}
}
export function phoneMatchesWebOrder(wa:unknown,web:unknown){if(typeof wa!=='string'||typeof web!=='string'||!/^55[1-9]\d{9,10}$/.test(wa)||!/^[+\d ()-]+$/.test(web))return false;const digits=web.replace(/\D/g,'');return digits===wa||digits===wa.slice(2);}
