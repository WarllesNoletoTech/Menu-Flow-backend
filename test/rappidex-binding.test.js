const {test}=require('node:test');
const assert=require('node:assert/strict');
const {localOrderReceipt,localIfoodReceipt,decodeBindings,automaticRouting,readBindings}=require('../dist/integrations/rappidex-binding');
const r='a'.repeat(24),o='b'.repeat(24),m='aa5ee6d5-a254-40dc-8aba-e02ec87d1ae1';
test('local delivery needs the exact affirmative remote reservation',()=>{
  const x={accepted:false,created:false,reason:'NOT_LINKED',localOwner:true,restaurantId:r,orderId:o};
  assert.equal(localOrderReceipt(x,r,o),true);
  for(const patch of [{localOwner:false},{restaurantId:'foreign'},{orderId:'foreign'},{reason:'COMPANY_INACTIVE'},{created:true},{accepted:true}])
    assert.equal(localOrderReceipt({...x,...patch},r,o),false);
});
test('iFood generic absence, other tenant and known delivery never permit local takeover',()=>{
  const x={found:false,linked:false,localOwner:true,restaurantId:r,merchantId:m,orderId:o};
  assert.equal(localIfoodReceipt(x,r,m,o),true);
  for(const patch of [{localOwner:undefined},{restaurantId:'foreign'},{merchantId:'foreign'},{orderId:'foreign'},{found:true},{linked:true}])
    assert.equal(localIfoodReceipt({...x,...patch},r,m,o),false);
});
test('bindings show unknown instead of disabled on missing, duplicate or invalid response',()=>{
  const q=[{restaurantId:r,merchantId:m}], row={...q[0],menuFlow:'ENABLED',ifood:'DISABLED'};
  assert.equal(decodeBindings({version:1,stores:[row]},q,'date')[0].menuFlow,'ENABLED');
  for(const body of [{},{version:2,stores:[row]},{version:1,stores:[]},{version:1,stores:[row,row]},{version:1,stores:[{...row,merchantId:'other'}]}])
    assert.equal(decodeBindings(body,q,'date')[0].menuFlow,'UNKNOWN');
});
test('partial integration configuration is not proof of no link',t=>{
  const keys=['RAPPIDEX_API_URL','RAPPIDEX_INTEGRATION_SECRET'],old=keys.map(k=>process.env[k]);
  t.after(()=>keys.forEach((k,i)=>{if(old[i]===undefined)delete process.env[k];else process.env[k]=old[i]}));
  keys.forEach(k=>delete process.env[k]);assert.equal(automaticRouting(),false);
  process.env.RAPPIDEX_API_URL='https://example.invalid';assert.equal(automaticRouting(),true);
});

test('live query preserves independent states and never reports malformed merchant as absent',async t=>{
  const previous=global.fetch,keys=['RAPPIDEX_API_URL','RAPPIDEX_INTEGRATION_SECRET'],env=keys.map(k=>process.env[k]);
  t.after(()=>{global.fetch=previous;keys.forEach((k,i)=>{if(env[i]===undefined)delete process.env[k];else process.env[k]=env[i];})});
  process.env.RAPPIDEX_API_URL='https://example.invalid';process.env.RAPPIDEX_INTEGRATION_SECRET='secret';
  global.fetch=async (url,init)=>{
    assert.equal(url,'https://example.invalid/api/integrations/menuflow/companies/status');
    assert.equal(init.headers.Authorization,'Bearer secret');
    const {stores}=JSON.parse(init.body);
    assert.equal(stores[0].merchantId,undefined);
    return new Response(JSON.stringify({version:1,stores:stores.map(x=>({...x,menuFlow:'ENABLED',ifood:'NOT_LINKED'}))}),{status:200});
  };
  const [result]=await readBindings([{restaurantId:r,merchantId:'invalid'}]);
  assert.equal(result.menuFlow,'ENABLED');assert.equal(result.ifood,'UNKNOWN');assert.equal(result.merchantId,'invalid');
  global.fetch=async()=>new Response(null,{status:404});
  const [unknown]=await readBindings([{restaurantId:r,merchantId:m}]);
  assert.equal(unknown.menuFlow,'UNKNOWN');assert.equal(unknown.ifood,'UNKNOWN');
});
