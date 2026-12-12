import { commerceLanguage } from './whatsapp-language';
import { addressQuestions, locationQuestion } from './whatsapp-address';
import { nextAddressField } from './whatsapp-ai.logic';

export const conversationalIntents = ['GREETING','THANKS','WAIT','CLARIFY','PAYMENT_INFO'] as const;
export type ConversationalIntent = typeof conversationalIntents[number];
export type Context = { stage?:string; items?:readonly unknown[]; addressPartial?:Record<string,string>; pendingLine?:unknown; reviewingCart?:boolean; cartEditProposal?:unknown };

// Do not send address values, customer data, location or payment details to the model.
export function currentConversationContext(d:Context){
 return {stage:d.stage||'conversation',hasCart:!!d.items?.length,choosingAddon:!!d.pendingLine,reviewingCart:!!d.reviewingCart,awaitingCartEdit:!!d.cartEditProposal,
  missingAddressField:d.stage==='address'?nextAddressField(d.addressPartial)||'street':undefined};
}
export function resumeQuestion(d:Context):string {
 if(d.cartEditProposal)return 'Confirma a alteração proposta?';
 if(d.reviewingCart)return 'O que deseja corrigir no pedido?';
 switch(d.stage){
  case 'address':return addressQuestions[nextAddressField(d.addressPartial)||'street'];
  case 'location':return locationQuestion;
  case 'payment':return 'Como prefere pagar?';
  case 'fulfillment':return 'Vai ser para entrega ou retirada?';
  case 'name':return 'Qual nome coloco no pedido?';
  case 'change':return 'Vai precisar de troco?';
  case 'confirm':return 'Podemos revisar o resumo do pedido antes de enviar.';
  case 'choice':return 'Pode me dizer qual das opções anteriores você prefere, ou o que deseja alterar?';
  case 'offer':return 'Quer acrescentar a sugestão anterior ou continuar sem ela?';
  case 'memoryAddress':return 'Prefere usar o endereço anterior ou informar outro?';
  case 'historyChoice':return 'Qual dos pedidos anteriores você gostaria de repetir?';
  default:return d.items?.length?'O que gostaria de acrescentar ou ajustar?':'Como posso ajudar?';
 }
}
export function conversationalReply(intent:string,d:Context):string|undefined {
 const active=!!d.stage||!!d.items?.length;
 switch(intent){
  case 'GREETING':return active?'Oi! 😊 Podemos continuar de onde paramos. '+resumeQuestion(d):'Oi! 😊 Como posso ajudar hoje?';
  case 'THANKS':return active?'Por nada! Seu pedido continua por aqui. 😊':'Por nada! Se precisar, estou por aqui. 😊';
  case 'WAIT':return active?'Claro, sem pressa. Quando voltar, podemos continuar.':'Claro, estou por aqui quando precisar. 😊';
  case 'CLARIFY':return active?resumeQuestion(d):'Me conta o que você precisa? 😊';
  default:return undefined;
 }
}
// Narrow read-only questions that can interrupt checkout without becoming an address/name/payment.
// Other unknown messages go through the existing structured model call, not an exhaustive phrase list.
export function operationalQuestion(text:string):'DELIVERY'|'HOURS'|'PAYMENT_INFO'|undefined {
 const s=commerceLanguage(text).replace(/^(?:(?:oi+e*|ola|opa|bom dia|boa tarde|boa noite)[, !.]+)+/,'').replace(/[?!.,]+$/g,'').trim();
 if(/^(?:voces entregam|voce entrega|a loja entrega|entregam)$/.test(s))return 'DELIVERY';
 if(/^(?:(?:voce|voces|a loja) )?(?:(?:ta|tao|esta|estao) (?:entregando|fazendo entrega)|(?:faz|fazem|tem|possui) (?:entrega|delivery)|(?:entrega|entregam) (?:hoje|agora)|(?:qual|quanto) (?:e |fica |custa )?(?:a )?taxa (?:de )?entrega)$/.test(s))return 'DELIVERY';
 if(/^(?:(?:voce|voces|a loja) )?(?:(?:ta|tao|esta|estao) abert[oa]s?|(?:que|qual|quais) (?:horas?|horarios?|hrs?) (?:voce |voces )?(?:abre|abrem|fecha|fecham|funciona|funcionam)|(?:ate que|ate qual) (?:horas?|hrs?) (?:fica |ficam )?(?:abert[oa]s?|funciona|funcionam))$/.test(s))return 'HOURS';
 if(/^(?:(?:voce|voces|a loja) )?(?:(?:aceita|aceitam|recebe|recebem|tem) (?:pix|dinheiro|cartao(?: de (?:credito|debito))?|credito|debito)|(?:quais|qual) (?:sao )?(?:as? )?formas? de pagamento|como (?:posso|pode) pagar)$/.test(s))return 'PAYMENT_INFO';
 return undefined;
}

// A narrowly scoped local fast path for obvious requests to wait; not an order confirmation.
export function casualWait(text:string):boolean {
 const phrase=commerceLanguage(text).replace(/[,!.]+/g,' ').replace(/\s+/g,' ').trim();
 if (/^(?:(?:calma|perai|pera ai|espera ai) )?(?:ainda (?:to|estou) (?:escolhendo|decidindo)|(?:to|estou) (?:vendo|escolhendo|decidindo) ainda|so (?:to|estou) olhando(?: por enquanto)?)$/.test(phrase))return true;
 return /^(?:pera(?: ai)?|espera(?: ai| um pouco)?|um momento|so um momento|so um minuto|so um minutinho|ja volto|ja te respondo|vou ver(?: aqui)?|deixa eu ver|deixa eu pensar)(?: por favor)?[.! ]*$/.test(commerceLanguage(text));
}
// Used only to route questions away from a checkout field, never to select a product or payment.
export function conversationalQuestion(text:string):boolean {
 const s=commerceLanguage(text).replace(/^(?:(?:oi+e*|ola|opa|bom dia|boa tarde|boa noite)[, !.]+)+/,'').trim();
 return /^(?:qual|quais|quanto|quantos|como|onde|quando|porque|por que|cade|queria saber|quero saber|gostaria de saber|me diz|me fala|me explica|(?:voce|voces|a loja) (?:tem|aceita|aceitam|faz|fazem|vende|vendem|entrega|entregam|ta|tao|esta|estao)|tem como|tem |sera que|da pra|da para|posso perguntar)\b/.test(s);
}
