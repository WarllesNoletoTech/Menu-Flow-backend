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
export function effectiveConfig(s:unknown){const r=record(s)?s:{};const allowed=flags(r.aiFeatures),saved=preferences(r.aiPersonalization);const p=allowed.personalization?saved:{...DEFAULT_PREFERENCES,memory:saved.memory,sales:saved.sales,repeat:saved.repeat,retentionDays:saved.retentionDays};return {enabled:r.aiEnabled===true,allowed,saved,p,memory:r.aiEnabled===true&&allowed.memory&&p.memory,sales:r.aiEnabled===true&&allowed.sales&&p.sales,personalization:r.aiEnabled===true&&allowed.personalization};}
export const privacyCommand=(s:string)=>/^(?:pode lembrar meus pedidos|aceito a memoria|ativar memoria)$/.test(norm(s))?'ALLOW':/^(?:esqueca meus dados|esquecer meus dados|nao lembre meus pedidos|desativar memoria|apagar memoria|esquecer minhas preferencias)$/.test(norm(s))?'FORGET':null;
// Automatic order history within enabled stores; an explicit objection always wins.
export function canRememberHistory(c:{memoryAllowedAt?:unknown;memoryForgotAt?:unknown}|null|undefined):boolean {
 if(!c)return false;
 if(!c.memoryForgotAt)return true;
 const forgotten=(c.memoryForgotAt instanceof Date?c.memoryForgotAt:new Date(String(c.memoryForgotAt))).getTime();
 const allowed=c.memoryAllowedAt?(c.memoryAllowedAt instanceof Date?c.memoryAllowedAt:new Date(String(c.memoryAllowedAt))).getTime():NaN;
 return Number.isFinite(forgotten)&&Number.isFinite(allowed)&&allowed>forgotten;
}
export const repeatRequest=(s:string)=>/^(?:(?:repete|repetir|quero repetir|(?:me )?(?:manda|mande|mandar|envia|envie|pode mandar)) (?:o |meu |o meu )?(?:ultimo|mesmo)(?: pedido)?|(?:quero |manda )?igual (?:ao anterior|da outra vez))$/.test(norm(s));
export const decline=(s:string)=>/^(?:nao|agora nao|nao obrigado|nao obrigada|nao quero|nao precisa|so isso|so o pedido|somente isso|sem|dispenso|nada mais|2)$/.test(norm(s));
export const acceptOffer=(s:string)=>/^(?:1|um|opcao 1|opcao um|sim|sim pode|sim por favor|pode|pode sim|isso|isso mesmo|quero|quero sim|pode acrescentar|pode adicionar|pode incluir|pode colocar|sim pode incluir|sim pode colocar|sim coloca|coloca sim|inclui sim|bota sim|manda junto|pode mandar junto)$/.test(norm(s).replace(/[,;]+/g,'').replace(/\s+/g,' '));
export const historyAllowed=(type:unknown)=>type==='RESTAURANT'||type==='CLOTHING';
const prohibitedSuggestion=(s:string)=>/\b(?:cerveja|chopp|vinho|vodka|whisky|whiskey|cachaca|alcool|alcoolica|alcoolico|gin|licor|medicamento|cigarro|tabaco|energetico|heineken|budweiser|brahma|skol|corona|amstel|stella|spaten|itaipava)\b/.test(norm(s));
const nonAlcoholic=(s:string)=>/\b(?:refrigerantes?|sucos?|aguas?|coca cola|coca-cola|guarana|fanta|sprite|pepsi|limonada|cha gelado|vitamina)\b/.test(norm(s));
export function chooseSuggestion(products:AiProduct[],cartIds:string[],p:AiPreferences,type:unknown,favorites:string[]=[],cartProducts:AiProduct[]=[]):AiProduct|undefined{
 if(type!=='RESTAURANT'&&type!=='CLOTHING')return;
 const safe=products.filter(x=>!cartIds.includes(x.id)&&!p.excludedIds.includes(x.id)&&x.groups.length===0&&x.priceCents>0&&!prohibitedSuggestion(x.name+' '+(x.category||'')+' '+x.description));
 const ranked=safe.filter(x=>{const s=norm(x.category||'');return type==='CLOTHING'?p.priorityIds.includes(x.id)&&/\b(?:acessorios?|cintos?|meias?|bolsas?)\b/.test(s):(p.drinks&&/\b(?:bebidas?|refrigerantes?|sucos?|aguas?)\b/.test(s)&&nonAlcoholic(x.name+' '+s))||(p.desserts&&/\b(?:sobremesas?|doces?|sorvetes?)\b/.test(s))||(p.sides&&/\b(?:acompanhamentos?|porcoes?|batatas?)\b/.test(s));});
 // Prefer genuinely complementary categories, never a second drink/dessert/side
 // merely because it is a different product. No guessing from customer identity.
 const family=(x:AiProduct)=>{const c=norm(x.category||'');return /\b(?:bebidas?|refrigerantes?|sucos?|aguas?)\b/.test(c)?'drink':/\b(?:sobremesas?|doces?|sorvetes?)\b/.test(c)?'dessert':/\b(?:acompanhamentos?|porcoes?|batatas?)\b/.test(c)?'side':'';};
 const present=new Set(cartProducts.filter(x=>cartIds.includes(x.id)).map(family).filter(Boolean));
 const complementary=type==='RESTAURANT'?ranked.filter(x=>!present.has(family(x))):ranked;
 return complementary.sort((a,b)=>Number(p.priorityIds.includes(b.id))-Number(p.priorityIds.includes(a.id))||((favorites.includes(a.id)?favorites.indexOf(a.id):Number.MAX_SAFE_INTEGER)-(favorites.includes(b.id)?favorites.indexOf(b.id):Number.MAX_SAFE_INTEGER))||a.priceCents-b.priceCents||a.id.localeCompare(b.id))[0];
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
