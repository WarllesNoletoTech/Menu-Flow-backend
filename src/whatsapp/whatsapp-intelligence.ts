import { foldLanguage } from './whatsapp-language';
import type { CheckoutItem } from '../orders/orders.service';
import { addonSignature } from './whatsapp-ai.logic';

export type CheckoutFacts={fulfillment?:'DELIVERY'|'PICKUP';paymentMethod?:'PIX'|'CASH'|'CREDIT_CARD'|'DEBIT_CARD';needsChange?:boolean;changeForCents?:number;previousAddress?:boolean};
/** Only whole, explicit statements. No question, negation, mixed purchase or model-generated data. */
export function checkoutFacts(raw:string):CheckoutFacts|null {
 if(!raw||raw.length>300||/[?？@<>]|https?:/i.test(raw))return null;
 let s=foldLanguage(raw).replace(/[.!]+$/,'').replace(/\b(?:msm)\b/g,'mesmo').replace(/\b(?:aq)\b/g,'aqui').replace(/\b(?:ksa|csa)\b/g,'casa');
 s=s.replace(/^(?:isso mesmo|isso ai|sim|blz|beleza)[,; ]+(?=(?:vou pagar|pago|pagamento|no |na |dinheiro|pix|entrega|retirada))/,'');
 const result:CheckoutFacts={};
 const fulfillment=/^(?:(?:vai ser |quero |qro )?(?:pra |para )?(?:entrega(?:r)?|retirada|retirar)|(?:manda|entrega) aqui em casa|entrega em casa|vou (?:buscar|retirar|pegar))(?:\s+(igual da outra vez|igual da ultima vez|no mesmo endereco|mesmo endereco))?(?=$|[,; ]+(?=(?:e )?(?:vou pagar|pago|pagamento|no |na |pix|dinheiro|cartao|e no |eh no )))/.exec(s);
 if(fulfillment){result.fulfillment=/retir|buscar|pegar/.test(fulfillment[0])?'PICKUP':'DELIVERY';if(fulfillment[1]){if(result.fulfillment!=='DELIVERY')return null;result.previousAddress=true;}s=s.slice(fulfillment[0].length).replace(/^[,; ]+(?:e )?/,'');}
 if(!s)return result.fulfillment?result:null;
 const pay=/^(?:(?:vou pagar|pago|pagamento|vai ser|vai no|e no|eh no)\s*(?:(?:no|na|em|com|via|por) )?|(?:no|na|em|com) )?(pix|dinheiro|especie|cartao de credito|cartao de debito|credito|debito)(?: mesmo)?(?=$|[,; ]+(?=(?:e )?(?:tenho|troco|preciso de troco|sem troco|nao precisa de troco|nao preciso de troco)))/.exec(s);
 if(!pay)return null;
 const methods:Record<string,CheckoutFacts['paymentMethod']>={pix:'PIX',dinheiro:'CASH',especie:'CASH','cartao de credito':'CREDIT_CARD','cartao de debito':'DEBIT_CARD',credito:'CREDIT_CARD',debito:'DEBIT_CARD'};
 result.paymentMethod=methods[pay[1]];s=s.slice(pay[0].length).replace(/^[,; ]+(?:e )?/,'');
 if(!s)return result;
 if(result.paymentMethod!=='CASH')return null;
 if(/^(?:sem troco|nao precisa de troco|nao preciso de troco)$/.test(s)){result.needsChange=false;return result;}
 const change=/^(?:tenho|troco(?: para| pra| de)?|preciso de troco (?:para|pra))\s+(?:r\$\s*)?(\d{1,6}(?:[,.]\d{1,2})?)(?: reais)?$/.exec(s);
 if(!change)return null;
 const [whole,fraction='']=change[1].replace(',','.').split('.');const cents=Number(whole)*100+Number(fraction.padEnd(2,'0'));
 if(!Number.isSafeInteger(cents)||cents<=0)return null;
 result.needsChange=true;result.changeForCents=cents;return result;
}
/** Compare totals by full line signature; one output row cannot satisfy two previous lines. */
export function preservesCart(previous:readonly CheckoutItem[],next:readonly CheckoutItem[]):boolean {
 const signature=(i:CheckoutItem)=>JSON.stringify([i.productId,addonSignature(i.addons),i.observation||'']);
 const totals=(items:readonly CheckoutItem[])=>{const map=new Map<string,number>();for(const i of items){const key=signature(i);map.set(key,(map.get(key)||0)+i.quantity);}return map;};
 const after=totals(next);return [...totals(previous)].every(([key,quantity])=>(after.get(key)||0)>=quantity);
}
/** Explicit compound order with independent quantity-bearing clauses. Whole names still require live lookup. */
export function explicitOrderClauses(raw:string):string[]|null {
 if(!raw||raw.length>300||/[?？@<>]|https?:/i.test(raw))return null;
 const s=foldLanguage(raw).replace(/^(?:(?:oi|opa|ola|bom dia|boa tarde|boa noite)(?: patrao| chefe)?[, !.]+)+/,'').replace(/[.!]+$/,'');
 if(!/^(?:quero|qro|kero|queria|manda|me ve|me manda|bota|coloca|adiciona|acrescenta)\s+/.test(s)||/\b(?:nao|sem|troca|tirar|tira|remove|metade|meia|outro|outra|mesmo|igual|desse|dessa|cancelar)\b/.test(s))return null;
 const quantity='(?:[1-9]|1[0-9]|20|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)';
 const parts=s.split(new RegExp('(?:[,;\\n]+\\s*|\\s+e\\s+)(?=(?:e\\s+)?(?:'+quantity+')\\s+)')).map(p=>p.replace(/^e\s+/,'').trim());
 if(parts.length<2||parts.length>8)return null;
 return parts.map((part,i)=>i===0?part:'quero '+part);
}
/** A suffix is separated by an explicit punctuation boundary or conjunction; never truncate an unknown clause. */
export function orderWithCheckout(raw:string):{order:string;facts:CheckoutFacts}|null {
 if(!raw||raw.length>300||/[?？@<>]|https?:/i.test(raw))return null;
 // Preserve decimal separators; only comma followed by whitespace is a boundary.
 const boundaries=[...raw.matchAll(/[,;]\s+|\n+|\s+e\s+/gi)];
 for(const match of boundaries){const index=match.index!;const order=raw.slice(0,index).trim();const facts=checkoutFacts(raw.slice(index+match[0].length));if(order&&facts)return {order,facts};}
 return null;
}
