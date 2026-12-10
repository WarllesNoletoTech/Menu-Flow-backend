// Independent review regressions: no network calls, no paid provider requests.
const test=require('node:test');
const assert=require('node:assert/strict');
const {ProviderLimiter,controlledResponsesRequest,providerConcurrencySnapshot}=require('../dist/whatsapp/whatsapp-provider-control');
const {whatsappMetrics}=require('../dist/whatsapp/whatsapp-observability');

test('a busy tenant filling the wait queue cannot deny a free slot to a quiet tenant',async()=>{
 const limiter=new ProviderLimiter(2,1,1),signal=new AbortController().signal;
 const first=await limiter.acquire('busy',signal);
 const queued=limiter.acquire('busy',signal);
 try{
  const quiet=await limiter.acquire('quiet',signal);
  assert.equal(limiter.snapshot().active,2);
  assert.equal(limiter.snapshot().pending,1);
  quiet();
 }finally{first();const release=await queued;release();}
 assert.equal(limiter.snapshot().active,0);assert.equal(limiter.snapshot().pending,0);
});

test('deadline releases admission when a read-only ownership check hangs, without starting HTTP later',async()=>{
 let unblock;let calls=0;
 const waiting=new Promise(resolve=>{unblock=resolve;});
 const baseline=providerConcurrencySnapshot().active;
 const before=whatsappMetrics.snapshot().counters.provider_timeout;
 const keepAlive=setTimeout(()=>{},2000);
 try{
  await assert.rejects(controlledResponsesRequest('review-model','test-only',{},async()=>{calls++;return Response.json({});},15,{tenantKey:'guarded',beforeStart:()=>waiting}),{name:'TimeoutError'});
  assert.equal(providerConcurrencySnapshot().active,baseline);
  assert.equal(whatsappMetrics.snapshot().counters.provider_timeout,before+1);
  unblock();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,0);
 }finally{clearTimeout(keepAlive);unblock();}
});

test('deadline while queued counts a timeout and leaves no waiter or capacity leak',async()=>{
 const maximum=providerConcurrencySnapshot().maximum,unblock=[];
 const fetcher=async()=>new Promise(resolve=>unblock.push(()=>resolve(Response.json({status:'completed'}))));
 const holders=Array.from({length:maximum},(_,i)=>controlledResponsesRequest('queue-model','test-only',{},fetcher,1500,{tenantKey:'holder-'+i}));
 const keepAlive=setTimeout(()=>{},2000);
 try{
  await new Promise(resolve=>setImmediate(resolve));assert.equal(providerConcurrencySnapshot().active,maximum);
  const before=whatsappMetrics.snapshot().counters.provider_timeout;
  await assert.rejects(controlledResponsesRequest('queue-model','test-only',{},async()=>assert.fail('queued timeout must never start HTTP'),15,{tenantKey:'quiet'}),{name:'TimeoutError'});
  assert.equal(whatsappMetrics.snapshot().counters.provider_timeout,before+1);
  assert.equal(providerConcurrencySnapshot().pending,0);
 }finally{unblock.forEach(release=>release());await Promise.allSettled(holders);clearTimeout(keepAlive);}
 assert.equal(providerConcurrencySnapshot().active,0);
});
