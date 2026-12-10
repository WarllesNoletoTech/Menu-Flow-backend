/** RC10.3 — deterministic, read-only commercial guidance. Never authorizes a purchase. */
import { foldLanguage } from './whatsapp-language';
import { explicitDialogueBudget } from './whatsapp-dialogue-context';
import { aiMoney, parseAiItems, type AiProduct } from './whatsapp-ai.logic';
import { applyAddonPricing } from '../orders/addon-pricing';
import type { CheckoutItem } from '../orders/orders.service';
export const commercialEnabled=()=>process.env.WHATSAPP_AI_COMMERCIAL_V2!=='false';
export type CommercialQuery={kind:'budget'|'combos'|'cheaper';budgetCents?:number;explicitBudget?:boolean};
export function commercialQuery(raw:string):CommercialQuery|undefined{
 if(/[\n\r]/.test(raw))return;
 const s=foldLanguage(raw).replace(/[?!.]+$/,'').trim();
 const explicit=explicitDialogueBudget(raw);
 if(explicit!==undefined)return {kind:'budget',budgetCents:explicit,explicitBudget:true};
 const m=/^(?:o que (?:tem|da para pedir|posso pedir)|(?:quais|tem) (?:as )?opcoes|(?:tem|algum) combo) (?:por |de )?ate (?:r\$\s*)?(\d{1,5}(?:[,.]\d{1,2})?)(?: reais)?$/.exec(s);
 if(m){const cents=explicitDialogueBudget('até '+m[1]);if(cents!==undefined)return {kind:/combo/.test(s)?'combos':'budget',budgetCents:cents};}
 if(/^(?:quais (?:sao )?(?:os )?combos(?: disponiveis)?|tem (?:algum )?combos?|qual (?:e o )?combo (?:compensa(?: mais)?|vale mais a pena|mais barato|tem melhor custo beneficio)|(?:compare|comparar|me mostre|mostra) (?:os )?combos|combos mais baratos)$/.test(s))return {kind:'combos'};
 if(/^(?:ta caro|esta caro|ficou caro|muito caro|tem (?:algo|alguma coisa|alguma opcao|uma opcao)?\s*mais barat[oa]|(?:alguma|uma) opcao mais barata|(?:quero|prefiro) algo mais barato|tem como economizar|da para economizar)$/.test(s))return {kind:'cheaper'};
}
const blocked=/\b(?:cerveja|chopp|vinho|vodka|whisky|whiskey|cachaca|alcool|alcoolica|alcoolico|gin|licor|medicamento|cigarro|tabaco|energetico|heineken|budweiser|brahma|skol|corona|amstel|stella|spaten|itaipava)\b/;
const meal=/\b(?:pizzas?|hamburguer(?:es)?|burger[s]?|lanches?|x[- ]?tudo|x[- ]?salada|x[- ]?bacon|sanduiches?|marmitas?|refeic(?:ao|oes)|almocos?|jantar|pratos?|massas?|macarrao|lasanha|esfihas?|pastel|pasteis|churrasco|assados?|combos?|yakisoba|sushi|temaki|tapiocas?)\b/;
const validMoney=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
/** Minimum selectable price, not a final quote. Required group choices cannot be silently assumed. */
export function minimumCommercialPrice(p:AiProduct):number|undefined{
 if(p.approximate||!validMoney(p.priceCents)||p.priceCents<=0)return;
 let total=p.priceCents;
 for(const g of p.groups){
  if(!Number.isSafeInteger(g.min)||!Number.isSafeInteger(g.max)||g.min<0||g.max<g.min||g.min>g.addons.length)return;
  if(g.min===0)continue;
  if(!['SUM','MAX'].includes(g.mode)||g.addons.some(a=>!validMoney(a.priceCents)))return;
  const choices=g.addons.map(a=>a.priceCents).sort((a,b)=>a-b).slice(0,g.min);
  total+=g.mode==='MAX'?choices.at(-1)!:choices.reduce((n,v)=>n+v,0);
 }
 return validMoney(total)?total:undefined;
}
export function commercialOptions(pool:AiProduct[],query:CommercialQuery,excluded:string[],category?:string,below?:number){
 const byId=new Map(pool.map(p=>[p.id,p]));
 return [...byId.values()].flatMap(p=>{
  const label=foldLanguage(p.name+' '+(p.category||'')+' '+p.description),name=foldLanguage(p.name+' '+(p.category||''));
  if(excluded.includes(p.id)||blocked.test(label)||!meal.test(name))return [];
  if(query.kind==='combos'&&!/\bcombos?\b/.test(name))return [];
  if(category&&foldLanguage(p.category||'')!==foldLanguage(category))return [];
  const cents=minimumCommercialPrice(p);
  if(cents===undefined||query.budgetCents!==undefined&&cents>query.budgetCents||below!==undefined&&cents>=below)return [];
  return [{product:p,cents,configurable:p.groups.length>0}];
 }).sort((a,b)=>a.cents-b.cents||a.product.name.localeCompare(b.product.name)||a.product.id.localeCompare(b.product.id)).slice(0,4);
}
export function commercialSubtotal(items:CheckoutItem[],products:AiProduct[]):number|undefined{
 const rows=parseAiItems(items.map(i=>({...i,addons:i.addons||[]})),products);if(!rows)return;
 let total=0;
 for(const row of rows){const p=products.find(x=>x.id===row.productId)!;if(!validMoney(p.priceCents))return;
  const selected=(row.addons||[]).map(a=>{const cents=p.groups.find(g=>g.id===a.groupId)!.addons.find(o=>o.id===a.addonId)!.priceCents;return {groupId:a.groupId,priceCents:cents,price:cents/100};});
  if(selected.some(a=>!validMoney(a.priceCents)))return;
  total+=row.quantity*(p.priceCents+applyAddonPricing(p.groups.map(g=>({_id:g.id,pricingMode:g.mode})),selected).reduce((n,a)=>n+a.priceCents,0));
 }
 return validMoney(total)?total:undefined;
}
export function renderCommercialOptions(rows:ReturnType<typeof commercialOptions>):string{
 return rows.map(({product:p,cents,configurable})=>`• ${p.name} — ${configurable?'a partir de ':''}${aiMoney(cents)}${p.description?' ('+p.description+')':''}`).join('\n');
}
