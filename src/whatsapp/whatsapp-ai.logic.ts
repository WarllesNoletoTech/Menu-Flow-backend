import type { CheckoutItem } from '../orders/orders.service';
export const aiMoney=(c:number)=> (c/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
export const aiOid=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{24}$/i.test(s);
export function aiLimit(value:unknown,fallback:number,max:number){const n=Number(value);return Number.isSafeInteger(n)&&n>0&&n<=max?n:fallback;}
export function aiWords(text:string){return [...new Set(text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').split(/[^a-z0-9]+/).filter(w=>w.length>=3&&!['quero','gostaria','uma','para','com','tem','qual','quanto','por','favor','pedido','adicionar','remover','trocar','mais','meu','fazer','voces','voce','sem'].includes(w)))].slice(0,10);}
export function escapeAIRegex(s:string){return s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}
export type AiProduct={id:string;name:string;description:string;priceCents:number;groups:{id:string;name:string;min:number;max:number;mode:string;addons:{id:string;name:string;priceCents:number}[]}[]};
export function parseAiItems(value:unknown,products:AiProduct[]):CheckoutItem[]|null{
 if(!Array.isArray(value)||!value.length||value.length>15)return null;
 const items:CheckoutItem[]=[];let count=0;
 for(const row of value){if(!row||!aiOid(row.productId)||!Number.isSafeInteger(row.quantity)||row.quantity<1||row.quantity>20||!Array.isArray(row.addons)||row.addons.length>30)return null;count+=row.quantity;if(count>50)return null;
 const product=products.find(p=>p.id===row.productId);if(!product)return null;const seen=new Set<string>();
 for(const a of row.addons){if(!a||!aiOid(a.groupId)||!aiOid(a.addonId)||!product.groups.find(g=>g.id===a.groupId)?.addons.some(x=>x.id===a.addonId)||seen.has(a.groupId+':'+a.addonId))return null;seen.add(a.groupId+':'+a.addonId);}
 for(const group of product.groups){const n=row.addons.filter((a:any)=>a.groupId===group.id).length;if(n<group.min||n>group.max)return null;}
 items.push({productId:row.productId,quantity:row.quantity,addons:row.addons.map((a:any)=>({groupId:a.groupId,addonId:a.addonId})),observation:typeof row.observation==='string'?row.observation.slice(0,150):undefined});}
 return items;
}
export function redactAI(text:string){return text.slice(0,600).replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g,'[dado omitido]').replace(/\b(?:\d[ .()-]?){8,}\b/g,'[número omitido]').replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi,'[e-mail omitido]');}
export function estimatedAiCost(input:number,output:number,rateIn:number,rateOut:number,fx:number){return [input,output,rateIn,rateOut,fx].every(n=>Number.isFinite(n)&&n>=0)&&fx>0&&(rateIn>0||rateOut>0)?(input*rateIn+output*rateOut)/1e6*fx:null;}
