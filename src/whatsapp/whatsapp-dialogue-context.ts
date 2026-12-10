/** RC10.2: bounded dialogue hints, separate from the authoritative draft.
 * Never persist raw customer text, personal data, addresses or model-generated instructions here.
 */
import { foldLanguage } from './whatsapp-language';
import { checkoutCommand } from './whatsapp-ai.logic';
import { sessionIdentity } from './whatsapp-turn-context';
import { pendingDecision, type OperationalState } from './whatsapp-operational-state';
export const dialogueContextEnabled=()=>process.env.WHATSAPP_AI_DIALOGUE_CONTEXT!=='false';
const signals=['PRICE_QUERY','BUDGET','FULFILLMENT','PAYMENT','ADDRESS_CHANGE','RESUME','NO_EXTRA'] as const;
type Signal=typeof signals[number];
const stages=['conversation','choice','offer','fulfillment','memoryAddress','address','location','payment','change','name','confirm','historyChoice'] as const;
type Stage=typeof stages[number];
type Hint={stage:Stage;intent:Signal};
export type DialogueContext={recent:Hint[];budgetCents?:number};
const obj=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const validBudget=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=10000000;
const validStage=(v:unknown):Stage=>typeof v==='string'&&(stages as readonly string[]).includes(v)?v as Stage:'conversation';
export function readDialogue(memory:unknown,session:unknown):DialogueContext{
 const m=obj(memory),id=sessionIdentity(session);if(!id||m.session!==id)return {recent:[]};
 const d=obj(m.dialogue);const recent:Hint[]=Array.isArray(d.recent)?d.recent.slice(-8).map(obj).filter(x=>typeof x.intent==='string'&&(signals as readonly string[]).includes(x.intent)).map(x=>({stage:validStage(x.stage),intent:x.intent as Signal})):[];
 return {recent,...(validBudget(d.budgetCents)?{budgetCents:d.budgetCents}:{})};
}
/** Whole-message read-only question; never interpret a question about a product as a cart total. */
export function cartPriceQuestion(raw:string):boolean{
 const s=foldLanguage(raw).replace(/[?!.,]+$/,'').trim().replace(/\b(?:qto|qnt)\b/g,'quanto');
 return /^(?:(?:e )?(?:quanto|qto|qnt) (?:fica|ficou|deu|da|custa|e) (?:tudo|o total|o pedido|meu pedido|o meu pedido|o carrinho|no total)|(?:quanto|qto|qnt) (?:fica|ficou|deu|da) (?:mesmo|ao todo)|(?:qual (?:e )?)?(?:o )?(?:valor|total) (?:do (?:meu )?(?:pedido|carrinho)|de tudo)|quanto (?:e|da|fica) (?:ao todo|no total)|quanto (?:fica|ficou|deu|da)(?: mesmo)?|qual (?:e )?o total)(?: por favor| pfv)?$/.test(s);
}
export function explicitDialogueBudget(raw:string):number|undefined{
 const s=foldLanguage(raw).replace(/[.!]+$/,'');if(/[?？]/u.test(s))return;
 // Not "tenho 100" (may refer to cash/troco), prices quoted in product requests, or phone numbers.
 const m=/^(?:quero gastar|posso gastar|meu orcamento (?:e|eh)|meu limite (?:e|eh)|no maximo|ate) (?:no maximo |ate )?(?:r\$\s*)?(\d{1,5}(?:[,.]\d{1,2})?)(?: reais)?$/.exec(s);
 if(!m)return;const [whole,frac='']=m[1].replace(',','.').split('.');const cents=Number(whole)*100+Number(frac.padEnd(2,'0'));return validBudget(cents)?cents:undefined;
}
export function observeDialogue(previous:DialogueContext,raw:string,stage?:string):DialogueContext{
 const s=checkoutCommand(raw), budget=stage==='change'&&/^ate\s/.test(foldLanguage(raw))?undefined:explicitDialogueBudget(raw);let intent:Signal|undefined;
 if(cartPriceQuestion(raw))intent='PRICE_QUERY';else if(budget!==undefined)intent='BUDGET';
 else if(!/[?？]/u.test(raw)){
  if(s==='entrega'||s==='retirada')intent='FULFILLMENT';else if(/^pagamento /.test(s))intent='PAYMENT';
  else if(/^(?:outro|novo) endereco$/.test(s)||stage==='memoryAddress'&&s==='outro')intent='ADDRESS_CHANGE';
  else if(/^(?:finalizar|finalizar pedido|continuar|vamos continuar)$/.test(s))intent='RESUME';
  else if(/^(?:so isso|so isso mesmo|nada mais|nao quero mais nada|sem adicionais)$/.test(s))intent='NO_EXTRA';
 }
 const next={recent:previous.recent.slice(-8),...(previous.budgetCents!==undefined?{budgetCents:previous.budgetCents}:{})};
 if(budget!==undefined)next.budgetCents=budget;
 else if(/^(?:sem limite de (?:preco|orcamento)|nao tenho limite de (?:preco|orcamento))$/.test(s))delete next.budgetCents;
 if(intent){const hint={stage:validStage(stage),intent};const last=next.recent.at(-1);if(last?.stage!==hint.stage||last.intent!==hint.intent)next.recent=[...next.recent,hint].slice(-8);}
 return next;
}
/** A small contextual vocabulary, only at the stage that gives it meaning. No confirmation aliases. */
export function contextualUtterance(raw:string,state:OperationalState&{items?:readonly unknown[]}):string{
 if(!state.items?.length||pendingDecision(state).kind!=='NONE'||state.pendingLine||/[?？\n]/u.test(raw))return raw;
 const s=foldLanguage(raw).replace(/[!.]+$/,'').trim();
 switch(state.stage){
 case 'memoryAddress':if(/^(?:outro|outro msm|novo|vou mandar outro|vou passar outro|vou te passar outro)$/.test(s))return 'outro endereço';if(/^(?:o msm|msm endereco|mesmo de antes)$/.test(s))return 'mesmo endereço';break;
 case 'fulfillment':if(/^(?:em casa|aqui em casa|pra casa|para casa|manda pra ca|manda para ca)$/.test(s))return 'entrega';if(/^(?:eu busco|eu retiro|vou buscar la|vou pegar la|vou retirar la|busco na loja|pego na loja)$/.test(s))return 'retirada';break;
 case 'payment':if(/^(?:pix msm|pix mesmo|vou de pix)$/.test(s))return 'pix';if(/^(?:cred|no cred|credito msm|credito mesmo)$/.test(s))return 'crédito';if(/^(?:deb|no deb|debito msm|debito mesmo)$/.test(s))return 'débito';if(/^(?:na maquininha|pela maquininha)$/.test(s))return 'cartão';break;
 case 'location':if(/^(?:nao to conseguindo mandar|nao consigo compartilhar|nao sei compartilhar)(?: (?:a|minha) localizacao)?$/.test(s))return 'sem localização';break;
 case 'offer':if(/^(?:dispenso|deixa pra proxima|deixa para proxima|so o que pedi)$/.test(s))return 'não';break;
 }
 return raw;
}
export function fieldAcknowledgement(raw:string):boolean{
 // These are not street, number, neighborhood or customer-name values.
 return /^(?:s|ss|sim|simm+|n|nn|nao|ok|okay|blz|beleza|isso|isso mesmo|ta bom|tudo certo|combinado|certo|fechou|aham|uhum)$/.test(foldLanguage(raw).replace(/[!.]+$/,'').trim());
}
export function dialogueProjection(d:OperationalState&{fulfillment?:string;paymentMethod?:string;address?:unknown;addressPartial?:Record<string,string>;locationAsked?:boolean;needsChange?:boolean},context:DialogueContext){
 return {recent:context.recent,budgetCents:context.budgetCents,pendingDecision:pendingDecision(d).kind,hasFulfillment:!!d.fulfillment,hasPayment:!!d.paymentMethod,hasAddress:!!d.address,hasLocationAnswer:!!d.locationAsked,hasChangeAnswer:typeof d.needsChange==='boolean'};
}
