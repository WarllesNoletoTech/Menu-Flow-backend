const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHmac,timingSafeEqual}=require('node:crypto');
const p=require('../dist/restaurants/ifood-logistics-trial-policy');
const now=new Date('2026-12-14T12:00:00Z');
const ev=(code,at=now)=>({id:code,code,at});
const merchant='aa5ee6d5-a254-40dc-8aba-e02ec87d1ae1';
const order='9c964c28-c833-44bb-9457-9b9accca3a6c';
test('only an official test own delivery with exact merchant/order and current session is eligible',()=>{
  const o={id:order,merchant:{id:merchant},isTest:true,orderType:'DELIVERY',delivery:{deliveredBy:'MERCHANT'},createdAt:now};
  assert.equal(p.validTrialDetails(o,order,merchant,now),true);
  for(const patch of [{isTest:false},{delivery:{deliveredBy:'IFOOD'}},{orderType:'TAKEOUT'},{id:'another'},
    {merchant:{id:'another'}},{status:'CONCLUDED'},{createdAt:new Date(0)}])
    assert.equal(p.validTrialDetails({...o,...patch},order,merchant,now),false);
});
test('sequence requires readiness, official handshake and no outstanding action',()=>{
  const events=[ev('PLACED')];
  assert.equal(p.nextTrialAction(0,events),'assignDriver');
  assert.equal(p.nextTrialAction(1,events),'goingToOrigin');
  assert.equal(p.nextTrialAction(2,events),'arrivedAtOrigin');
  assert.equal(p.nextTrialAction(3,events),undefined);
  events.push(ev('READY_TO_PICKUP'));
  assert.equal(p.nextTrialAction(3,events),'dispatch');
  assert.equal(p.nextTrialAction(4,events),'arrivedAtDestination');
  assert.equal(p.nextTrialAction(5,events),undefined);
  events.push(ev('DELIVERY_DROP_CODE_REQUESTED'));
  assert.equal(p.nextTrialAction(5,events),'verifyDeliveryCode');
  assert.equal(p.nextTrialAction(5,events,{action:'verifyDeliveryCode',at:now,nonce:'x'}),undefined);
  assert.equal(p.nextTrialAction(0,events,undefined,'CANCELLED'),undefined);
  assert.equal(p.nextTrialAction(0,[...events,ev('ASSIGN_DRIVER')]),undefined);
});
test('an HTTP receipt and old/out of order events do not advance pending operation',()=>{
  const pending={nonce:'x',action:'dispatch',at:now,http:202};
  assert.equal(p.confirmed(pending,[ev('DISPATCHED',new Date(0)),ev('ARRIVED_AT_DESTINATION')]),undefined);
  assert.equal(p.confirmed(pending,[ev('DISPATCHED')]).code,'DISPATCHED');
});
test('only a positive exact Rappidex receipt allows isolation',()=>{
  assert.equal(p.validIsolation({found:false,linked:false,isolated:true,merchantId:merchant,orderId:order},order,merchant),true);
  assert.equal(p.validIsolation({found:false,linked:false},order,merchant),false);
  assert.equal(p.validIsolation({found:true,status:'PENDENTE',merchantId:merchant,orderId:order},order,merchant),false);
});
test('code is verified only with documented positive exact API response',()=>{
  assert.equal(p.verifiedCode({status:'VERIFIED',orderId:order},order),true);
  assert.equal(p.verifiedCode({status:'VERIFIED',orderId:'other'},order),false);
  assert.equal(p.verifiedCode({},order),false);
});
test('signature uses raw bytes and isolated secret',()=>{
  const raw=Buffer.from('{"fullCode":"PLACED"}'),mac=(s,b)=>createHmac('sha256',s).update(b).digest();
  const sig=mac('secret',raw).toString('hex');
  assert.equal(p.signatureOk(raw,sig,'secret',mac,timingSafeEqual),true);
  assert.equal(p.signatureOk(raw,sig,'other',mac,timingSafeEqual),false);
  assert.equal(p.signatureOk(Buffer.from(' {}'),sig,'secret',mac,timingSafeEqual),false);
});

test('Logistics configuration only needs the three application variables',t=>{
  const keys=['IFOOD_LOGISTICS_ENABLED','IFOOD_LOGISTICS_CLIENT_ID','IFOOD_LOGISTICS_CLIENT_SECRET',
    'IFOOD_LOGISTICS_TEST_MERCHANT_ID','IFOOD_LOGISTICS_TEST_DRIVER_ID','IFOOD_LOGISTICS_TEST_SINCE'];
  const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
  t.after(()=>{for(const k of keys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}});
  for(const k of keys)delete process.env[k];
  assert.equal(p.logisticsConfigured(),false);
  process.env.IFOOD_LOGISTICS_ENABLED='true';process.env.IFOOD_LOGISTICS_CLIENT_ID='test-client';
  process.env.IFOOD_LOGISTICS_CLIENT_SECRET='test-secret';
  assert.equal(p.logisticsConfigured(),true);
  process.env.IFOOD_LOGISTICS_ENABLED='false';
  assert.equal(p.logisticsConfigured(),false);
});
test('session windows keep previous and future orders out of a closed session',()=>{
  const start=new Date(now.getTime()),end=new Date(now.getTime()+10000);
  assert.equal(p.inTrialWindow(new Date(start.getTime()-1),{since:start,active:true}),false);
  assert.equal(p.inTrialWindow(start,{since:start,active:true}),true);
  assert.equal(p.inTrialWindow(end,{since:start,active:false,endedAt:end}),true);
  assert.equal(p.inTrialWindow(new Date(end.getTime()+1),{since:start,active:false,endedAt:end}),false);
  assert.equal(p.inTrialWindow(start,{since:start,active:false}),false);
});
test('only unresolved initiated or pending trials block ending the session',()=>{
  assert.equal(p.trialHasUnfinishedWork({step:0}),false);
  assert.equal(p.trialHasUnfinishedWork({step:1}),true);
  assert.equal(p.trialHasUnfinishedWork({step:0,pending:{nonce:'a',action:'assignDriver',at:now}}),true);
  assert.equal(p.trialHasUnfinishedWork({step:3,terminal:'CANCELLED'}),false);
});
