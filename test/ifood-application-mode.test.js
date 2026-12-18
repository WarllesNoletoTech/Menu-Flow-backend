const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ifoodApplicationMode,sharedIfoodApplication,ifoodSigningKey}=require('../dist/restaurants/ifood-application-mode');
const {logisticsConfigured}=require('../dist/restaurants/ifood-logistics-trial-policy');
const {channelFor}=require('../dist/restaurants/ifood-logistics-operational-policy');
const {canManage}=require('../dist/restaurants/ifood-orders');

test('the same complete credential pair supports both modules only in the isolated mode; partial collisions fail closed',t=>{
  const env={IFOOD_PDV_ENABLED:'true',IFOOD_LOGISTICS_ENABLED:'true',IFOOD_CLIENT_ID:'same',IFOOD_CLIENT_SECRET:'same-secret',
    IFOOD_LOGISTICS_CLIENT_ID:'same',IFOOD_LOGISTICS_CLIENT_SECRET:'same-secret',IFOOD_WEBHOOK_SECRET:'signature'};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
  Object.assign(process.env,env);
  const now=new Date(),order={merchantId:'merchant',test:true,orderType:'DELIVERY',deliveredBy:'MERCHANT',placedAt:now};
  const binding={ifoodWidgetMerchantId:'merchant',ifoodLogisticsMerchantId:'merchant',ifoodLogisticsSince:new Date(+now-1000),ifoodLogisticsMode:'TEST',ifoodManagedMerchantId:'merchant'};
  assert.equal(ifoodApplicationMode(),'shared');assert.equal(sharedIfoodApplication(),true);assert.equal(logisticsConfigured(),true);
  assert.equal(ifoodSigningKey('PDV'),'signature');assert.equal(ifoodSigningKey('LOGISTICS'),'signature');
  assert.equal(channelFor(binding,order),'TEST');
  assert.equal(channelFor({...binding,ifoodLogisticsMode:'LIVE'},{...order,test:false}),undefined);
  assert.equal(canManage({test:false},binding),false);
  process.env.IFOOD_LOGISTICS_CLIENT_SECRET='different-secret';
  assert.equal(ifoodApplicationMode(),'conflict');assert.equal(logisticsConfigured(),false);
  process.env.IFOOD_LOGISTICS_CLIENT_ID='different-id';
  assert.equal(ifoodApplicationMode(),'independent');assert.equal(logisticsConfigured(),true);
  assert.equal(ifoodSigningKey('LOGISTICS'),'different-secret');
  assert.equal(channelFor({...binding,ifoodLogisticsMode:'LIVE'},{...order,test:false}),'LIVE');
  assert.equal(canManage({test:false},binding),true);
  process.env.IFOOD_LOGISTICS_CLIENT_SECRET='signature';
  assert.equal(ifoodApplicationMode(),'conflict');assert.equal(logisticsConfigured(),false);
});

test('independent production applications keep their signing keys separate even with both modules enabled',t=>{
  const env={IFOOD_PDV_ENABLED:'true',IFOOD_LOGISTICS_ENABLED:'true',IFOOD_CLIENT_ID:'pdv-app',IFOOD_CLIENT_SECRET:'pdv-secret',
    IFOOD_LOGISTICS_CLIENT_ID:'logistics-app',IFOOD_LOGISTICS_CLIENT_SECRET:'logistics-secret',IFOOD_WEBHOOK_SECRET:'pdv-webhook-secret'};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  t.after(()=>{for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}});
  Object.assign(process.env,env);
  assert.equal(ifoodApplicationMode(),'independent');
  assert.equal(sharedIfoodApplication(),false);
  assert.equal(ifoodSigningKey('PDV'),'pdv-webhook-secret');
  assert.equal(ifoodSigningKey('LOGISTICS'),'logistics-secret');
  assert.equal(logisticsConfigured(),true);
  delete process.env.IFOOD_WEBHOOK_SECRET;
  assert.equal(ifoodSigningKey('PDV'),'pdv-secret');
  assert.equal(ifoodSigningKey('LOGISTICS'),'logistics-secret');
});
