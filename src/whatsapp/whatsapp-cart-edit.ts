import type { CheckoutItem } from '../orders/orders.service';
import { expandCatalogAliases, parseAiItems, type AiProduct } from './whatsapp-ai.logic';
import { commerceLanguage } from './whatsapp-language';

// Only exact live catalog names may cause an immediate mutation. Ambiguous edits
// are interpreted by the agent and presented as a scoped proposal, never as a new purchase.
const normalized=(s:string)=>expandCatalogAliases(s).replace(/\b(\d+)\s*(?:litros?|l)\b/g,'$1l').replace(/\b(\d+)\s*(?:mililitros?|ml)\b/g,'$1ml').replace(/[^a-z0-9]+/g,' ').trim();
const clean=(s:string)=>normalized(s).replace(/^(?:o|a|os|as|um|uma|1)\s+/,'').replace(/\s+(?:por favor|pfv)$/,'');
export const cartComplaint=(text:string)=>/^(?:(?:o |meu |o meu )?pedido (?:ta|esta|veio|ficou) errado|(?:ta|esta|ficou) errado(?: o pedido)?|nao foi isso(?: que pedi)?|nao e isso(?: que pedi)?|voces erraram(?: o pedido)?|quero (?:corrigir|ajustar|revisar) (?:o |meu )?pedido)[.! ]*$/.test(commerceLanguage(text));
export const isCartEdit=(text:string)=>/^(?:(?:por favor |eu |quero |queria |gostaria de |pode |poderia |voce pode |preciso |agora )+)?(?:troca(?:r)?|substitu(?:ir|i|a)|tira(?:r)?|remove(?:r)?|retira(?:r)?|muda(?:r)?|altera(?:r)?|corrig(?:e|ir)|deixa(?:r)? sem|nao quero (?:mais )?|sem)\b/.test(commerceLanguage(text));
// These utterances reject the summary without unambiguously identifying a line.
// Do not treat them as an instruction to delete or replace a product.
export function correctionQuestion(text:string):string|undefined {
 const s=commerceLanguage(text).replace(/[!.,;:]+/g,' ').replace(/\s+/g,' ').trim();
 if(/^(?:nao |nao nao )?(?:voce |voces )?(?:nao entendeu|nao entenderam|entendeu errado|entenderam errado|nao foi isso que eu pedi)$/.test(s))
  return 'Desculpe, entendi errado. O que preciso corrigir no resumo?';
 if(/^(?:nao )?(?:troca|muda|altera)(?:r)? (?:so |apenas )?(?:o |a |meu |minha )?(?:refri|refrigerante|bebida)$/.test(s))
  return 'Qual bebida você quer trocar e qual vai entrar no lugar?';
 if(/^(?:o outro|a outra|a primeira|a segunda|o primeiro|o segundo) (?:e |vai |era )?(?:sem|com) .+/.test(s))
  return 'De qual item você está falando e como quer que ele fique?';
 if(/^nao (?:muda|altera|substitui|troca|tira|remove|corrige|coloca|era|e pra|e para)\b/.test(s))
  return 'Qual parte do resumo preciso corrigir e como deve ficar?';
 return undefined;
}
// A clarification about a possible new purchase is not a confirmation prompt.
export function unclearPurchase(text:string):boolean {
 const s=commerceLanguage(text);
 return !/[?？]/u.test(s)&&/^(?:(?:oi|ola|opa)[,.! ]+)?(?:quero|queria|manda|faz|pode mandar|pode ser|adiciona|acrescenta|inclui|coloca|bota|mais (?:um|uma))\b/.test(s);
}
export const finalizeRequest=(text:string)=>/^(?:(?:eu )?(?:quero|gostaria de|pode|vamos|bora) )?(?:finalizar|fechar|concluir|enviar|confirmar)(?: (?:o |meu |o meu )?pedido)?(?: por favor)?[.! ]*$/.test(commerceLanguage(text));
export const shortYes=(text:string)=>/^s[.! ]*$/.test(commerceLanguage(text));
export const explicitWait=(text:string)=>/\b(?:espera|espere|aguarda|aguarde|pera|perai|momento|minuto|minutinho|ja volto|vou ver|vou pensar|deixa eu ver|deixa eu pensar|mais tarde|daqui a pouco)\b/.test(commerceLanguage(text));
export type CartEdit={index:number;replacement:CheckoutItem|null};
const row=(i:CheckoutItem)=>({...i,addons:i.addons||[]});
const names=(p:AiProduct)=>[normalized(p.name)];
const exactly=(s:string,p:AiProduct)=>names(p).includes(clean(s));
const groupMatch=(s:string,g:AiProduct['groups'][number])=>clean(s)===normalized(g.name)||(/^bordas?$/.test(normalized(g.name))&&/^borda(?: recheada)?$/.test(clean(s)));
export function applyCartEdit(items:CheckoutItem[],products:AiProduct[],edit:CartEdit):CheckoutItem[]|null {
 if(!Number.isInteger(edit.index)||edit.index<0||edit.index>=items.length)return null;
 const next=items.flatMap((i,index)=>index===edit.index?(edit.replacement?[edit.replacement]:[]):[i]);
 if(!next.length)return [];
 // All mandatory groups, current product IDs, quantities and add-on IDs revalidated.
 if(!parseAiItems(next.map(row),products))return null;
 return next;
}
export function exactCartEdit(text:string,items:CheckoutItem[],products:AiProduct[]):CartEdit|null {
 const v=commerceLanguage(text).replace(/[.!]+$/g,'');if(/[?？]/u.test(text)||!isCartEdit(text))return null;
 const prefix=/^(?:(?:por favor |eu |quero |queria |gostaria de |pode |poderia |voce pode |preciso |agora )+)?/;
 const s=v.replace(prefix,'');
 const change=/^(?:troca(?:r)?|substitu(?:ir|i|a)|muda(?:r)?)\s+(?:(.*?)\s+)?(?:por|para)\s+(.+)$/.exec(s);
 if(change){
  const replacements=products.filter(p=>!p.approximate&&exactly(change[2],p));if(replacements.length!==1)return null;const p=replacements[0];
  if(p.groups.some(g=>g.min>0))return null;
  const old=items.map((i,index)=>({i,index,p:products.find(q=>q.id===i.productId)})).filter(x=>x.p&&x.i.productId!==p.id&&(change[1]?exactly(change[1],x.p):!!p.category&&x.p.category===p.category));
  if(old.length!==1||old[0].i.addons?.length||old[0].i.observation||old[0].i.quantity!==1)return null;
  return {index:old[0].index,replacement:{productId:p.id,quantity:1,addons:[],observation:''}};
 }
 const remove=/^(?:tira(?:r)?|remove(?:r)?|retira(?:r)?|deixa(?:r)? sem|nao quero(?: mais)?|sem)\s+(.+)$/.exec(s);if(!remove)return null;
 const target=s.startsWith('nao quero ')?remove[1].replace(/\s+nao$/,''):remove[1];const matches:CartEdit[]=[];
 items.forEach((i,index)=>{const p=products.find(x=>x.id===i.productId);if(!p)return;
  if(exactly(target,p)&&i.quantity===1)matches.push({index,replacement:null});
  const selected=i.addons||[];
  for(const g of p.groups){const chosen=selected.filter(a=>a.groupId===g.id);if(!chosen.length)continue;
   const removing=groupMatch(target,g)?chosen:chosen.filter(a=>g.addons.some(o=>o.id===a.addonId&&normalized(o.name)===clean(target)));
   if(!removing.length||chosen.length-removing.length<g.min)continue;
   matches.push({index,replacement:{...i,addons:selected.filter(a=>!removing.some(b=>a.groupId===b.groupId&&a.addonId===b.addonId))}});
  }
 });return matches.length===1?matches[0]:null;
}
// An agent may propose exactly ONE existing line for removal or replacement.
// No full-cart overwrite. Revalidate before presenting and again before applying.
export function modelCartEdit(plan:{productIds:string[];items:unknown[]},items:CheckoutItem[],products:AiProduct[]):CartEdit|null{
 if(plan.productIds.length!==1||plan.items.length>1)return null;
 const indices=items.flatMap((i,index)=>i.productId===plan.productIds[0]?[index]:[]);if(indices.length!==1)return null;
 const index=indices[0];const old=items[index];
 let replacement:CheckoutItem|null=null;
 if(plan.items.length){const valid=parseAiItems(plan.items,products.filter(p=>!p.approximate||p.id===old.productId));if(!valid||valid.length!==1)return null;replacement=valid[0];if(JSON.stringify(row(old))===JSON.stringify(row(replacement)))return null;}
 const edit={index,replacement};return applyCartEdit(items,products,edit)!==null?edit:null;
}

// A global draft operation is independent of a pending product or checkout step.
export function globalCartCommand(text:string):'SHOW_CART'|'CLEAR_CART'|'CANCEL_DRAFT'|'REMOVE_UNAVAILABLE'|undefined{
 const v=commerceLanguage(text).replace(/[.!?]+$/,'').trim();
 if(/^(?:(?:eu )?(?:quero|queria|gostaria de|pode|poderia|voce pode) )?(?:me (?:mande|manda|mostra|mostre|envia|envie|diz|diga)|ver|mostrar|mostra|mostre|listar|manda|mande|envia|envie|conferir) (?:o |meu |o meu )?carrinho(?: atual)?(?: por favor)?$/.test(v)||/^(?:meu carrinho|carrinho(?: atual)?|o que (?:tem|esta) no (?:meu )?carrinho|quais (?:sao )?os itens do (?:meu )?carrinho)$/.test(v))return 'SHOW_CART';
 if(/[?？]/u.test(text))return undefined;
 if(/^(?:cancela|cancele|cancelar|quero cancelar) tudo(?: por favor)?$/.test(v))return 'CANCEL_DRAFT';
 if(/^(?:(?:eu )?(?:quero|queria|gostaria de|pode|poderia|voce pode) )?(?:(?:remover|remove|remova|tirar|tira|tire|excluir|exclua|apagar|apague|retirar|retire|limpar|limpa|limpe|esvaziar|esvazie|zerar|zera|zere) (?:(?:todos os |todos |os )?itens (?:do |de meu |do meu )(?:pedido|carrinho)|(?:o |meu |o meu )?carrinho|tudo(?: (?:do |do meu )(?:pedido|carrinho))?)|novo pedido|fazer (?:um )?(?:outro|novo) pedido|comecar de novo|reiniciar pedido|cancelar carrinho)(?: por favor)?$/.test(v))return 'CLEAR_CART';
 if(/^(?:(?:quero|pode) )?(?:remover|remova|retirar|retire|tira|tirar) (?:os )?(?:itens )?indisponiveis$/.test(v))return 'REMOVE_UNAVAILABLE';
 return undefined;
}
