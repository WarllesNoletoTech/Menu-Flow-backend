const {test}=require('node:test');
const assert=require('node:assert/strict');
const {safeEvidencePath,IfoodLogisticsEvidence}=require('../dist/restaurants/ifood-logistics-evidence');
const {runLogisticsEvidenceLab}=require('../dist/restaurants/ifood-logistics-evidence-lab');
const {IfoodLogisticsClient}=require('../dist/restaurants/ifood-logistics-client');

test('evidence keeps only allowed endpoint templates and a truncated UUID',()=>{
  assert.deepEqual(safeEvidencePath('/logistics/v1.0/orders/11111111-1111-4111-8111-111111111111/assignDriver'),
    {endpoint:'/logistics/v1.0/orders/:orderId/assignDriver',orderRef:'11111111'});
  assert.equal(safeEvidencePath('/events/v1.0/events:polling?excludeHeartbeat=true').endpoint,'/events/v1.0/events:polling');
  for(const path of ['/logistics/v1.0/orders/customer-phone/verifyDeliveryCode','/authentication/v1.0/oauth/token?secret=secret','https://example.com/token','/logistics/v1.0/orders/11111111-1111-4111-8111-111111111111/0000']){
    assert.deepEqual(safeEvidencePath(path),{endpoint:'Endpoint não identificado'});
  }
});
test('lab runs actual client control paths without global network, database or environment mutation',async t=>{
  const env={...process.env};
  const fetch=t.mock.method(global,'fetch',async()=>{throw new Error('Lab touched real transport');});
  const result=await runLogisticsEvidenceLab();
  assert.equal(result.origin,'SIMULACAO_ISOLADA');
  assert.deepEqual(result.scenarios.map(s=>[s.scenario,s.passed]),[['401',true],['409',true],['422',true],['429',true]]);
  assert.equal(fetch.mock.callCount(),0);
  assert.deepEqual({...process.env},env);
  assert.doesNotMatch(JSON.stringify(result),/lab-1|lab-2|accessToken|clientSecret|workerPhone|"code":|00000000000/);
  const r401=result.scenarios[0].records;
  assert.equal(r401.find(r=>r.httpStatus===401).requestId,r401.find(r=>r.endpoint.includes('/logistics/')&&r.httpStatus===200).requestId);
  assert.ok(result.scenarios[3].records.some(r=>r.origin==='CONTROLE_LOCAL'&&r.httpStatus===undefined&&r.decision==='RATE_LIMIT_WAIT'));
});
test('evidence failure cannot alter an API response or webhook',async t=>{
  const env={IFOOD_LOGISTICS_CLIENT_ID:'id',IFOOD_LOGISTICS_CLIENT_SECRET:'secret'};
  const restore=Object.keys(env).map(k=>[k,process.env[k]]);
  Object.assign(process.env,env);
  t.after(()=>{for(const [k,v] of restore)if(v===undefined)delete process.env[k];else process.env[k]=v;});
  t.mock.method(global,'fetch',async url=>url.endsWith('/oauth/token')?Response.json({accessToken:'token',expiresIn:3600}):new Response(null,{status:202}));
  const evidence={record(){throw new Error('database offline');}};
  const c=new IfoodLogisticsClient(evidence);
  c.recordWebhook('/integrations/ifood/webhook',Date.now());
  assert.equal((await c.action('11111111-1111-4111-8111-111111111111','dispatch')).status,202);
  const disconnected=new IfoodLogisticsEvidence({readyState:0});
  disconnected.record({at:new Date().toISOString(),requestId:'test',origin:'CONTROLE_LOCAL',method:'LOCAL',endpoint:'safe',durationMs:0,decision:'DUPLICATE_BLOCKED'});
});
