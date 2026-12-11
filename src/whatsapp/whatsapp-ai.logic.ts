import { commerceLanguage, checkoutLanguage, foodSpellings, casualThanks } from './whatsapp-language';
import type { CheckoutItem } from '../orders/orders.service';
export const aiMoney=(c:number)=> (c/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
export const aiOid=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{24}$/i.test(s);
export function aiLimit(value:unknown,fallback:number,max:number){const n=Number(value);return Number.isSafeInteger(n)&&n>0&&n<=max?n:fallback;}
export function aiWords(text:string){return [...new Set(commerceLanguage(text).split(/[^a-z0-9]+/).filter(w=>w.length>=3&&!['quero','gostaria','uma','para','com','tem','qual','quanto','por','favor','pedido','adicionar','remover','trocar','mais','meu','fazer','voces','voce','sem','quais','produtos','produto','opcoes','opcao','cardapio','precos','preco','disponiveis','disponivel','algum','alguma','lista','listar','mostrar','mostra','vendem','vende','hoje','sao','todos','todas','comprar','conhecer','pode','poderia','mandar','enviar','saber','aqui','loja','seus','suas','estao','que','como','sobre','bom','boa','noite','tarde','dia','ola','quaisquer','nao','isso','mesmo','prefiro','escolho','pedi','gosto','manda','mande','mandar','envia','veja','ve','capricha','capriche','vou','queria','dois','duas','tres','quatro','cinco','reais','preciso','desejo','desejaria','gostaria','obrigado','obrigada','saber','valeu','tambem','agora','arruma','traz','bota','coloca','separa','ai','aquela','aquele','dessa','desse','nesse','nessa','pra','pro','tipo','manda','mandem','manda','preparo'].includes(w)))].slice(0,10);}
export function escapeAIRegex(s:string){return s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}
export type AiProduct={id:string;name:string;description:string;category?:string;approximate?:boolean;optionsTruncated?:boolean;priceCents:number;groups:{id:string;name:string;min:number;max:number;mode:string;totalOptions?:number;addons:{id:string;name:string;priceCents:number}[]}[]};
// The full checkout catalog allows 20 groups with up to 50 options each.
export const maxCheckoutAddons = 20 * 50;
export function modelCatalogProduct(product:AiProduct,preferred:ReadonlySet<string>=new Set()):AiProduct {
 if(product.groups.reduce((total,group)=>total+group.addons.length,0)<=100)return product;
 return {...product,optionsTruncated:true,groups:product.groups.map(group=>({
  ...group,totalOptions:group.addons.length,
  addons:group.addons.filter((addon,index)=>index<4||preferred.has(addon.id)),
 }))};
}
export function parseAiItems(value:unknown,products:AiProduct[]):CheckoutItem[]|null{
 if(!Array.isArray(value)||!value.length||value.length>15)return null;
 const items:CheckoutItem[]=[];let count=0;
 for(const row of value){if(!row||!aiOid(row.productId)||!Number.isSafeInteger(row.quantity)||row.quantity<1||row.quantity>20||!Array.isArray(row.addons)||row.addons.length>maxCheckoutAddons)return null;count+=row.quantity;if(count>50)return null;
 const product=products.find(p=>p.id===row.productId);if(!product)return null;const seen=new Set<string>();
 for(const a of row.addons){if(!a||!aiOid(a.groupId)||!aiOid(a.addonId)||!product.groups.find(g=>g.id===a.groupId)?.addons.some(x=>x.id===a.addonId)||seen.has(a.groupId+':'+a.addonId))return null;seen.add(a.groupId+':'+a.addonId);}
 for(const group of product.groups){const n=row.addons.filter((a:any)=>a.groupId===group.id).length;if(n<group.min||n>group.max)return null;}
 items.push({productId:row.productId,quantity:row.quantity,addons:row.addons.map((a:any)=>({groupId:a.groupId,addonId:a.addonId})),observation:typeof row.observation==='string'?row.observation.slice(0,150):undefined});}
 return items;
}
// Redact before truncating or normalizing. Raw checkout input remains local.
export function redactAI(text:string){
 return text.replace(/https?:\/\/[^\s<>]+|\bwww\.[^\s<>]+|\btoken\s*=\s*[A-Za-z0-9_-]+/gi,'[link omitido]')
 .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[e-mail omitido]')
 .replace(/\b(?:sk-(?:proj-)?[\w-]{8,}|Bearer\s+[\w.\-]{8,})\b/gi,'[credencial omitida]')
 .replace(/[-+]?\d{1,3}\.\d{3,}\s*[,; ]\s*[-+]?\d{1,3}\.\d{3,}/g,'[localização omitida]')
 .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g,'[dado omitido]')
 .replace(/\b(?:\d[ .()-]?){8,}\b/g,'[número omitido]')
 .replace(/\b(?:rua|avenida|travessa|alameda|rodovia|estrada|r\.|av\.)\s+(?!de\s+entrega\b)[\p{L}\d][^;\n!?]*/giu,'[endereço omitido]')
 .replace(/\b(?:meu nome\s*(?:é|e|:)|nome\s*:|(?:meu |novo )?endere[cç]o\s*(?:é|e|:)|(?:meu |no )?bairro\s*(?:é|e|:)|complemento\s*:|refer[eê]ncia\s*:|cep\s*:|(?:senha|chave pix|cvv|cvc|c[oó]digo de seguran[cç]a)\s*(?:é|e|:|=)?)\s*[^;\n!?]+/giu,'[dado omitido]')
 .slice(0,600);
}
export function estimatedAiCost(input:number,output:number,rateIn:number,rateOut:number,fx:number){return [input,output,rateIn,rateOut,fx].every(n=>Number.isFinite(n)&&n>=0)&&fx>0&&(rateIn>0||rateOut>0)?(input*rateIn+output*rateOut)/1e6*fx:null;}

// Only generic catalog requests browse; a named product remains a targeted search.
export function isCatalogBrowse(text:string){const normalized=text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'');return /\b(produtos?|opcoes|cardapio|precos|vendem|vende|disponiveis)\b/.test(normalized)&&aiWords(text).length===0;}
export function catalogPattern(words:string[]):RegExp|undefined {
 const accents:Record<string,string>={a:'[aáàâãä]',e:'[eéèêë]',i:'[iíìîï]',o:'[oóòôõö]',u:'[uúùûü]',c:'[cç]'};
 const stems=words.map(w=>w.endsWith('ueres')?w.slice(0,-2):w.length>4&&w.endsWith('s')?w.slice(0,-1):w);
 return stems.length?new RegExp(stems.map(w=>Array.from(w,ch=>accents[ch]||escapeAIRegex(ch)).join('')).join('|'),'i'):undefined;
}

// Deterministic checkout replies: do not ask the model to guess personal/payment data.
export function checkoutCommand(text:string){
 const v=checkoutLanguage(text).replace(/\s+(?:por favor|pfv|pfvr|pff)$/,'').trim();
 if(/^(?:(?:quero|prefiro|pode ser|vai ser) (?:a |uma )?)?(?:entrega|delivery|entregar|para entrega|pra entrega|entregar em casa|entrega em casa|manda em casa|manda aqui|entrega aqui|entregar aqui|receber em casa)$/.test(v))return 'entrega';
 if(/^(?:(?:quero|prefiro|vou|pode ser) (?:a |uma )?)?(?:retirada|retirar|buscar|retirar na loja|buscar na loja|retirada no local|passar ai|buscar ai|vou buscar ai|pegar ai|retirar ai|buscar no local)$/.test(v))return 'retirada';
 const pay=v.replace(/^(?:vou pagar|quero pagar|pagar|pagamento|pode ser|vai ser)\s+(?:(?:no|na|com|em|por)\s+)?/,'').replace(/^(?:no|na|em|com)\s+/,'');
 const methods:Record<string,string>={pix:'PIX',piks:'PIX',pics:'PIX',dinheiro:'CASH',especie:'CASH',cash:'CASH',credito:'CREDIT_CARD','cartao de credito':'CREDIT_CARD',credit_card:'CREDIT_CARD',debito:'DEBIT_CARD','cartao de debito':'DEBIT_CARD',debit_card:'DEBIT_CARD'};
 if(Object.hasOwn(methods,pay))return 'pagamento '+methods[pay];
 if(/^(?:sem troco|nao preciso de troco|nao precisa de troco|nao precisa|nao quero troco)$/.test(v))return 'sem troco';
 const change=v.match(/^(?:troco(?: para| pra| de)?|preciso de troco para)\s*(?:r\$\s*)?(\d{1,6}(?:[,.]\d{1,2})?)$/);
 if(change)return 'troco '+change[1];
 return v;
}
export function parseCheckoutAddress(text:string,city:string,state:string):Record<string,string>|null{
 const raw=text.trim().replace(/^endere[çc]o\s*:?\s*/i,'');
 const parts=raw.split('|').map(p=>p.trim());
 if(parts.length<4||parts.length>5||(parts[0]!==''&&!/^\d{5}-?\d{3}$/.test(parts[0]))||parts.slice(1,4).some(p=>!p||p.length>100)||!city.trim()||!state.trim()||(parts[4]||'').length>160)return null;
 return {zipCode:parts[0],street:parts[1],number:parts[2],neighborhood:parts[3],complement:parts[4]||'',city,state};
}
export function addonChoices(product:AiProduct){
 return product.groups.map(group=>`${group.name}${group.min ? ` (escolha ${group.min===group.max?group.min:`${group.min} a ${group.max}`})` : ' (opcional)'}${group.mode==='MAX'?' — cobra somente a opção mais cara':''}: ${group.addons.map(addon=>`${addon.name}${addon.priceCents ? ` (+${aiMoney(addon.priceCents)})`:''}`).join(', ')}`).join('\n');
}

// A natural confirmation is only interpreted by the checkout state machine.
export function affirmative(text:string){return !/[?？]/u.test(text)&&/^(sim|sim pode|sim por favor|pode|pode sim|pode confirmar|pode finalizar|pode fazer|pode mandar|confirmo|confirmado|confirmar|fechado|isso|isso mesmo|tudo certo|esta certo|ta certo|correto|ok|okay|beleza|combinado|manda ver|pode enviar|sim pode enviar|pode enviar o pedido|pode fechar|sim pode fechar|pode mandar o pedido|sim pode mandar|sim pode confirmar|blz|bora|pode fechar sim|pode mandar sim|sim obrigado|sim obrigada)$/.test(checkoutCommand(text).replace(/[,;]+\s*/g,' ').replace(/\s+/g,' '));}
// A sentence asking the service to act is not a name or an unlabelled address field.
// Leave it to the semantic turn instead of silently saving the request as personal data.
const requestsServiceAction=(text:string)=>/^(?:me |pode |podem |poderia |consegue |conseguem |tem como |gostaria |preciso |queria |quero |nao |por favor |alguem |sera |voce |voces |vcs |chama |chame |transfere |transfira |passa |passe )/.test(checkoutCommand(text));
export function naturalName(text:string){
 const name=text.trim().replace(/[.!?]+$/g,'').replace(/^(?:meu nome (?:é|e)|nome(?:\s*:)?|pode colocar(?: no nome de)?|(?:é|e) no nome de)\s+/i,'').trim();
 const v=checkoutCommand(name);
 if(casualThanks(name)||requestsServiceAction(name)||name.length>100||!/^\p{L}[\p{L}\p{M}'’ -]{1,99}$/u.test(name)||name.split(/\s+/).length>6||affirmative(name)||/\b(nao|quero|pizza|esfiha|hamburguer|lanche|cardapio|retirada|entrega|pix|dinheiro|cartao|pedido|atendente|trocar|adicionar|cancelar|obrigado|obrigada|tchau|menu|oi|ola|bom dia|boa noite|boa tarde)\b/.test(v))return null;
 return name;
}
export function categoryWords(name:string){return name.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().split(/[^a-z0-9]+/).filter(w=>w.length>=4).map(w=>w.endsWith('ueres')?w.slice(0,-2):w.endsWith('s')?w.slice(0,-1):w);}
export function categoryMatch(text:string,name:string){const words=new Set(categoryWords(expandCatalogAliases(text)));return categoryWords(expandCatalogAliases(name)).some(w=>words.has(w));}
export function splitCategoryCorrection(text:string){const v=text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();const m=v.match(/^(.*?)\s+(?:e\s+)?(?:nao|em vez de|ao inves de)\s+(.*)$/);return m?{positive:m[1],negative:m[2]}:{positive:v,negative:''};}
// aiDraft is a Mixed document: MongoDB can persist an undefined nested field as
// null. Legacy/malformed values must ask for the missing field, never crash the
// normal reply and its recovery path or become invented checkout data.
export function nextAddressField(address?:unknown){
 const record:Record<string,unknown>=address&&typeof address==='object'&&!Array.isArray(address)?address as Record<string,unknown>:{};
 return (['street','number','neighborhood'] as const).find(k=>typeof record[k]!=='string'||!(record[k] as string).trim());
}
export function addressAnswer(field:string,text:string){const v=text.trim().replace(/[.!?]+$/g,'');if(!v||v.length>100)return null;if(field==='zipCode')return /^\d{5}-?\d{3}$/.test(v.replace(/^cep\s*:?\s*/i,''))?v.replace(/^cep\s*:?\s*/i,''):null;if(field==='number')return /^(?:n[º°o.]?\s*)?(?:\d+[a-zA-Z]?(?:[ /-]\d+)?|s\/?n|sem n[uú]mero)$/i.test(v)?v.replace(/^n[º°o.]?\s*/i,''):null;if(!/\p{L}/u.test(v)||casualThanks(v)||requestsServiceAction(v)||affirmative(v)||/^(?:nao|quero|cancelar|trocar|adicionar|pix|dinheiro|menu|oi|ola)\b/.test(checkoutCommand(v)))return null;return v.replace(field==='neighborhood'?/^bairro\s*:?\s*/i:/^endere[çc]o\s*:?\s*/i,'').trim()||null;}

// Variant aliases are grounded in the catalog and only resolved when a product context exists.
const sizeAliases:Record<string,string>={pp:'pp',p:'p',pequena:'p',pequeno:'p',m:'m',media:'m',medio:'m',g:'g',grande:'g',gg:'gg',gigante:'gg','extra grande':'gg',xg:'gg',xgg:'xgg',eg:'gg',familia:'familia',individual:'individual',broto:'broto'};
export function variantKey(text:string):string|undefined {
 const v=checkoutCommand(text).replace(/\b(?:extra grande)\b/g,'gg').replace(/\bmeio litro\b/g,'500 ml').replace(/\bmeio quilo\b/g,'500 g').replace(/\bdois litros\b/g,'2 l').replace(/\bum litro\b/g,'1 l');
 // Unit-qualified variants: 2 litros / 2L, 500 gramas / 500g, etc.
 const units=v.match(/\b(\d+(?:[.,]\d+)?)\s*(mililitros?|ml|litros?|l|quilogramas?|quilos?|kg|gramas?|g)\b/g);
 if(units?.length===1){const m=units[0].match(/(\d+(?:[.,]\d+)?)\s*(.+)/)!;const n=Number(m[1].replace(',','.'));const u=m[2];const volume=/^(ml|mililitro|l|litro)/.test(u);return (volume?'ml:':'g:')+String(n*((/^(l|litro|kg|quilo)/.test(u))?1000:1));}
 const tokens=v.split(/[^a-z0-9]+/).filter(Boolean);
 const sizes=[...new Set(tokens.filter(t=>Object.hasOwn(sizeAliases,t)).map(t=>sizeAliases[t]))];
 return sizes.length===1?sizes[0]:undefined;
}
export function shortVariantReply(text:string){const v=checkoutCommand(text).replace(/^(?:a|o|uma|um|tamanho|tam|prefiro|quero|pode ser|vai ser)\s+/,'').replace(/^(?:a|o|uma|um)\s+/,'');return /^(?:pp|p|m|g|gg|xg|xgg|eg|pequen[ao]|medi[ao]|grande|gigante|extra grande|familia|individual|broto|meio litro|meio quilo|dois litros|um litro|\d+(?:[.,]\d+)?\s*(?:ml|l|litros?|mililitros?|g|gramas?|kg|quilos?))$/.test(v)?variantKey(v):undefined;}
export function productVariant(p:AiProduct){return variantKey(p.name);}
export function variantOptions(products:AiProduct[]){const order=['pp','broto','individual','p','m','g','gg','xgg','familia'];return [...products].sort((a,b)=>{const ka=productVariant(a)||'',kb=productVariant(b)||'';const ia=order.indexOf(ka),ib=order.indexOf(kb);if(ia>=0&&ib>=0)return ia-ib;if(ka.split(':')[0]===kb.split(':')[0]&&ka.includes(':'))return Number(ka.split(':')[1])-Number(kb.split(':')[1]);return 0;});}
export function hasVariantChoices(products:AiProduct[]){return products.length>1&&products.every(p=>!!productVariant(p))&&new Set(products.map(productVariant)).size>1;}
export function variantSearchTerm(key:string){const labels:Record<string,string>={pp:'PP',p:'Pequena P',m:'Média M',g:'Grande G',gg:'Gigante GG extra grande',xgg:'XGG',familia:'Família',individual:'Individual',broto:'Broto'};return labels[key]||(key.startsWith('ml:')?`${key.slice(3)} ml`:key.startsWith('g:')?`${key.slice(2)} g`:key);}
export function isProductQuestion(text:string){const v=commerceLanguage(text);return /^(?:(?:oi|ola|boa noite|bom dia|boa tarde)[, ]+)?(?:quanto|qnt|qto|qtos|qnts|qual (?:o )?(?:preco|valor)|quais|tem\b|voces tem\b|ce tem\b|vende\b|voces vendem\b|me mostra\b|me mostre\b|me diz o preco\b|queria saber\b|quero saber\b|gostaria de saber\b|qual e o preco\b|quanto (?:fica|sai|custa)\b|vcs tem\b|voce tem\b|voces fazem\b|ce vende\b|qual (?:o )?valor\b|me fala (?:o )?(?:preco|valor)\b|me diz (?:o )?valor\b|tem como ver\b)/.test(v);}

// Expand only common product aliases; the catalog still decides what exists.
export function expandCatalogAliases(text:string){const v=foodSpellings(commerceLanguage(text));return v.replace(/\b(?:xt|x[- ]?tudo|xis tudo)\b/g,'x tudo').replace(/\b(?:litrao|litraum)\b/g,'1 litro').replace(/\b(?:refris?|refrigerantes?)\b/g,'refrigerante').replace(/\b(?:hamburgueres|hamburguer|hamburger|hamburgers|x[- ]?burguer|x[- ]?burger)\b/g,'hamburguer').replace(/\b(?:camisetas?)\b/g,'camiseta').replace(/\b(?:acais?)\b/g,'acai').replace(/\b(?:coca[- ]?cola|cocacola|coca)\b/g,'coca cola').replace(/\b(?:marmitex|quentinha|marmita)\b/g,'marmita').replace(/\b(?:batata frita|fritas)\b/g,'batata frita').replace(/\b(?:x[- ]?bacon|xis bacon)\b/g,'x bacon').replace(/\b(?:xis|xiz)\b/g,'hamburguer').replace(/\b(?:sucos?|sumos?)\b/g,'suco').replace(/\b(?:porcao|porcoes)\b/g,'porcao').replace(/\b(?:piza|pissa)\b/g,'pizza');}
export function catalogRelevance(p:AiProduct,text:string){const words=aiWords(expandCatalogAliases(text));const name=expandCatalogAliases(p.name),category=expandCatalogAliases(p.category||''),description=expandCatalogAliases(p.description||''),addons=p.groups.flatMap(g=>g.addons.map(a=>expandCatalogAliases(a.name))).join(' ');return words.reduce((score,w)=>score+(name.includes(w)?6:category.includes(w)?3:addons.includes(w)?2:description.includes(w)?1:0),0);}

// Conservative spelling suggestions: only names/categories from the live tenant catalogue.
// No fuzzy match is ever automatically inserted into a cart.
function editDistance(a:string,b:string):number{let prev=Array.from({length:b.length+1},(_,i)=>i);for(let i=1;i<=a.length;i++){const row=[i];for(let j=1;j<=b.length;j++)row[j]=Math.min(prev[j]+1,row[j-1]+1,prev[j-1]+(a[i-1]===b[j-1]?0:1));prev=row;}return prev[b.length];}
export function approximateCatalogScore(query:string,name:string,category=''){
 const terms=aiWords(expandCatalogAliases(query)).filter(w=>w.length>=4);const words=categoryWords(expandCatalogAliases(name+' '+category));let score=0;
 for(const term of terms){const stem=term.length>4&&term.endsWith('s')?term.slice(0,-1):term;let best=0;for(const word of words){const allowance=Math.max(stem.length,word.length)>=8?2:1;if(Math.abs(word.length-stem.length)>allowance)continue;const distance=editDistance(stem,word);if(distance<=allowance)best=Math.max(best,distance===0?4:distance===1?3:2);}score+=best;}
 return score;
}
export function addonSignature(addons:CheckoutItem['addons']){return (addons||[]).map(a=>`${a.groupId}:${a.addonId}`).sort().join('|');}
