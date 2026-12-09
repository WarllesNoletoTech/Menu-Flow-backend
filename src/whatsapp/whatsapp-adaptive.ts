import type { AiProduct } from './whatsapp-ai.logic';
import { nextAddressField } from './whatsapp-ai.logic';
import { exactAddonChoices } from './whatsapp-choice';
import { collectAddress, explicitAddressFragment } from './whatsapp-address';
import { orderWithCheckout, type CheckoutFacts } from './whatsapp-intelligence';
import { foldLanguage } from './whatsapp-language';
import { QUALITY_LESSONS, type QualityCode } from './whatsapp-quality';

export const adaptiveEnabled=()=>process.env.WHATSAPP_AI_ADAPTIVE!=='false';
type Group=AiProduct['groups'][number];
/** Only IDs from the current group; an incomplete required group is saved, not committed to the cart. */
export function progressiveGroup(group:Group,previous:readonly {groupId:string;addonId:string}[],next:readonly string[]):{ids:string[];complete:boolean}|null{
 const prior=previous.filter(a=>a.groupId===group.id).map(a=>a.addonId);
 if(!next.length&&group.min>0||new Set(next).size!==next.length||next.some(id=>!group.addons.some(a=>a.id===id)))return null;
 const ids=prior.length>0&&prior.length<group.min&&next.length<group.min?[...new Set([...prior,...next])]:[...next];
 if(!ids.length&&group.min>0||ids.length>group.max||ids.some(id=>!group.addons.some(a=>a.id===id)))return null;
 return {ids,complete:ids.length>=group.min};
}
/** Single short typo -> explicit proposal, never automatic selection. */
export function addonTypoProposal(raw:string,group:Group):string|undefined{
 if(/[?？,;\n/]/u.test(raw)||exactAddonChoices(raw,group))return;
 const text=foldLanguage(raw).replace(/[.!]+$/,'').trim();
 if(!/^[a-z]{5,30}$/.test(text))return;
 const one=(a:string,b:string)=>{if(Math.abs(a.length-b.length)>1||a===b)return false;if(a.length===b.length){const d=[...a].map((x,i)=>x===b[i]?-1:i).filter(i=>i>=0);return d.length===1||d.length===2&&d[1]===d[0]+1&&a[d[0]]===b[d[1]]&&a[d[1]]===b[d[0]];}const [s,l]=a.length<b.length?[a,b]:[b,a];let i=0;while(i<s.length&&s[i]===l[i])i++;return s.slice(i)===l.slice(i+1);};
 const matches=group.addons.filter(a=>one(text,foldLanguage(a.name)));
 return matches.length===1?matches[0].id:undefined;
}
/** Stage-scoped cash response. Does not approve or submit orders. */
export function cashAnswer(raw:string,stage?:string):{needsChange:boolean;changeForCents?:number}|undefined{
 if(stage!=='change'||/[?？]/u.test(raw))return;
 const s=foldLanguage(raw).replace(/[.!]+$/,'').trim();
 if(/^(?:nao precisa|nao precisa de troco|nao preciso de troco|nao vou precisar|valor exato|dinheiro certinho|tenho o valor exato)$/.test(s))return {needsChange:false};
 const m=/^(?:tenho|vou pagar com|vou dar|pago com|nota de)\s+(?:r\$\s*)?(\d{1,6})(?:[,.](\d{1,2}))?(?: reais)?$/.exec(s);
 if(!m)return;const cents=Number(m[1])*100+Number((m[2]||'').padEnd(2,'0'));return cents>0?{needsChange:true,changeForCents:cents}:undefined;
}
/** Only an explicit labeled fragment or number while collecting address may carry payment suffix. */
export function compoundAddress(raw:string,prior:Record<string,string>,stage:string|undefined,city:string,state:string,knownNeighborhoods:readonly string[]=[]):{collected:ReturnType<typeof collectAddress>;facts:CheckoutFacts}|undefined{
 const split=orderWithCheckout(raw);if(!split||!split.facts.paymentMethod||split.facts.fulfillment||split.facts.previousAddress)return;
 const fragment=split.order.trim();
 if(!explicitAddressFragment(fragment)&&!(stage==='address'&&!!prior.street&&/^\d+[a-z]?(?:\s*[,;]\s*|\s+|$)/i.test(fragment)))return;
 const collected=collectAddress(fragment,prior,city,state,knownNeighborhoods);
 if(!collected.error&&!Object.keys(collected.partial).some(k=>collected.partial[k]!==prior[k])&&nextAddressField(prior))return;
 return {collected,facts:split.facts};
}
/** Aggregate existing fixed codes, once per event row. Never pass raw chats to the provider. */
export function adaptiveLessons(rows:readonly unknown[],stage?:string):string[]{
 const counts=new Map<QualityCode,number>();
 const preferred:QualityCode[]=stage==='choice'?['ADDON_CLARIFICATION','CLARIFICATION']:stage==='confirm'?['CONFIRMATION_REVIEW','CART_COMPLAINT']:['FALLBACK','CART_EDIT'];
 for(const row of rows.slice(0,40)){if(!row||typeof row!=='object')continue;const events=(row as {aiQualityEvents?:unknown}).aiQualityEvents;if(!Array.isArray(events))continue;for(const code of new Set(events)){if(typeof code==='string'&&Object.hasOwn(QUALITY_LESSONS,code)){const k=code as QualityCode;counts.set(k,(counts.get(k)||0)+1);}}}
 return [...counts].sort(([a,x],[b,y])=>Number(preferred.includes(b))-Number(preferred.includes(a))||y-x||a.localeCompare(b)).slice(0,4).map(([code])=>QUALITY_LESSONS[code]);
}

/** Only explicitly labeled corrections, with original casing preserved. */
export function addressCorrection(raw:string):string|undefined{
 if(/[?？]/u.test(raw))return;
 const m=/^(?:na verdade|corrigindo|corre[çc][aã]o|o correto [ée])[,;:\s]+((?:rua|avenida|travessa|bairro|n[uú]mero|n[º°]|complemento|refer[êe]ncia)\s*:?[\s\S]+)$/i.exec(raw.trim());
 return m&&explicitAddressFragment(m[1])?m[1]:undefined;
}
