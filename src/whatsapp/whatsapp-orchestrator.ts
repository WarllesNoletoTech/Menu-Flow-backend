import { operationalCoreEnabled } from './whatsapp-operational-state';
import { checkoutCommand, affirmative } from './whatsapp-ai.logic';
import { shortYes, finalizeRequest, globalCartCommand } from './whatsapp-cart-edit';
import { checkoutFacts } from './whatsapp-intelligence';
import { choiceNumbers } from './whatsapp-choice';
import { acceptOffer, decline, declineCommercialOffer } from './whatsapp-personalization';
import { operationalQuestion, conversationalQuestion, casualWait, resumeQuestion } from './whatsapp-conversation';
import { casualGreeting, casualThanks } from './whatsapp-language';
import { orderAuthorization, noMoreItems } from './whatsapp-quality';
import { incomingMap } from '../common/delivery-map';
import { explicitAddressFragment, skipLocation } from './whatsapp-address';
import { nextAddressField, addressAnswer, naturalName } from './whatsapp-ai.logic';

export const unifiedEnabled=()=>process.env.WHATSAPP_AI_UNIFIED!=='false';
export const contextualYes=(text:string)=>!/[?？]/u.test(text)&&(affirmative(text)||shortYes(text)||/^(?:ss|sim sim|simm+)[.! ]*$/.test(checkoutCommand(text)));
export const contextualNo=(text:string)=>!/[?？]/u.test(text)&&(decline(text)||checkoutCommand(text)==='nao');
export const newAddressRequest=(text:string)=>!/[?？]/u.test(text)&&/^(?:(?:quero|vou|prefiro) )?(?:(?:informar|usar|mandar|passar) )?(?:outro|novo) endereco$|^(?:trocar|mudar|corrigir|alterar) (?:o )?endereco$|^vou informar outro$/.test(checkoutCommand(text));
export const newOrderCommand=(command:string)=>/^(?:novo pedido|quero fazer outro pedido|comecar de novo|quero comecar de novo|reiniciar pedido)$/.test(command);
type State=Parameters<typeof resumeQuestion>[0]&{pendingKey?:string;operationProposal?:unknown;agentProposal?:unknown;quote?:unknown;fulfillment?:string;paymentMethod?:string;checkoutChoices?:readonly string[];address?:unknown};
/** One routing decision. Local answers never depend on an LLM response. This is not authorization to mutate a cart/order. */
export function localTurnReason(text:string,d:State):string|undefined {
 const cmd=checkoutCommand(text), active=!!d.stage||!!d.items?.length||!!d.operationProposal||!!d.pendingLine;
 if(d.pendingKey)return 'PENDING_ORDER';
 if(globalCartCommand(text)||!/[?？]/u.test(text)&&newOrderCommand(cmd))return 'CART_COMMAND';
 if(!active)return undefined;
 if(casualGreeting(text)||casualThanks(text)||casualWait(text))return 'SOCIAL_RESUME';
 if(operationalQuestion(text))return 'STORE_INFO';
 if(/[?？]/u.test(text)||conversationalQuestion(text))return undefined;
 if(finalizeRequest(text)||noMoreItems(text))return 'REVIEW';
 if(d.operationProposal||d.cartEditProposal||d.agentProposal){if(contextualYes(text)||contextualNo(text))return 'PROPOSAL_ANSWER';}
 if(choiceNumbers(text))return 'NUMBERED_ANSWER';
 if(d.stage==='confirm'&&d.quote&&(orderAuthorization(text)||contextualNo(text)))return 'ORDER_REVIEW';
 if(d.stage==='offer'&&(acceptOffer(text)||contextualYes(text)||declineCommercialOffer(text)||contextualNo(text)))return 'OFFER_ANSWER';
 if(d.stage==='memoryAddress'&&(newAddressRequest(text)||contextualYes(text)||contextualNo(text)||/^(?:mesmo endereco|endereco anterior|usar o anterior|usar endereco anterior|o mesmo|o de sempre|igual da ultima vez|igual da outra vez|mesmo de sempre|na minha casa de sempre|(?:manda|entrega|pode mandar) (?:no |pro |para o )?mesmo endereco)$/.test(cmd)))return 'MEMORY_ADDRESS_ANSWER';
 if(d.stage==='choice'&&d.pendingLine&&(contextualNo(text)||/^(?:sem borda|sem adicional|sem adicionais|normal|nenhum|nenhuma|nao precisa|pode ser normal)$/.test(cmd)))return 'OPTION_ANSWER';
 if(d.items?.length&&!d.pendingLine){
  if(newAddressRequest(text)&&d.fulfillment==='DELIVERY')return 'NEW_ADDRESS';
  if(checkoutFacts(text)||['entrega','retirada','sem troco'].includes(cmd)||/^(?:pagamento |troco )/.test(cmd))return 'CHECKOUT_FACT';
  if(d.fulfillment==='DELIVERY'&&(incomingMap(text)||explicitAddressFragment(text)||d.stage==='location'&&skipLocation(text)))return 'ADDRESS_INPUT';
  if(d.stage==='name'&&naturalName(text)&&!contextualYes(text)&&!contextualNo(text))return 'CUSTOMER_NAME';
  if(d.stage==='address'&&addressAnswer(nextAddressField(d.addressPartial)||'street',text))return 'ADDRESS_FIELD';
 }
 return undefined;
}
/** Recover from the persisted state, never re-run a possibly committed operation. */
export function recoveryQuestion(d:State|undefined):{text:string;human?:boolean}{
 if(d?.pendingKey)return operationalCoreEnabled()?{text:'Seu pedido está em conferência. Seus itens estão mantidos. Não vou enviar outro pedido sem confirmar o anterior. Se precisar, peça um atendente.'}:{text:'O envio do pedido está em conferência. Vou pedir à equipe para verificar antes de enviar novamente.',human:true};
 if(d?.operationProposal)return {text:'Sua alteração ainda não foi aplicada. Podemos revisar a proposta antes de continuar.'};
 if(d?.stage||d?.items?.length||d?.pendingLine)return {text:'Tive uma dificuldade agora. Podemos continuar de onde paramos. '+resumeQuestion(d)};
 return {text:'Tive uma dificuldade agora. Pode me dizer o que gostaria de pedir? Se preferir, peça um atendente.'};
}
