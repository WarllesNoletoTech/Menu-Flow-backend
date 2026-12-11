// Called inside the existing Nest/Mongo integration fixture, with the Graph API intercepted.
const assert = require('node:assert/strict');
const {performance}=require('node:perf_hooks');
const {setTimeout:delay}=require('node:timers/promises');
function stats(v){
  const sorted=[...v].sort((a,b)=>a-b);
  if(!sorted.length)return null;
  const q=p=>Math.round(sorted[Math.ceil(p*v.length)-1]);
  return {n:v.length,mean:Math.round(v.reduce((a,b)=>a+b,0)/v.length),p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)};
}
exports.measure=async({service,orders,messages,draft,makeConversation,prepare,ingest,checkout})=>{
  const at=()=>performance.now();
  const originalCreate=checkout.create, originalQuote=checkout.quote, originalGraph=service.graph;
  let persistence=[],accepted=[],quotes=[],creates=[];
  const starts=new Map();
  checkout.quote=async function(...args){const t=at();try{return await originalQuote.apply(this,args);}finally{quotes.push(at()-t);}};
  checkout.create=async function(...args){const t=at();try{return await originalCreate.apply(this,args);}finally{creates.push(at()-t);}};
  service.graph=async function(path,token,payload){
    const data=await originalGraph.call(this,path,token,payload);
    if(starts.has(payload?.to)&&data.messages?.[0]?.id){
      assert.match(payload.text.body,/pedido #.*enviado à loja/i);
      accepted.push(at()-starts.get(payload.to));
    }
    return data;
  };
  try{
    await service.onModuleInit();
    for(const n of [5,10,25]){
      const clients=[];
      for(let i=0;i<n;i++){
        const c=await makeConversation(String(5588000000000+n*100+i),draft);
        await prepare(c,draft,'bench-summary-'+n+'-'+i,'sent',new Date(Date.now()-10000));
        clients.push(c);
      }
      starts.clear();persistence=[];accepted=[];quotes=[];creates=[];
      const start=at();
      {
        await Promise.all(clients.map(async(c,i)=>{
          const t=at();starts.set(c.customerPhone,t);
          await ingest(c,'bench-confirm-'+n+'-'+i,'sim, pode enviar!');
          persistence.push(at()-t);
        }));
        const deadline=at()+60000;
        while(accepted.length<n&&at()<deadline)await delay(20);
        assert.equal(accepted.length,n);
        while(service.activeTenants.size||service.busy)await delay(10);
        const total=await orders.find({phone:{$in:clients.map(c=>c.customerPhone)}}).select('phone totalCents').lean();
        assert.equal(total.length,n);assert.equal(new Set(total.map(o=>o.phone)).size,n);
        assert.ok(total.every(o=>o.totalCents===2000));
        const duration=at()-start;
        await Promise.all(clients.map((c,i)=>ingest(c,'bench-confirm-'+n+'-'+i,'sim, pode enviar!')));
        assert.equal(await messages.countDocuments({key:{$regex:'^in:.*:bench-confirm-'+n+'-'}}),n);
        console.log('MF_CHECKOUT '+JSON.stringify({clients:n,orders:total.length,amountCents:2000,ackMs:stats(persistence),finalMs:stats(accepted),
          quoteMs:stats(quotes),createMs:stats(creates),ordersPerSecond:Number((1000*n/duration).toFixed(2))}));
      }
    }
  }finally{
    await service.onModuleDestroy();checkout.create=originalCreate;checkout.quote=originalQuote;service.graph=originalGraph;
  }
};
