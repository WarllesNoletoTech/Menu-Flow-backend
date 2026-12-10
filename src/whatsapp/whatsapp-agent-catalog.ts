import type { AiProduct } from './whatsapp-ai.logic';
import { commerceLanguage } from './whatsapp-language';

export const OPTION_PAGE_SIZE=30;
export type OptionLookup={produtoId:string;grupoId?:string|null;busca?:string|null;pagina?:number|null};

/** Paginates the live, tenant-scoped catalogue already held by this turn.
 * A compact first prompt is not the catalogue's final boundary. */
export function catalogOptionPage(product:AiProduct,query:OptionLookup){
 const page=query.pagina??1;
 const normalize=(value:string)=>commerceLanguage(value).replace(/[^a-z0-9]+/g,' ').trim();
 const term=normalize(query.busca||'');
 if(query.grupoId&&!product.groups.some(g=>g.id===query.grupoId))return {produtos:[],erro:'grupo_fora_do_contexto'};
 const groups=query.grupoId?product.groups.filter(g=>g.id===query.grupoId):product.groups;
 const choices=groups.flatMap(group=>group.addons.filter(addon=>!term||normalize(addon.name).includes(term)).map(addon=>({group,addon})));
 const selected=choices.slice((page-1)*OPTION_PAGE_SIZE,page*OPTION_PAGE_SIZE);
 const selectedIds=new Set(selected.map(x=>`${x.group.id}:${x.addon.id}`));
 const totalPages=Math.max(1,Math.ceil(choices.length/OPTION_PAGE_SIZE));
 const optionCount=product.groups.reduce((total,group)=>total+group.addons.length,0);
 const result:AiProduct={...product,optionsTruncated:optionCount>selected.length,groups:groups.map(group=>({...group,totalOptions:group.addons.length,addons:group.addons.filter(addon=>selectedIds.has(`${group.id}:${addon.id}`))}))};
 return {produtos:[result],paginacao:{pagina:page,porPagina:OPTION_PAGE_SIZE,totalOpcoes:choices.length,totalPaginas:totalPages,proximaPagina:page<totalPages?page+1:null},consulta:{grupoId:query.grupoId||null,busca:query.busca||null}};
}
