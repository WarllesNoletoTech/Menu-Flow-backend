import { foldLanguage } from './whatsapp-language';

export type CatalogMention={name:string;key:string;quantity:number;purpose:'purchase'|'reference'|'information'};
// Keep decimal points and meaningful punctuation; normalize accents, whitespace and hyphens.
export function catalogNameKey(text:string):string {
 return foldLanguage(text).replace(/(\d),(?=\d)/g,'$1.').replace(/[\s_\-\u2010-\u2015]+/gu,'');
}
const amounts:Record<string,number>={um:1,uma:1,dois:2,duas:2,tres:3,quatro:4,cinco:5,seis:6,sete:7,oito:8,nove:9,dez:10};
/** Extract only whole-name requests, never strip observations, negations or additional products. */
export function catalogMentions(text:string):CatalogMention[]{
 if(!text||text.length>180||/[\r\n]/.test(text))return [];
 let rest=foldLanguage(text).replace(/^(?:(?:oi+e*|ola|opa|bom dia|boa tarde|boa noite)[, !.]+)+/,'').trim();
 const question=/[?？]/u.test(rest);
 rest=rest.replace(/[!?.,]+$/g,'').replace(/\s+(?:por favor|pfv|pfvr|pff|obrigad[oa])$/,'').trim();
 let purpose:CatalogMention['purpose']=question?'information':'reference';
 const info=/^(?:(?:(?:quanto|qto|qnt) (?:custa|sai|fica|ta|esta)|qual (?:o )?(?:preco|valor)(?: (?:do|da|de))?|(?:voces |voce |vcs |vc |ce )?(?:tem|vende|vendem)|quero saber (?:o preco (?:do|da|de)|se tem))\s+)/;
 const purchase=/^(?:(?:eu )?(?:quero|qro|kero|queria|keria|vou querer|gostaria de(?: pedir)?|preciso de|manda(?: ai)?|mande|pode mandar|pode me mandar|me ve|me manda|me arruma|me traz|adiciona|acrescenta|coloca(?: ai)?|inclui|bota(?: ai)?|separa(?: ai)?|prefiro|escolho)\s+)/;
 const i=info.exec(rest),p=purchase.exec(rest);
 if(i){purpose='information';rest=rest.slice(i[0].length);}
 else if(p){purpose=question?'information':'purchase';rest=rest.slice(p[0].length);}
 // Checkout commands, negative requests, edits and incomplete questions are not product selections.
 if(!rest||/^(?:sim|nao|s|n|ok|blz|beleza|fechou|nada|menu|cardapio|entrega|retirada|pix|dinheiro|cartao|credito|debito|confirmar|cancelar|finalizar|pedido|atendente|trocar|troca|tirar|tira|remover|remove|sem|qual|quais|quanto|como|onde|quando|por que|porque|sera que|tem como)\b/.test(rest)||/\b(?:nao quero|em vez de|ao inves de|mas|sem|trocar|troca|retirar|remover|tira|cancelar)\b/.test(rest)||/https?:|www\.|[@<>]/i.test(rest))return [];
 const out:CatalogMention[]=[];
 const add=(name:string,quantity:number,kind:CatalogMention['purpose'])=>{
  name=name.trim();const key=catalogNameKey(name);
  if(!name||name.length>100||!/[a-z]/.test(key)||key.length<2||!Number.isSafeInteger(quantity)||quantity<1||quantity>20)return;
  if(!out.some(x=>x.key===key&&x.quantity===quantity))out.push({name,key,quantity,purpose:kind});
 };
 // Try the complete name too: e.g. a product actually called "2 Irmãos".
 add(rest,1,purpose);
 const amount=/^(\d{1,2}|um|uma|dois|duas|tres|quatro|cinco|seis|sete|oito|nove|dez)\s+(.+)$/.exec(rest);
 if(amount){const quantity=amounts[amount[1]]??Number(amount[1]);if(quantity<1||quantity>20)return [];add(amount[2],quantity,purpose==='information'?'information':'purchase');}
 const article=/^(?:o|a|os|as)\s+(.+)$/.exec(rest);if(article)add(article[1],1,purpose);
 return out;
}
const accents:Record<string,string>={a:'[aáàâãä]',e:'[eéèêë]',i:'[iíìîï]',o:'[oóòôõö]',u:'[uúùûü]',c:'[cç]'};
const escape=(v:string)=>v.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
/** Anchored, bounded literal-name lookup, independent of category, featured order or first page. */
export function exactCatalogPattern(mentions:readonly CatalogMention[]):RegExp|undefined {
 if(!mentions.length)return undefined;
 // Use literal Unicode range: MongoDB PCRE2 rejects JavaScript \u escapes. Hyphen last is literal.
 const alternatives=mentions.slice(0,3).map(m=>Array.from(m.key).map(ch=>accents[ch]||(ch==='.'?'[.,]':escape(ch))).join('[\\s_‐-―-]*'));
 return new RegExp('^\\s*(?:'+alternatives.join('|')+')\\s*$','i');
}
export function exactCatalogMatches<T extends {id:string;name:string}>(mentions:readonly CatalogMention[],products:readonly T[]){
 return products.flatMap(product=>mentions.filter(m=>m.key===catalogNameKey(product.name)).map(mention=>({product,mention})));
}
