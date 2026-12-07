import { AiProduct, aiMoney, checkoutCommand, variantOptions, expandCatalogAliases, productVariant, hasVariantChoices } from './whatsapp-ai.logic';
export type ShownChoice={productId:string;label:string;groupId?:string;addonId?:string};
// The catalog query is already bounded to 20 products. Keep the same list for display and numeric resolution.
export function displayedProducts(products:AiProduct[]):AiProduct[]{
 const variants=products.some(p=>!!productVariant(p));
 const pizzas=products.length>0&&products.every(p=>/pizza/i.test(p.name)||/pizza/i.test(p.category||''));
 return variantOptions(products).slice(0,variants||pizzas?20:4);
}
export function productChoiceQuestion(products:AiProduct[]):string{
 const variants=hasVariantChoices(products);
 if(variants&&products.every(p=>productVariant(p)?.includes(':')))return 'Qual volume ou peso você prefere?';
 if(variants)return 'Qual tamanho você prefere?';
 if(products.length>1&&products.every(p=>/pizza/i.test(p.name)||/pizza/i.test(p.category||'')))return 'Qual dessas pizzas você prefere?';
 return 'Qual você prefere?';
}
// The numbers refer only to the exact options in the last visible reply.
export function numberedOptions(products:AiProduct[],group?:AiProduct['groups'][number]):ShownChoice[]{
 if(group&&products.length===1)return group.addons.slice(0,5).map(a=>({productId:products[0].id,groupId:group.id,addonId:a.id,label:a.name}));
 return displayedProducts(products).map(p=>({productId:p.id,label:p.name}));
}
export function choiceNumbers(text:string):number[]|null{
 const v=checkoutCommand(text).replace(/^(?:(?:quero|prefiro|escolho|pode ser|vai ser)\s+)?(?:a[s]?\s+|o[s]?\s+)?(?:(?:opcao|opcoes|numero|numeros)\s+)?/,'').replace(/\b(?:um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove)\b/g,w=>digits[w]||w);
 if(!/^\d{1,2}(?:\s*(?:,|e|\/)\s*\d{1,2})*$/.test(v))return null;
 return [...new Set(v.split(/\s*(?:,|e|\/)\s*/).map(Number))];
}
export function resolveChoices(text:string,shown:ShownChoice[]){
 const nums=choiceNumbers(text);if(!nums)return null;
 if(nums.some(n=>n<1||n>shown.length))return [];
 const selected=nums.map(n=>shown[n-1]);
 // Multiple numbers are meaningful only within the same add-on group.
 if(selected.length>1&&(!selected[0].groupId||selected.some(x=>x.groupId!==selected[0].groupId||x.productId!==selected[0].productId)))return [];
 return selected;
}
export function renderProductChoices(products:AiProduct[]){return displayedProducts(products).map((p,i)=>`${i+1}. ${p.name} — ${aiMoney(p.priceCents)}`).join('\n');}
export function renderAddonChoices(group:AiProduct['groups'][number]){return group.addons.slice(0,5).map((a,i)=>`${i+1}. ${a.name}${a.priceCents?` (+${aiMoney(a.priceCents)})`:''}`).join('\n');}
export function voiceRecoveryMessage(code:string){
 if(code==='audio_too_long'||code==='audio_too_large')return 'Esse áudio ficou grande demais. 😊 Pode mandar em partes de até 2 minutos ou escrever sua mensagem?';
 if(code==='audio_quota'||/^openai_audio_/.test(code)||/^meta_(?:media|download)_/.test(code)||code==='audio_disabled'||code==='transcription_unavailable')return 'O reconhecimento de voz está indisponível agora. Pode me mandar por texto? Continuamos de onde paramos. 😊';
 return 'Não consegui ler esse áudio agora. 😊 Pode tentar enviar novamente ou escrever? Continuamos seu atendimento por aqui.';
}

// The explicit count before a product (not its weight, volume, or number of flavors).
export function quantityHint(text:string):number {
 const v=checkoutCommand(text);const words:Record<string,number>={um:1,uma:1,dois:2,duas:2,tres:3,quatro:4,cinco:5,seis:6,sete:7,oito:8,nove:9,dez:10};
 const m=v.match(/^(?:(?:eu )?(?:quero|gostaria de|me ve|me veja|manda|pode mandar|vou querer|preciso de) )?(\d{1,2}|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)\s+([a-z]+)/);
 if(!m||/^(kg|g|ml|l|litros?|gramas?|quilos?|sabores?|fatias?|reais?)$/.test(m[2]))return 1;
 return Math.min(20,Math.max(1,words[m[1]]||Number(m[1])||1));
}
export function exactAddonChoices(text:string,group:AiProduct['groups'][number]){
 const v=expandCatalogAliases(checkoutCommand(text)).replace(/^(?:quero|prefiro|pode ser|vai ser|metade|meia)\s+/,'');
 const exact=group.addons.filter(a=>expandCatalogAliases(a.name)===v);if(exact.length===1)return exact;
 const parts=v.split(/\s+(?:e|com|mais)\s+|\s*[,;/]\s*/).map(x=>x.replace(/^(?:metade|meia)\s+/,'').trim()).filter(Boolean);
 if(parts.length<2)return null;
 const selected=parts.map(part=>group.addons.filter(a=>expandCatalogAliases(a.name)===part));
 return selected.every(list=>list.length===1)?[...new Map(selected.map(list=>[list[0].id,list[0]])).values()]:null;
}

// Accept voice/text variations of short numeric checkout answers, without guessing digits in names or streets.
const digits:Record<string,string>={zero:'0',um:'1',uma:'1',dois:'2',duas:'2',tres:'3',quatro:'4',cinco:'5',seis:'6',meia:'6',sete:'7',oito:'8',nove:'9'};
export function spokenDigits(text:string):string|null{
 const words=checkoutCommand(text).split(/[\s,-]+/).filter(Boolean);
 if(!words.length||!words.every(w=>Object.hasOwn(digits,w)||/^\d+$/.test(w)))return null;
 return words.map(w=>digits[w]||w).join('');
}
export function splitOrderRequest(text:string):string[]{
 // Distinct item clauses, not "calabresa e frango" within a single pizza or add-on list.
 return checkoutCommand(text).split(/\s+(?:e|mais|tambem|junto com)\s+(?=(?:um|uma|dois|duas|tres|quatro|cinco|\d{1,2})\s+\p{L})/u).filter(Boolean);
}
