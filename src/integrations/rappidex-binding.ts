// Rappidex is the authority. A failed request is UNKNOWN, never disabled.
export type BindingState='ENABLED'|'NOT_LINKED'|'DISABLED'|'UNKNOWN';
export type BindingQuery={restaurantId:string;merchantId?:string};
export type BindingStatus=BindingQuery & {menuFlow:BindingState;ifood:BindingState;checkedAt?:string};
const states=new Set(['ENABLED','NOT_LINKED','DISABLED','UNKNOWN']);
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function automaticRouting(){
  return !!(process.env.RAPPIDEX_API_URL?.trim()||process.env.RAPPIDEX_INTEGRATION_SECRET?.trim());
}
export function localOrderReceipt(result:any,restaurantId:string,orderId:string){
  return result?.accepted===false&&result.created===false&&result.localOwner===true&&
    result.restaurantId===restaurantId&&result.orderId===orderId&&
    ['NOT_LINKED','INTEGRATION_DISABLED'].includes(result.reason);
}
export function localIfoodReceipt(result:any,restaurantId:string,merchantId:string,orderId:string){
  return result?.found===false&&result.linked===false&&result.localOwner===true&&
    result.restaurantId===restaurantId&&result.merchantId===merchantId&&result.orderId===orderId;
}
export function decodeBindings(body:any,queries:BindingQuery[],checkedAt:string):BindingStatus[]{
  return queries.map(query=>{
    const rows=body?.version===1&&Array.isArray(body.stores)?body.stores.filter((r:any)=>
      r?.restaurantId===query.restaurantId&&r.merchantId===query.merchantId):[];
    const row=rows.length===1?rows[0]:undefined;
    return row&&states.has(row.menuFlow)&&states.has(row.ifood)
      ? {...query,menuFlow:row.menuFlow as BindingState,ifood:row.ifood as BindingState,checkedAt}
      : {...query,menuFlow:'UNKNOWN',ifood:'UNKNOWN'};
  });
}
export async function readBindings(queries:BindingQuery[]):Promise<BindingStatus[]>{
  const base=process.env.RAPPIDEX_API_URL?.trim().replace(/\/+$/,'').replace(/\/api$/,'');
  const secret=process.env.RAPPIDEX_INTEGRATION_SECRET?.trim();
  const unknown=(q:BindingQuery):BindingStatus=>({...q,menuFlow:'UNKNOWN',ifood:'UNKNOWN'});
  if(!base||!secret)return queries.map(unknown);
  const result:BindingStatus[]=[];
  for(let i=0;i<queries.length;i+=50){
    const requested=queries.slice(i,i+50);
    const batch=requested.map(q=>({restaurantId:q.restaurantId,...(q.merchantId&&uuid.test(q.merchantId)?{merchantId:q.merchantId}:{})}));
    try {
      const response=await fetch(base+'/api/integrations/menuflow/companies/status',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(7000),
        headers:{Authorization:'Bearer '+secret,'Content-Type':'application/json'},
        body:JSON.stringify({stores:batch}),
      });
      if(!response.ok)throw new Error();
      const decoded=decodeBindings(await response.json(),batch,new Date().toISOString());
      // A malformed saved merchant ID is not evidence of an absent link.
      result.push(...decoded.map((row,index)=>requested[index].merchantId&&!batch[index].merchantId
        ? {...row,merchantId:requested[index].merchantId,ifood:'UNKNOWN' as const}:row));
    }catch{result.push(...requested.map(unknown));}
  }
  return result;
}
