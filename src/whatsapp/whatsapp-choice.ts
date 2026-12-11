import { commerceLanguage } from './whatsapp-language';
import { AiProduct, aiMoney, checkoutCommand, variantOptions, expandCatalogAliases, productVariant, hasVariantChoices, variantKey } from './whatsapp-ai.logic';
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
 if(group&&products.length===1)return group.addons.slice(0,20).map(a=>({productId:products[0].id,groupId:group.id,addonId:a.id,label:a.name}));
 return displayedProducts(products).map(p=>({productId:p.id,label:p.name}));
}
export function choiceNumbers(text:string):number[]|null{
 if(/[?？]/u.test(text))return null;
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
export function renderAddonChoices(group:AiProduct['groups'][number]){return group.addons.slice(0,20).map((a,i)=>`${i+1}. ${a.name}${a.priceCents?` (+${aiMoney(a.priceCents)})`:''}`).join('\n');}
export function voiceRecoveryMessage(code:string){
 if(code==='audio_too_long'||code==='audio_too_large')return 'Esse áudio ficou grande demais. 😊 Pode mandar em partes de até 2 minutos ou escrever sua mensagem?';
 if(code==='audio_quota'||/^openai_audio_/.test(code)||/^meta_(?:media|download)_/.test(code)||code==='audio_disabled'||code==='transcription_unavailable')return 'O reconhecimento de voz está indisponível agora. Pode me mandar por texto? Continuamos de onde paramos. 😊';
 return 'Não consegui ler esse áudio agora. 😊 Pode tentar enviar novamente ou escrever? Continuamos seu atendimento por aqui.';
}

// The explicit count before a product (not its weight, volume, or number of flavors).
export function quantityHint(text:string):number {
 const v=checkoutCommand(text);const words:Record<string,number>={um:1,uma:1,dois:2,duas:2,tres:3,quatro:4,cinco:5,seis:6,sete:7,oito:8,nove:9,dez:10};
 const m=v.match(/^(?:(?:eu )?(?:quero|gostaria de|me ve|me veja|manda|me manda|me arruma|me traz|pode mandar|vou querer|preciso de|bota ai|coloca ai) )?(\d{1,2}|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)\s+([a-z]+)/);
 if(!m||/^(kg|g|ml|l|litros?|gramas?|quilos?|sabores?|fatias?|reais?)$/.test(m[2]))return 1;
 return Math.min(20,Math.max(1,words[m[1]]||Number(m[1])||1));
}
export function exactAddonChoices(text:string,group:AiProduct['groups'][number]){
 if(/[?？]/u.test(text))return null;
 const clean=(v:string)=>v.replace(/^(?:(?:eu )?(?:vou querer|gostaria de|queria|quero|prefiro|escolho|pode ser|vai ser|me ve|me manda|manda))\s+/,'').replace(/^(?:(?:a |uma )?(?:outra )?(?:metade|meia)|1\/2|(?:a )?outra)\s+(?:de\s+)?/,'').replace(/^(?:e de|de)\s+/,'').replace(/\s+por favor$/,'').trim();
 let v=clean(expandCatalogAliases(checkoutCommand(text)));
 // A maximum of two flavors does not mean two are required. Recognize explicit whole-pizza choices.
 if(/\bsabores?\b/i.test(group.name))v=v.replace(/^(?:(?:so|somente|apenas) (?:de )?|(?:inteir[ao]|100\s*%) (?:de )?)/,'').replace(/\s+(?:so|somente|apenas|inteir[ao]|100\s*%)$/,'').trim();
 if(group.max===1)v=v.replace(/^(?:1|um|uma)\s+/,'');if(!v||v.length>600)return null;
 const labels=group.addons.map(a=>({a,label:expandCatalogAliases(a.name).trim()})).filter(x=>x.label);
 const exact=labels.filter(x=>x.label===v);if(exact.length===1)return [exact[0].a];if(exact.length>1)return null;
 // Resolve only complete, unambiguous matches. Preserve “frango com catupiry” as a single flavor.
 const memo=new Map<string,typeof group.addons[]>();
 const search=(rest:string):typeof group.addons[]=>{
  if(!rest)return [[]];const cached=memo.get(rest);if(cached)return cached;
  const options:typeof group.addons[]=[];
  for(const {a,label} of labels){if(!rest.startsWith(label))continue;const tail=rest.slice(label.length);
   const delimiter=tail.match(/^(?:\s+(?:e|com|mais)\s+|\s*[,;+]\s*|\s*\/(?!\d)\s*|\s+(?=(?:metade|meia|1\/2)\s))/);
   if(tail&&!delimiter)continue;const next=tail?clean(tail.slice(delimiter![0].length)):'';if(tail&&!next)continue;
   for(const suffix of search(next)){if(suffix.some(x=>x.id===a.id))continue;const path=[a,...suffix];if(!options.some(x=>x.map(y=>y.id).sort().join('|')===path.map(y=>y.id).sort().join('|')))options.push(path);if(options.length>=2){memo.set(rest,options);return options;}}
  }memo.set(rest,options);return options;
 };
 const matches=search(v);return matches.length===1&&matches[0].length?matches[0]:null;
}

// Recover an explicitly requested flavor from a single pizza clause, never from a question,
// negation, change request or a different product. Resolve against the selected live group.
export function requestedPizzaFlavors(text:string,group:AiProduct['groups'][number]) {
 if(!/sabor/i.test(group.name)||text.includes('?')||isProductQuestionLike(text))return null;
 const v=commerceLanguage(text).replace(/[.!]+$/g,'').trim();
 if(/\b(?:nao|sem|trocar|troca|mudar|muda|tirar|retirar|remover|cancelar|outro|outra pizza|ou)\b/.test(v)||splitOrderRequest(v).length>1)return null;
 // A standalone pair of halves is a pizza configuration when matched to a live flavor group.
 const bare=v.replace(/^(?:(?:eu )?(?:quero|queria|vou querer|prefiro|manda)\s+)?/,'');
 if(/^(?:metade|meia|1\/2)\s/.test(bare)){
  const hits=exactAddonChoices(bare,group);return hits&&hits.length===2&&hits.length<=group.max?hits:null;
 }
 const m=/^(?:(?:eu )?(?:quero|queria|vou querer|gostaria de|prefiro|escolho|pode ser|vai ser|manda)\s+)?(?:(?:uma|um|a|o|\d{1,2})\s+)?(?:pizza(?:\s+(?:tradicional|salgada|doce))?(?:\s+(?:pequena|media|grande|gigante|broto|familia|p|m|g|gg))?(?:\s*\(?\s*(?:de\s+)?\d{1,2}\s+fatias?\s*\)?)?|(?:tradicional|salgada|doce)|(?:pequena|media|grande|gigante)|(?:de\s+)?\d{1,2}\s+fatias?)\s+(?:de\s+|sabor\s+)?(.+)$/.exec(v);
 if(!m)return null;
 const flavor=m[1].replace(/\s+(?:pequena|media|grande|gigante|broto|familia|p|m|g|gg)$/,'');
 const choices=exactAddonChoices(m[1],group)||exactAddonChoices(flavor,group);
 return choices&&choices.length<=group.max?choices:null;
}
function isProductQuestionLike(s:string){return /\b(?:qual|quais|quanto|quantos|tem|vende|preco|valor|ingredientes|disponivel|disponiveis)\b/.test(commerceLanguage(s));}

// Accept voice/text variations of short numeric checkout answers, without guessing digits in names or streets.
const digits:Record<string,string>={zero:'0',um:'1',uma:'1',dois:'2',duas:'2',tres:'3',quatro:'4',cinco:'5',seis:'6',meia:'6',sete:'7',oito:'8',nove:'9'};
export function spokenDigits(text:string):string|null{
 const words=checkoutCommand(text).split(/[\s,-]+/).filter(Boolean);
 if(!words.length||!words.every(w=>Object.hasOwn(digits,w)||/^\d+$/.test(w)))return null;
 return words.map(w=>digits[w]||w).join('');
}
export function splitOrderRequest(text:string):string[]{
 // Distinct item clauses, not "calabresa e frango" within a single pizza or add-on list.
 return commerceLanguage(text).split(/\s+(?:e|mais|tambem|junto com)\s+(?=(?:(?:um|uma|dois|duas|tres|quatro|cinco|\d{1,2})\s+\p{L}|(?:coca|guarana|refri|refrigerante|suco|agua|batata frita|pizza|hamburguer|marmita|acai|sobremesa)\b))|\s+com\s+(?=(?:um|uma|dois|duas|\d{1,2})\s+(?:coca|guarana|refri|refrigerante|suco|agua|sobremesa)\b)/u).filter(Boolean);
}

// Keep the visible number mapping identical to the options offered. Names can select any live add-on.
export const addonPageSize = 20;
export function compactGroup(group:AiProduct['groups'][number],expanded=false,page=0):AiProduct['groups'][number]{
 const size = expanded ? addonPageSize : 6;
 return {...group,addons:group.addons.slice(page*size,(page+1)*size)};
}
export function requestedAddonPage(text:string):number|'next'|'previous'|undefined {
 const command=checkoutCommand(text);
 if(/^(?:proxima pagina|pagina seguinte)$/.test(command))return 'next';
 if(/^(?:pagina anterior|voltar pagina)$/.test(command))return 'previous';
 const match=/^pagina ([1-9][0-9]?)$/.exec(command);
 return match?Number(match[1])-1:undefined;
}
export function addonListRequest(text:string):boolean{
 const v=commerceLanguage(text).replace(/[?!.,]+$/g,'').trim();
 return /^(?:(?:quais|qual) (?:sao )?(?:os |as )?(?:sabores|opcoes|adicionais|bordas)(?: (?:tem|disponiveis))?|(?:tem )?(?:mais|outros|outras) (?:sabores|opcoes|adicionais|bordas)|(?:ver|mostrar|mostra|me mostra|quero ver) (?:todos os |todas as |os |as )?(?:sabores|opcoes|adicionais|bordas)|(?:todos os sabores|todas as opcoes))$/.test(v);
}
export function flavorQuestion(text:string):boolean{
 return addonListRequest(text)&&/\bsabores\b/.test(commerceLanguage(text));
}
export function orderOpening(text:string):boolean{
 return /^(?:(?:oi+e*|ola|opa|boa noite|bom dia|boa tarde)[, !.]+)*(?:(?:eu )?(?:gostaria de|queria|quero|vou|preciso) (?:fazer|realizar|montar|pedir) (?:um |o |meu )?pedido|(?:gostaria de|queria|quero|vou) pedir|(?:bora|vamos) pedir)(?: por favor)?[.! ]*$/.test(commerceLanguage(text));
}
const sliceWords:Record<string,number>={quatro:4,seis:6,oito:8,dez:10,doze:12,catorze:14,quatorze:14,dezesseis:16};
export function sliceCount(text:string):number|undefined{
 const v=commerceLanguage(text);const matches=[...v.matchAll(/\b(\d{1,2}|quatro|seis|oito|dez|doze|catorze|quatorze|dezesseis)\s*(?:fatias?|pedacos?)\b/g)];
 const counts=[...new Set(matches.map(m=>sliceWords[m[1]]||Number(m[1])).filter(n=>n>0))];return counts.length===1?counts[0]:undefined;
}
export function pizzaSliceReply(text:string):number|undefined{
 if(/\?/.test(text))return undefined;
 const v=commerceLanguage(text).replace(/[.!]+$/g,'').trim();
 return /^(?:(?:eu )?(?:vou querer|quero|queria|prefiro|pode ser|vai ser|escolho) )?(?:(?:a|uma|o|um) )?(?:pizza )?(?:de |com )?(?:\d{1,2}|quatro|seis|oito|dez|doze|catorze|quatorze|dezesseis)\s*(?:fatias?|pedacos?)(?: por favor)?$/.test(v)?sliceCount(v):undefined;
}
export function isPizza(p:AiProduct){return /\bpizzas?\b/i.test(p.name+' '+(p.category||''));}
export function productSlices(p:AiProduct){return isPizza(p)?sliceCount(p.name)||sliceCount(p.description):undefined;}
export function compactAddonText(group:AiProduct['groups'][number],expanded=false,page=0){
 const visible=compactGroup(group,expanded,page);const label=group.name.toLowerCase();
 const pageCount=Math.ceil(group.addons.length/addonPageSize);
 const more=expanded&&pageCount>1
  ? `\nPágina ${page+1} de ${pageCount}. ${page+1<pageCount?'Digite “próxima página” para ver mais. ':''}${page>0?'Digite “página anterior” para voltar. ':''}Você também pode dizer o nome.`
  : !expanded&&group.addons.length>visible.addons.length
    ? `\nHá mais ${/sabor/.test(label)?'sabores':'opções'}. Pode pedir ou dizer o nome.`:'';

 const lines=renderAddonChoices(visible).split('\n');
 return (expanded?lines.reduce<string[]>((rows,line,i)=>{if(i%2===0)rows.push(line);else rows[rows.length-1]+=' | '+line;return rows;},[]).join('\n'):lines.join('\n'))+more;
}
// Only compact products with the explicit catalog naming convention; keep the original ordering and numbers.
export function compactProductChoices(products:AiProduct[]){
 const shown=displayedProducts(products);
 const rows=shown.map((p,i)=>({p,i,match:p.name.match(/^Monte sua Pizza( Doce)?\s*[-–]\s*(.+)$/i)}));
 if(shown.length<4||rows.some(r=>!r.match)||!rows.some(r=>r.match?.[1]))return renderProductChoices(products);
 if(new Set(rows.map(r=>`${r.match![2]}|${!!r.match![1]}`)).size!==rows.length)return renderProductChoices(products);
 const buckets=new Map<string,string[]>();
 for(const row of rows){const match=row.match!;const label=match[2];const options=buckets.get(label)||[];options.push(`${row.i+1}. ${match[1]?'Doce':'Tradicional'} ${aiMoney(row.p.priceCents)}`);buckets.set(label,options);}
 return [...buckets].map(([label,options])=>`${label}: ${options.join(' | ')}`).join('\n');
}

// A type answer only applies to an already narrowed pizza choice, never to a different category.
export function pizzaTypeReply(text:string):'traditional'|'sweet'|undefined{
 if(text.includes('?'))return undefined;
 const v=commerceLanguage(text).replace(/[.!]+$/g,'').trim();
 const m=/^(?:(?:eu )?(?:vou querer|quero|queria|prefiro|pode ser|vai ser|escolho) )?(?:(?:a|uma) )?(?:pizza )?(tradicional|salgada|doce)(?: por favor)?$/.exec(v);
 return m?(m[1]==='doce'?'sweet':'traditional'):undefined;
}
export function productPizzaType(p:AiProduct):'traditional'|'sweet'|undefined{
 const m=/^Monte sua Pizza( Doce)?\s*[-–]\s*.+$/i.exec(p.name);
 return m?(m[1]?'sweet':'traditional'):undefined;
}

// A size/type answer is valid only against a pending pizza choice, never globally.
export function pizzaVariantReply(text:string):{size?:string;type?:'traditional'|'sweet';slices?:number}|undefined{
 if(/[?？]/u.test(text))return undefined;
 const v=commerceLanguage(text).replace(/[.!]+$/g,'').replace(/^(?:(?:eu )?(?:vou querer|quero|queria|prefiro|pode ser|vai ser|escolho) )?(?:(?:a|uma|o|um) )?(?:pizza )?(?:tamanho )?/,'').replace(/ por favor$/,'').trim();
 const type=/\b(tradicional|salgada|doce)\b/.exec(v)?.[1];
 const rest=v.replace(/\b(?:tradicional|salgada|doce)\b/,'').trim();
 const size=/^(?:pp|p|m|g|gg|xg|xgg|eg|pequen[ao]|medi[ao]|grande|gigante|extra grande|broto|individual|familia)$/.test(rest)?variantKey(rest):undefined;
 const slices=pizzaSliceReply(rest);
 if(rest&&!size&&slices===undefined||!type&&!size&&slices===undefined)return undefined;
 return {size,type:type?(type==='doce'?'sweet':'traditional'):undefined,slices};
}
// A bare catalog flavor is meaningful only when the entire reply matches one live option.
// Explicit halves, questions, numeric selections and edits keep their existing handling.
export function standalonePizzaFlavor(text:string,group:AiProduct['groups'][number]){
 if(!/sabores?/i.test(group.name)||/[?？\n]/u.test(text)||/\b(?:metade|meia|1\/2|nao|sem|trocar|remover|tirar|cancelar)\b/.test(commerceLanguage(text))||isProductQuestionLike(text)||choiceNumbers(text))return null;
 const choices=exactAddonChoices(text,group);
 return choices?.length===1?choices:null;
}
// Only use complete matches to narrow candidates; never infer sweetness from a food name.
export function pizzaFlavorsFromContext(text:string,group:AiProduct['groups'][number]){
 const direct=requestedPizzaFlavors(text,group)||standalonePizzaFlavor(text,group);if(direct)return direct;
 // A slash can be a flavor separator. Only split stored turns after attempting the complete text.
 const hits=text.split(' / ').map(t=>requestedPizzaFlavors(t,group)).filter((x):x is NonNullable<typeof x>=>!!x);
 const keys=new Set(hits.map(x=>x.map(a=>a.id).sort().join('|')));return keys.size===1?hits[0]:null;
}
export function matchingPizzaRequest(text:string,products:AiProduct[]){
 return products.filter(isPizza).flatMap(p=>p.groups.filter(g=>/sabor/i.test(g.name)).map(g=>({p,g,chosen:pizzaFlavorsFromContext(text,g)})).filter(x=>x.chosen&&x.chosen.length>=x.g.min&&x.chosen.length<=x.g.max));
}
export function pizzaChoiceText(products:AiProduct[],flavors?:string[]):string{
 const shown=displayedProducts(products);
 const aliases:Record<string,string>={pp:'PP',p:'P',m:'M',g:'G',gg:'GG',xgg:'XGG'};
 const types=new Set(shown.map(productPizzaType));
 const sizes=new Set(shown.map(productVariant));
 const lines=shown.map((p,i)=>{
  const size=productVariant(p);const type=productPizzaType(p);const name=p.name.replace(/^Monte sua Pizza(?: Doce)?\s*[-–]\s*/i,'');
  return `${i+1}. ${size&&aliases[size]?aliases[size]+' — ':''}${name}${type&&(types.size>1||type==='sweet')?` (${type==='sweet'?'doce':'tradicional'})`:''}`;
 });
 return `${flavors?.length?'Perfeito! '+flavors.join(' e ')+'.\n':''}${sizes.size>1?'Qual tamanho você prefere?':types.size>1?'Você prefere tradicional ou doce?':'Qual dessas opções você prefere?'}\n${lines.join('\n')}\nPode responder pelo nome ou número.`;
}
