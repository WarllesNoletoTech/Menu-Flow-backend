// Civil dates (not UTC days), with explicit timezone and bounded history reads.
export function civilDay(value:Date|string|number,timezone:string):string {
 const date=new Date(value);if(!Number.isFinite(date.getTime()))return '';
 const fmt=(zone:string)=>new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
 try{return fmt(timezone);}catch{return fmt('America/Belem');}
}
const norm=(s:string)=>s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/[!?.,]+$/,'').replace(/\s+/g,' ');
const days=['domingo','segunda','terca','quarta','quinta','sexta','sabado'];
const shift=(day:string,n:number)=>new Date(Date.parse(day+'T12:00:00Z')+n*86400000).toISOString().slice(0,10);
export type HistoryReference={kind:'LAST'|'PREVIOUS'|'FAVORITE'|'RANGE';from?:string;through?:string};
export function historyReference(text:string,timezone:string,now:Date=new Date()):HistoryReference|undefined{
 if(/[?？]/u.test(text))return;
 const s=norm(text);
 // An habitual order is a history reference, not a product name. Only standalone requests.
 if(/^(?:(?:me )?(?:manda|mande|envia|envie|ve|traz|pode mandar|pode enviar)|quero|qro|queria|repete|repetir|faz|faca) (?:o |meu |o meu )?(?:pedido )?(?:de sempre|habitual|favorito)$/.test(s))return {kind:'FAVORITE'};
 if(!/\b(?:repete|repetir|mesmo|igual|penultimo|quero (?:o |meu )?pedido|manda (?:o |meu )?pedido)\b/.test(s)||/\b(?:nao|sem|troca|trocar|tira|tirar|mas|so muda|cancelar|e|tambem|acrescenta|adiciona|coloca)\b/.test(s)||s.length>100)return;
 if(/\b(?:de sempre|habitual|favorito)\b/.test(s))return {kind:'FAVORITE'};
 if(/\bpenultimo\b/.test(s))return {kind:'PREVIOUS'};
 const today=civilDay(now,timezone);
 const explicit=s.match(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{4}))?\b/);if(explicit){const year=explicit[3]||today.slice(0,4);const date=`${year}-${explicit[2].padStart(2,'0')}-${explicit[1].padStart(2,'0')}`;const stamp=Date.parse(date+'T12:00:00Z');if(Number.isFinite(stamp)&&new Date(stamp).toISOString().slice(0,10)===date&&date<=today)return {kind:'RANGE',from:date,through:date};return undefined;}
 if(/\bontem\b/.test(s))return {kind:'RANGE',from:shift(today,-1),through:shift(today,-1)};
 if(/\bsemana passada\b/.test(s)){const weekday=new Date(today+'T12:00:00Z').getUTCDay();const monday=shift(today,-((weekday+6)%7));return {kind:'RANGE',from:shift(monday,-7),through:shift(monday,-1)};}
 if(/\bmes passado\b/.test(s)){const end=shift(today.slice(0,7)+'-01',-1);return {kind:'RANGE',from:end.slice(0,7)+'-01',through:end};}
 const weekday=days.findIndex(d=>new RegExp(`\\b${d}(?:-feira)?\\b`).test(s));
 if(weekday>=0){const current=new Date(today+'T12:00:00Z').getUTCDay();const delta=(current-weekday+7)%7||7;const date=shift(today,-delta);return {kind:'RANGE',from:date,through:date};}
 return undefined;
}
export type HistoryItem={productId?:unknown;quantity:number;addons?:{groupId?:unknown;addonId?:unknown}[]};
export type HistoryRow={_id:unknown;completedAt?:Date|string;items:HistoryItem[]};
const validId=(s:string)=>/^[a-f0-9]{24}$/i.test(s);
export function rankFavorites(rows:HistoryRow[],now=Date.now()){
 const ranked=new Map<string,{id:string;score:number;quantity:number;orders:number}>();
 for(const row of rows){const stamp=Date.parse(String(row.completedAt||''));if(!Number.isFinite(stamp)||stamp>now)continue;const weight=Math.pow(0.5,Math.max(0,now-stamp)/ (30*86400000));const seen=new Set<string>();for(const item of row.items||[]){const id=String(item.productId||'');if(!validId(id)||!Number.isSafeInteger(item.quantity)||item.quantity<1||item.quantity>50)continue;const r=ranked.get(id)||{id,score:0,quantity:0,orders:0};r.quantity+=item.quantity;r.score+=item.quantity*weight;if(!seen.has(id)){r.orders++;seen.add(id);}ranked.set(id,r);}}
 return [...ranked.values()].sort((a,b)=>b.score-a.score||b.orders-a.orders||a.id.localeCompare(b.id));
}
export function matchHistory<T extends HistoryRow>(rows:T[],reference:HistoryReference,timezone:string):T[]{
 if(reference.kind==='LAST')return rows.slice(0,1);if(reference.kind==='PREVIOUS')return rows.slice(1,2);
 if(reference.kind==='RANGE')return rows.filter(r=>{const date=r.completedAt?civilDay(r.completedAt,timezone):'';return !!date&&date>=reference.from!&&date<=reference.through!;});
 const favorite=rankFavorites(rows).find(x=>x.orders>=2);return favorite?rows.filter(r=>r.items.some(i=>String(i.productId)===favorite.id)):[];
}
