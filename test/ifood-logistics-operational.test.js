const {test}=require('node:test');
const assert=require('node:assert/strict');
const p=require('../dist/restaurants/ifood-logistics-operational-policy');
const placedAt=new Date('2026-12-14T12:00:00Z'),merchantId='aa5ee6d5-a254-40dc-8aba-e02ec87d1ae1',orderId='9c964c28-c833-44bb-9457-9b9accca3a6c';
const binding={ifoodWidgetMerchantId:merchantId,ifoodLogisticsMerchantId:merchantId,ifoodLogisticsSince:new Date(placedAt.getTime()-1000),ifoodLogisticsMode:'TEST'};
const order={merchantId,orderId,placedAt,test:true,orderType:'DELIVERY',deliveredBy:'MERCHANT'};
test('normal test routing is per store and order, independent of driver or session',()=>{
  assert.equal(p.channelFor(binding,order),'TEST');
  for(const patch of [{test:false},{deliveredBy:'IFOOD'},{orderType:'TAKEOUT'},{merchantId:'another'},{placedAt:new Date(0)}])
    assert.equal(p.channelFor(binding,{...order,...patch}),undefined);
  assert.equal(p.channelFor({...binding,ifoodLogisticsMode:'OFF'},order),undefined);
  assert.equal(p.channelFor({...binding,ifoodLogisticsMerchantId:'other'},order),undefined);
});
test('production is explicit; official tests and test merchants never enter live channel',()=>{
  const live={...binding,ifoodLogisticsMode:'LIVE'};
  assert.equal(p.channelFor(live,{...order,test:false}),'LIVE');
  assert.equal(p.channelFor(live,order),undefined);
  assert.equal(p.channelFor(live,{...order,test:false},true),undefined);
});
test('six official operations are available only in sequence and without an outstanding request',()=>{
  for(let step=0;step<6;step++){
    const state={mode:'TEST',step,codeRequested:true};
    assert.equal(p.nextOperation(state,p.commandByStep[step]),p.operationByStep[step]);
    assert.equal(p.nextOperation(state,p.commandByStep[(step+1)%6]),undefined);
    assert.equal(p.nextOperation({...state,pending:{nonce:'n',action:p.operationByStep[step],at:placedAt}},p.commandByStep[step]),undefined);
    assert.equal(p.nextOperation({...state,retryAt:new Date(placedAt.getTime()+1000)},p.commandByStep[step],placedAt),undefined);
  }
  assert.equal(p.nextOperation({mode:'TEST',step:5},'DONE'),undefined);
});
test('only confirmed steps map to normal delivery stages',()=>{
  assert.deepEqual([0,1,2,3,4,5,6].map(p.stageAfter),['ASSIGNED','ASSIGNED','ASSIGNED','ASSIGNED','OUT','ARRIVED','VERIFYING']);
});
test('no completion without arrival and code proof when requested or required',()=>{
  assert.equal(p.canFinishOfficially({mode:'TEST',step:4},false),false);
  assert.equal(p.canFinishOfficially({mode:'TEST',step:5},false),true);
  assert.equal(p.canFinishOfficially({mode:'TEST',step:5,codeRequested:true},false),false);
  assert.equal(p.canFinishOfficially({mode:'TEST',step:5},true),false);
  assert.equal(p.canFinishOfficially({mode:'TEST',step:6,codeRequested:true,verified:true},true),true);
});
test('fresh Logistics details must match exact source identity, official test and delivery responsibility',()=>{
  const detail={id:orderId,merchant:{id:merchantId},isTest:true,createdAt:placedAt.toISOString(),orderType:'DELIVERY',delivery:{deliveredBy:'MERCHANT'}};
  const expected={...order,mode:'TEST'};
  assert.equal(p.exactDetails(detail,expected),true);
  for(const patch of [{id:'other'},{merchant:{id:'other'}},{isTest:false},{delivery:{deliveredBy:'IFOOD'}},{status:'CONCLUDED'},{createdAt:new Date(0)}])
    assert.equal(p.exactDetails({...detail,...patch},expected),false);
});
test('official contradictory terminal events require reconciliation',()=>{
  const e=code=>({code,id:code,at:placedAt});
  assert.equal(p.officialTerminal([e('CONCLUDED')]),'CONCLUDED');
  assert.equal(p.officialTerminal([e('CANCELLED')]),'CANCELLED');
  assert.equal(p.officialTerminal([e('CONCLUDED'),e('CANCELLED')]),'CONFLICT');
  assert.equal(p.officialTerminal([e('DISPATCHED')]),undefined);
});
