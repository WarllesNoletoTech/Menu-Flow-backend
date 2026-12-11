import { affirmative, aiOid, checkoutCommand } from './whatsapp-ai.logic';
import { casualGreeting, casualThanks } from './whatsapp-language';
import { isFixedBotCommand, wantsHuman } from './whatsapp.logic';
import { privacyCommand } from './whatsapp-personalization';
import { choiceNumbers } from './whatsapp-choice';
import { casualWait, conversationalQuestion } from './whatsapp-conversation';

export const MAX_BURST_MESSAGES=8;
export const MAX_BURST_CHARS=600; // same bound as the provider's request redactor
export function burstWindow(value:unknown):number {
 const n=Number(value??1800);return Number.isSafeInteger(n)&&n>=0&&n<=3000?n:1800;
}
export function burstStage(draft:unknown):boolean {
 if(draft==null)return true;
 if(typeof draft!=='object'||Array.isArray(draft))return false;
 const d=draft as Record<string,unknown>;
 return !d.pendingKey&&!d.quote&&!d.cartEditProposal&&!d.operationProposal&&!d.reviewingCart&&!d.agentProposal&&!d.pendingOfferId&&(!d.stage||d.stage==='choice');
}
export type BurstRow={key:string;direction:string;text:string;incomingKind?:string;mediaKind?:string;sentAt?:unknown;createdAt?:unknown;status:string;batchedInto?:string;turnStartedAt?:unknown};
const stamp=(v:unknown)=>v==null?NaN:new Date(v as string|number|Date).getTime();
export function burstText(row:BurstRow):boolean {
 if(row.direction!=='IN'||row.incomingKind!=='text'||row.mediaKind||row.status!=='pending'||row.batchedInto||row.turnStartedAt||typeof row.text!=='string'||!row.text.trim()||row.text.length>MAX_BURST_CHARS)return false;
 // Questions stay separate from subsequent choices; normalization removes '?'.
 if(/[?？]/u.test(row.text))return false;
 const s=checkoutCommand(row.text);
 // Never merge numbered choices, confirmations, payment/address commands, privacy, opt-out, handoff, or links.
 if(privacyCommand(row.text)||affirmative(row.text)||choiceNumbers(row.text)||wantsHuman(row.text)||casualThanks(row.text)||casualWait(row.text)||conversationalQuestion(row.text))return false;
 if(isFixedBotCommand(row.text)&&!casualGreeting(row.text))return false;
 if(/\?|https?:|www\.|@|\[|\b(?:confirm\w*|finaliz\w*|cancel\w*|fechar|fecha|feche|concluir|conclua|enviar o pedido|sair|parar|stop|atendente|humano|suporte|esquec\w*|memoria|endereco|localizacao|cep|cpf|cnpj|pagamento|pix|dinheiro|cartao|troco|entrega|retirada|retirar|delivery|rua|avenida|bairro)\b/i.test(s))return false;
 if(/^(?:nao|nn|n|s|sim|ok|blz|isso|beleza|combinado|nao quero mais|desisti|sem troco|sem localizacao)$/.test(s))return false;
 if(process.env.WHATSAPP_AI_COMMERCIAL_V2!=='false'&&/\b(?:orcamento|(?:quero|posso) gastar|meu limite|no maximo|mais barat[oa]|ta caro|esta caro|ficou caro|economizar)\b/.test(s))return false;
 return true;
}
export function selectBurst(rows:readonly BurstRow[],window:number,now:number):{rows:BurstRow[];wait:boolean}{
 const first=rows[0];if(!first||!window||!burstText(first))return {rows:first?[first]:[],wait:false};
 const start=stamp(first.createdAt),firstSent=stamp(first.sentAt);if(!Number.isFinite(start)||!Number.isFinite(firstSent)||start>now)return {rows:[first],wait:false};
 const selected=[first];let chars=first.text.length,last=start,lastSent=firstSent,barrier=false;
 for(const row of rows.slice(1)){
  const at=stamp(row.createdAt),sent=stamp(row.sentAt);
  if(selected.length>=MAX_BURST_MESSAGES||!burstText(row)||!Number.isFinite(at)||!Number.isFinite(sent)||at<last||at>now||at-last>window||at-start>4500||sent<lastSent||sent-firstSent>5000||chars+1+row.text.length>MAX_BURST_CHARS){barrier=true;break;}
  selected.push(row);chars+=1+row.text.length;last=at;lastSent=sent;
 }
 return {rows:selected,wait:!barrier&&selected.length<MAX_BURST_MESSAGES&&now-last<window&&now-start<4500};
}
export function joinBurst(rows:readonly Pick<BurstRow,'text'>[]):string {
 // A newline is a fragment boundary, not a separate instruction or a confirmation.
 return rows.map(r=>r.text.trim()).join('\n');
}
const stages=new Set(['name','address','payment','change','fulfillment','confirm','choice','offer','memoryAddress','historyChoice','location']);
const asRecord=(v:unknown):Record<string,unknown>=>v&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const ids=(v:unknown,limit:number)=>Array.isArray(v)?[...new Set(v.filter(aiOid))].slice(0,limit):[];
const qty=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=20?v:undefined;
function line(value:unknown){const d=asRecord(value);if(!aiOid(d.productId)||!qty(d.quantity))return undefined;
 const addons=Array.isArray(d.addons)?d.addons.slice(0,12).map(asRecord).filter(a=>aiOid(a.groupId)&&aiOid(a.addonId)).map(a=>({groupId:a.groupId as string,addonId:a.addonId as string})):[];
 return {productId:d.productId,quantity:qty(d.quantity)!,addons,...(aiOid(d.groupId)?{groupId:d.groupId}:{}),doneGroups:ids(d.doneGroups,8)};
}
export function turnSnapshot(value:unknown){const d=asRecord(value);return {stage:typeof d.stage==='string'&&stages.has(d.stage)?d.stage:'conversation',items:Array.isArray(d.items)?d.items.slice(0,8).map(line).filter((x):x is NonNullable<typeof x>=>!!x):[],pendingLine:line(d.pendingLine),candidateIds:ids(d.candidateIds,12),selectedChoiceId:aiOid(d.selectedChoiceId)?d.selectedChoiceId:undefined,choicePurpose:d.choicePurpose==='browse'||d.choicePurpose==='purchase'?d.choicePurpose:undefined};}
export type TurnSnapshot=ReturnType<typeof turnSnapshot>;
export type TurnMemory={session:string;turns:TurnSnapshot[]};
export function sessionIdentity(value:unknown):string|undefined{const t=stamp(value);return Number.isFinite(t)?new Date(t).toISOString():undefined;}
export function readTurnMemory(value:unknown,session:unknown):TurnSnapshot[]{const m=asRecord(value);const id=sessionIdentity(session);if(!id||m.session!==id||!Array.isArray(m.turns))return [];const turns=m.turns.slice(-6).map(turnSnapshot);while(JSON.stringify(turns).length>4000)turns.shift();return turns;}
export function appendTurnMemory(value:unknown,session:unknown,state:unknown):TurnMemory|undefined{const id=sessionIdentity(session);if(!id)return;const turns=readTurnMemory(value,session);const next=turnSnapshot(state);if(JSON.stringify(turns.at(-1))!==JSON.stringify(next))turns.push(next);while(turns.length>6||JSON.stringify(turns).length>4000)turns.shift();return {session:id,turns};}

// Meta timestamps have second precision. A number sent before the last prompt
// was even sent cannot safely select a newly displayed option.
export function arrivedBeforePrompt(incoming:{sentAt?:unknown;createdAt?:unknown},prompt:{status?:string;sentAt?:unknown;createdAt?:unknown;acceptedTextParts?:string[]}|null|undefined,numberedChoice=false):boolean{
 if(!prompt)return false;const inbound=stamp(incoming.sentAt),sent=stamp(prompt.sentAt);
 if(prompt.status==='pending'||prompt.status==='sending'||prompt.status==='unknown'||prompt.status==='failed'||prompt.status==='cancelled')return true;
 // The local timestamp protects a new numbered list or final summary part even
 // when both WhatsApp timestamps share a second.
 const received=stamp(incoming.createdAt);
 if((numberedChoice||prompt.acceptedTextParts?.length)&&Number.isFinite(received)&&Number.isFinite(sent)&&received<sent)return true;
 return Number.isFinite(inbound)&&Number.isFinite(sent)&&Math.floor(inbound/1000)<Math.floor(sent/1000);
}
