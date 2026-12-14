const {test}=require('node:test');
const assert=require('node:assert/strict');
const {allowedActions}=require('../dist/restaurants/ifood-actions');
const {isHomologationOrder}=require('../dist/restaurants/ifood-logistics-policy');
const ready={status:'Pronto para retirada',orderType:'DELIVERY',deliveredBy:'MERCHANT'};
test('a known logistics link blocks dispatch even without a PDV acceptance receipt',()=>{
  assert.deepEqual(allowedActions({...ready,rappidexStatus:'PENDENTE'}),['requestCancellation']);
  assert.deepEqual(allowedActions({...ready,rappidexDeliveryId:'delivery'}),['requestCancellation']);
  assert.deepEqual(allowedActions({...ready,rappidexStatus:'DESVINCULADO',rappidexDeliveryId:'delivery'}),['dispatch','requestCancellation']);
  assert.deepEqual(allowedActions({...ready,deliveredBy:'IFOOD',rappidexStatus:'DESVINCULADO'}),['requestCancellation']);
});
test('pending logistics and tests require a positive isolation receipt when transport is configured',t=>{
  const previous={...process.env};
  process.env.RAPPIDEX_API_URL='https://logistics.invalid';
  process.env.RAPPIDEX_INTEGRATION_SECRET='test';
  t.after(()=>{for(const k of ['RAPPIDEX_API_URL','RAPPIDEX_INTEGRATION_SECRET','IFOOD_HOMOLOGATION_MERCHANT_IDS']) {
    if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];
  }});
  assert.deepEqual(allowedActions({...ready,rappidexSyncAfter:new Date()}),['requestCancellation']);
  assert.deepEqual(allowedActions({...ready,test:true}),['requestCancellation']);
  assert.deepEqual(allowedActions({...ready,test:true,rappidexStatus:'DESVINCULADO'}),['dispatch','requestCancellation']);
  assert.deepEqual(allowedActions(ready),['dispatch','requestCancellation']);
  const merchantId='bb38eb6e-0a63-4b44-98b5-5ae5c92eece7';
  process.env.IFOOD_HOMOLOGATION_MERCHANT_IDS=merchantId;
  assert.equal(isHomologationOrder({merchantId,test:false}),true);
  assert.deepEqual(allowedActions({...ready,merchantId}),['requestCancellation']);
});

test('routing never assigns iFood carriers or pickup to local couriers',()=>{
  const {logisticsOwner}=require('../dist/restaurants/ifood-logistics-policy');
  assert.equal(logisticsOwner({...ready,deliveredBy:'IFOOD'},'OWN'),'IFOOD');
  assert.equal(logisticsOwner({...ready,orderType:'TAKEOUT'},'OWN'),'NONE');
  assert.equal(logisticsOwner({...ready,rappidexDeliveryId:'remote'},'OWN'),'RAPPIDEX');
  assert.equal(logisticsOwner({...ready,rappidexStatus:'DESVINCULADO',rappidexDeliveryId:'remote'},'OWN'),'OWN');
  assert.equal(logisticsOwner({...ready,rappidexNoLink:true},'MANUAL'),'MANUAL');
  assert.equal(logisticsOwner(ready,'OWN'),'UNRESOLVED');
});

test('PDV dispatch is blocked for an order reserved to a Logistics session',()=>{
  assert.deepEqual(allowedActions({...ready,logisticsTrial:true,rappidexStatus:'DESVINCULADO'}),['requestCancellation']);
  assert.deepEqual(allowedActions({...ready,logisticsTrial:false,rappidexStatus:'DESVINCULADO'}),['dispatch','requestCancellation']);
});
