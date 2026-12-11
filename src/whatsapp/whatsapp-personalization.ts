import type { AiProduct } from './whatsapp-ai.logic';
export type FeatureFlags={memory:boolean;sales:boolean;personalization:boolean};
export type AiPreferences={name:string;tone:'friendly'|'formal'|'direct'|'relaxed'|'commercial';emojis:boolean;memory:boolean;repeat:boolean;retentionDays:number;sales:boolean;drinks:boolean;desserts:boolean;sides:boolean;priorityIds:string[];excludedIds:string[];faq:{question:string;answer:string}[];instructions:string;greeting:string};
export const DEFAULT_FLAGS:FeatureFlags={memory:false,sales:false,personalization:false};
export const DEFAULT_PREFERENCES:AiPreferences={name:'',tone:'friendly',emojis:true,memory:true,repeat:true,retentionDays:90,sales:true,drinks:true,desserts:true,sides:true,priorityIds:[],excludedIds:[],faq:[],instructions:'',greeting:''};
const norm=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/[?!.,]+$/,'').replace(/\s+/g,' ');
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const clean=(v:unknown,max:number)=>typeof v==='string'?v.trim().slice(0,max):'';
export function flags(v:unknown):FeatureFlags{const r=record(v)?v:{};return {memory:r.memory===true,sales:r.sales===true,personalization:r.personalization===true};}
export function preferences(v:unknown):AiPreferences{
 const r=record(v)?v:{};const d=DEFAULT_PREFERENCES;
 const ids=(a:unknown):string[]=>Array.isArray(a)?[...new Set(a.filter((x):x is string=>typeof x==='string'&&/^[a-f0-9]{24}$/i.test(x)))].slice(0,30):[];
 const tone=typeof r.tone==='string'&&['friendly','formal','direct','relaxed','commercial'].includes(r.tone)?r.tone as AiPreferences['tone']:d.tone;
 const faq=Array.isArray(r.faq)?r.faq.filter(record).slice(0,20).map(x=>({question:clean(x.question,150),answer:clean(x.answer,400)})).filter(x=>x.question&&x.answer):[];
 return {name:clean(r.name,40).replace(/[^\p{L}\p{N} .-]/gu,''),tone,emojis:typeof r.emojis==='boolean'?r.emojis:d.emojis,memory:typeof r.memory==='boolean'?r.memory:d.memory,repeat:typeof r.repeat==='boolean'?r.repeat:d.repeat,retentionDays:typeof r.retentionDays==='number'&&[30,60,90,180].includes(r.retentionDays)?r.retentionDays:d.retentionDays,sales:typeof r.sales==='boolean'?r.sales:d.sales,drinks:typeof r.drinks==='boolean'?r.drinks:d.drinks,desserts:typeof r.desserts==='boolean'?r.desserts:d.desserts,sides:typeof r.sides==='boolean'?r.sides:d.sides,priorityIds:ids(r.priorityIds),excludedIds:ids(r.excludedIds),faq,instructions:clean(r.instructions,600),greeting:clean(r.greeting,140)};
}
export function effectiveConfig(s:unknown){const r=record(s)?s:{};const allowed=flags(r.aiFeatures),saved=preferences(r.aiPersonalization);const p=allowed.personalization?saved:{...DEFAULT_PREFERENCES,memory:saved.memory,sales:saved.sales,repeat:saved.repeat,retentionDays:saved.retentionDays,drinks:saved.drinks,desserts:saved.desserts,sides:saved.sides,priorityIds:saved.priorityIds,excludedIds:saved.excludedIds};return {enabled:r.aiEnabled===true,allowed,saved,p,memory:r.aiEnabled===true&&allowed.memory&&p.memory,sales:r.aiEnabled===true&&allowed.sales&&p.sales,personalization:r.aiEnabled===true&&allowed.personalization};}
const memoryObject='(?:meus dados|minhas informacoes|minhas preferencias|meu historico(?: de pedidos)?|(?:a |minha )?memoria)';
const revokeMemoryClause=new RegExp(`^(?:(?:pode |podem )?(?:esqueca|esquece|esquecer|apague|apaga|apagar|remova|remove|remover|exclua|excluir|desative|desativa|desativar) ${memoryObject}|nao (?:use|usa|usar|utilize|utiliza|utilizar|reutilize|reutiliza|reutilizar|lembre|lembra|lembrar|guarde|guarda|guardar|salve|salva|salvar) (?:mais )?(?:os )?(?:meus pedidos(?: antigos| anteriores)?|${memoryObject}))$`);
const memoryPurpose=/\s+(?:para|pra) (?:me )?(?:recomendar(?: (?:nada|algo|produtos|pedidos))?|fazer (?:recomendacoes|sugestoes)|personalizar(?: (?:o |meu )?atendimento)?)$/;
/** Recognize explicit objections without sending personal history to a model.
 * Every clause must be a revocation or courtesy: a quotation, negated erasure,
 * hypothetical discussion or conflicting follow-up is not an instruction. */
export function privacyCommand(s:string):'ALLOW'|'FORGET'|null {
 const text=norm(s);
 if(/[?？]/u.test(s))return null;
 // Granting permission remains confined to the existing affirmative commands.
 if(/^(?:pode lembrar meus pedidos|aceito a memoria|ativar memoria)$/.test(text))return 'ALLOW';
 const clauses=text.split(/\s+e\s+|[,;.!]+/u).map(value=>value.trim().replace(/^(?:por favor|pfv)\s+/,'').replace(/\s+(?:por favor|pfv|obrigad[oa])$/,'').replace(memoryPurpose,'')).filter(Boolean);
 const courtesy=(value:string)=>/^(?:por favor|pfv|obrigad[oa])$/.test(value);
 return clauses.some(value=>revokeMemoryClause.test(value))&&clauses.every(value=>courtesy(value)||revokeMemoryClause.test(value))?'FORGET':null;
}
// Automatic order history within enabled stores; an explicit objection always wins.
export function canRememberHistory(c:{memoryAllowedAt?:unknown;memoryForgotAt?:unknown}|null|undefined):boolean {
 if(!c)return false;
 if(!c.memoryForgotAt)return true;
 const forgotten=(c.memoryForgotAt instanceof Date?c.memoryForgotAt:new Date(String(c.memoryForgotAt))).getTime();
 const allowed=c.memoryAllowedAt?(c.memoryAllowedAt instanceof Date?c.memoryAllowedAt:new Date(String(c.memoryAllowedAt))).getTime():NaN;
 return Number.isFinite(forgotten)&&Number.isFinite(allowed)&&allowed>forgotten;
}
export const repeatRequest=(s:string)=>!/[?？]/u.test(s)&&/^(?:(?:repete|repetir|quero repetir|(?:me )?(?:manda|mande|mandar|envia|envie|pode mandar)) (?:o |meu |o meu )?(?:ultimo|mesmo)(?: pedido)?|(?:quero |manda )?igual (?:ao anterior|da outra vez))$/.test(norm(s));
export const decline=(s:string)=>/^(?:nao|agora nao|nao obrigado|nao obrigada|nao quero|nao precisa|so isso|so o pedido|somente isso|sem|dispenso|nada mais|2)$/.test(norm(s));
export const declineCommercialOffer=(s:string)=>decline(s)||/^(?:nao[, ]+)?(?:so|somente|apenas) (?:isso|(?:o|a) (?:pedido|pizza|lanche|marmita|combo))(?: mesmo)?$|^(?:nao[, ]+)?(?:sem mais nada|sem extras|sem adicionais|nao quero mais nada|nao preciso de mais nada)$/.test(norm(s));
export const acceptOffer=(s:string)=>!/[?？]/u.test(s)&&/^(?:1|um|opcao 1|opcao um|sim|sim pode|sim por favor|pode|pode sim|isso|isso mesmo|quero|quero sim|pode acrescentar|pode adicionar|pode incluir|pode colocar|sim pode incluir|sim pode colocar|sim coloca|coloca sim|inclui sim|bota sim|manda junto|pode mandar junto)$/.test(norm(s).replace(/[,;]+/g,'').replace(/\s+/g,' '));
export const historyAllowed=(type:unknown)=>type==='RESTAURANT'||type==='CLOTHING';
const prohibitedSuggestion=(s:string)=>/\b(?:cerveja|chopp|vinho|vodka|whisky|whiskey|cachaca|alcool|alcoolica|alcoolico|gin|licor|medicamento|cigarro|tabaco|energetico|heineken|budweiser|brahma|skol|corona|amstel|stella|spaten|itaipava)\b/.test(norm(s));
const nonAlcoholic=(s:string)=>/\b(?:refrigerantes?|sucos?|aguas?|coca[ -]?cola|guarana|fanta|sprite|pepsi|limonada|cha gelado|vitamina|cafe|agua de coco)\b/.test(norm(s));
type SalesFamily='drink'|'dessert'|'side'|'main'|'accessory'|'unknown';
const drinkCategory=/\b(?:bebidas?|refrigerantes?|sucos?|aguas?|cafes?|ch[aá]s?)\b/;
const dessertCategory=/\b(?:sobremesas?|doces?|sorvetes?|acais?|bolos?|tortas doces?)\b/;
const sideCategory=/\b(?:acompanhamentos?|porcoes?|batatas?)\b/;
const drinkName=/\b(?:refrigerantes?|sucos?|agua mineral|agua com gas|agua sem gas|coca[ -]?cola|guarana|fanta|sprite|pepsi|limonada|cha gelado|vitamina|cafe|agua de coco)\b/;
const dessertName=/\b(?:brownie|pudim|mousse|sorvete|acai|brigadeiro|sobremesa|bolo|torta doce)\b/;
const sideName=/\b(?:batata frita|fritas|onion rings|aneis de cebola|nuggets|mandioca frita|porcao de|farofa|polenta frita)\b/;
const mainName=/\b(?:pizza[s]?|hamburguer(?:es)?|burger[s]?|lanche[s]?|x[- ]?burguer|x[- ]?salada|x[- ]?bacon|sanduiche[s]?|marmita[s]?|refeic(?:ao|oes)|almoco[s]?|jantar|prato[s]?|massas?|macarrao|lasanha|esfiha[s]?|pastel|pasteis|churrasco|assados?|comida|combo[s]?|yakisoba|sushi|temaki|tapioca[s]?)\b/;
function family(x:AiProduct):SalesFamily {
 const c=norm(x.category||''),n=norm(x.name);
 // A pizza doce, combo de hambúrguer ou lanche com refrigerante is not a standalone complement.
 if(mainName.test(n)||mainName.test(c)&&!drinkCategory.test(c)&&!dessertCategory.test(c)&&!sideCategory.test(c))return 'main';
 if(drinkCategory.test(c)&&nonAlcoholic(n+' '+c)||drinkName.test(n)&&!dessertName.test(n))return 'drink';
 if(dessertCategory.test(c)||dessertName.test(n))return 'dessert';
 if(sideCategory.test(c)||sideName.test(n))return 'side';
 if(/\b(?:acessorios?|cintos?|meias?|bolsas?)\b/.test(c))return 'accessory';
 return 'unknown';
}
// Only suppress offers for explicit whole-order limits, not "só calabresa" in a flavor selection.
export function skipCommercialOffer(raw:string):boolean {
 const s=norm(raw||'');
 return /\b(?:sem (?:mais nada|adicionais|extras|sugestoes|ofertas|bebidas?|refrigerantes?|sobremesas?|acompanhamentos?|lactose|gluten|acucar)|nao (?:quero|preciso|aceito) (?:mais nada|adicionais|extras|sugestoes|ofertas|bebidas?|refrigerantes?|sobremesas?|acompanhamentos?)|so (?:isso|o pedido|a pizza|o lanche|a marmita|o combo)(?: mesmo)?$|somente isso|nada mais|pode (?:fechar|finalizar)|finaliza(?:r)? (?:o )?pedido|fecha (?:o )?pedido|(?:tenho|posso gastar|quero gastar|orcamento|no maximo) (?:de |ate )?(?:r\$\s*)?\d+(?:[,.]\d+)?(?: reais)?|ate (?:r\$\s*\d+(?:[,.]\d+)?|\d+(?:[,.]\d+)? reais)|mais barato|economizar|alergi[ac]|intolerancia|diabetes|estou com pressa|to com pressa)\b/.test(s);
}
function includedFamilies(x:AiProduct):SalesFamily[]{
 const f=family(x), result:SalesFamily[]=f==='unknown'?[]:[f];
 // Explicitly bundled complements: inspect name/description only for main products.
 if(f==='main'){
  const s=norm(x.name+' '+(x.description||''));
  if(/\b(?:combo|acompanha|inclui|inclus[oa]|servido com|vem com)\b|\+/.test(s)){
   if(drinkName.test(s)||/\b(?:bebida[s]?|refrigerante[s]?)\b/.test(s))result.push('drink');
   if(dessertName.test(s)||/\bsobremesas?\b/.test(s))result.push('dessert');
   if(sideName.test(s)||/\bacompanhamentos?\b/.test(s))result.push('side');
  }
 }
 return result;
}
export function chooseSuggestion(products:AiProduct[],cartIds:string[],p:AiPreferences,type:unknown,favorites:string[]=[],cartProducts:AiProduct[]=[],cartItems:readonly {productId:string;quantity:number}[]=[]):AiProduct|undefined{
 if(type!=='RESTAURANT'&&type!=='CLOTHING')return;
 const safe=products.filter(x=>!cartIds.includes(x.id)&&!p.excludedIds.includes(x.id)&&!x.approximate&&x.groups.length===0&&Number.isSafeInteger(x.priceCents)&&x.priceCents>0&&!prohibitedSuggestion(x.name+' '+(x.category||'')+' '+x.description));
 const cart=cartProducts.filter(x=>cartIds.includes(x.id));
 const present=new Set(cart.flatMap(includedFamilies));
 const mains=cart.filter(x=>family(x)==='main');
 const meal=mains.map(x=>norm(x.name+' '+(x.category||''))).join(' ');
 const cartBase=cart.reduce((sum,x)=>sum+x.priceCents*(cartItems.filter(i=>i.productId===x.id).reduce((n,i)=>n+i.quantity,0)||1),0);
 const mainQuantity=mains.reduce((sum,x)=>sum+(cartItems.filter(i=>i.productId===x.id).reduce((n,i)=>n+i.quantity,0)||1),0);
 const shared=/\b(?:familia|gigante|gg|grande)\b/.test(meal)||mainQuantity>=2;
 const sandwich=/\b(?:hamburguer(?:es)?|burger[s]?|lanche[s]?|sanduiche[s]?|x[- ]?salada|x[- ]?bacon|x[- ]?burguer)\b/.test(meal);
 const ranked=safe.filter(x=>{
  const f=family(x);
  if(type==='CLOTHING')return f==='accessory'&&p.priorityIds.includes(x.id);
  if(present.has(f))return false;
  // Unknown product categories are not guessed; familiar snack/drink combinations remain eligible.
  if(cart.length&&!present.size)return false;
  return (f==='drink'&&p.drinks&&nonAlcoholic(x.name+' '+(x.category||'')))||(f==='dessert'&&p.desserts)||(f==='side'&&p.sides);
 });
 const score=(x:AiProduct)=>{
  const f=family(x),n=norm(x.name);let value=0;
  if(type==='RESTAURANT'){
   value+=f==='drink'?38:f==='side'?(sandwich?64:25):(!mains.length&&present.has('drink')?38:20);
   if(f==='drink'){
    // Pizza pairs naturally with soda. Water remains eligible, especially with an explicit favorite.
    if(/\bpizzas?\b/.test(meal)){
     const soda=/\b(?:refrigerantes?|coca[ -]?cola|guarana|fanta|sprite|pepsi)\b/.test(n);
     const water=/\b(?:agua mineral|agua (?:com|sem) gas)\b/.test(n);
     if(soda)value+=10;
     if(water&&!favorites.includes(x.id)&&!p.priorityIds.includes(x.id))value-=16;
    }
    const large=/\b(?:[12][,.]?[025]?\s*(?:l|litros?)|1500\s*ml|2000\s*ml|litrao)\b/.test(n);
    const small=/\b(?:lata|[2-6]\d{2}\s*ml|long neck)\b/.test(n);
    value+=shared?(large?15:small?-8:0):(small?10:large?-8:0);
   }
   if(cartBase>0){const ratio=x.priceCents/cartBase;value+=ratio<=0.35?12:ratio<=0.6?4:ratio>1?-35:-12;}
  }
  if(p.priorityIds.includes(x.id))value+=18;
  const favorite=favorites.indexOf(x.id);if(favorite>=0)value+=Math.max(5,16-favorite);
  return value;
 };
 return ranked.sort((a,b)=>score(b)-score(a)||a.priceCents-b.priceCents||a.id.localeCompare(b.id))[0];
}
// Conservative hybrid FAQ: exact match first, then explicit semantic families.
// Unknown or ambiguous topics never inherit an unrelated answer.
const faqTopics:Record<string,RegExp>={parking:/\b(?:estacion\w*|vaga[s]? (?:para (?:o |meu )?carro|de estacionamento)|onde (?:deixo|parar|guardar) (?:o |meu )?carro)\b/,reservation:/\b(?:reserv\w*|guardar (?:uma )?mesa|marcar (?:uma )?mesa)\b/,accessibility:/\b(?:acessibilidade|cadeira de rodas|cadeirante|rampa)\b/,pets:/\b(?:pet[s]?|cachorr\w*|animal|animais)\b/,wifi:/\b(?:wi[ -]?fi|internet)\b/};
const dynamicFaq=/\b(?:preco|valor|taxa|desconto|promocao|horario|aberto|fechado|pagamento|pix|estoque|disponivel|entrega|retirada|pedido|comprar|quero|medicamento|alergia|hoje|amanha|agora|quanto|cancelar|confirmar)\b/;
function topic(q:string){return Object.keys(faqTopics).filter(k=>faqTopics[k].test(q));}
export function faqReply(text:string,p:AiPreferences){const q=norm(text);if(dynamicFaq.test(q))return;const safe=p.faq.filter(f=>!dynamicFaq.test(norm(f.question))&&!dynamicFaq.test(norm(f.answer)));const exact=safe.find(f=>norm(f.question)===q);if(exact)return exact.answer;
 const topics=topic(q);if(topics.length!==1||/\b(?:nao|sem|exceto|mas|e se)\b/.test(q))return;const matched=safe.filter(f=>{const t=topic(norm(f.question));return t.length===1&&t[0]===topics[0];});return matched.length===1?matched[0].answer:undefined;
}
export function toneReply(text:string,p:AiPreferences){
 const hint=norm(p.instructions);const noEmoji=!p.emojis||/\b(?:sem emojis?|nao (?:use|utilize) emojis?)\b/.test(hint);
 let result=noEmoji?text.replace(/\p{Extended_Pictographic}\uFE0F?/gu,'').replace(/ +\n/g,'\n').trim():text;
 const formal=p.tone==='formal'||/\b(?:tom formal|mais formal|linguagem formal)\b/.test(hint);
 if(formal)result=result.replace(/^Prontinho!/,'Pedido registrado!').replace(/^Combinado!/,'Certo.').replace(/^Me conta o que/,'Por favor, informe o que');
 return result;
}
export function greetingPrefix(p:AiPreferences,name:string){const who=p.name?`Sou ${p.name}, assistente virtual com IA de ${name}.`:`Sou a assistente virtual com IA de ${name}.`;const tone=/\b(?:tom formal|mais formal|linguagem formal)\b/.test(norm(p.instructions))?'formal':p.tone;const custom=p.greeting.replace(/Se quiser facilitar os próximos pedidos,? diga [“"']?pode lembrar meus pedidos[”"']?\.?/gi,'').trim();const start=custom||({friendly:'Oi! Que bom ter você por aqui!',formal:'Olá! Seja bem-vindo(a).',direct:'Olá!',relaxed:'Oi! Tudo bem?',commercial:'Olá! Vamos encontrar algo para você?'})[tone];return toneReply(`${start} ${who}`,p);}
