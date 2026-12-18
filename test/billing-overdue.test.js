const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Types}=require('mongoose');
const {BillingService}=require('../dist/billing/billing.service');
test('overdue notice scopes both sources to the authenticated shop and excludes settled or zero amounts',async()=>{
  const service=Object.create(BillingService.prototype);
  const restaurantId=new Types.ObjectId().toString();
  const source=(monthly,rows)=>({find(filter){
    assert.equal(String(filter.restaurantId),restaurantId);
    assert.equal(filter.paidAt,null);
    assert.equal(filter.amountCents.$gt,0);
    assert.ok((monthly?filter.dueDate:filter.due).$lt instanceof Date);
    if(monthly)assert.deepEqual(filter.status.$in,['OPEN','OVERDUE']);
    else assert.equal(filter.end.$lte,filter.due.$lt);
    return {select:()=>({lean:async()=>rows})};
  }});
  service.invoices=source(true,[{_id:'a',period:'2025-01',dueDate:new Date(200),amountCents:500}]);
  service.weeklyFees=source(false,[{_id:'b',week:'2025-01-07',due:new Date(100),amountCents:100}]);
  service.settings={findOne:()=>({select:()=>({lean:async()=>({pixKey:'example@example.com'})})})};
  const result=await service.overdueCharges(restaurantId);
  assert.deepEqual(result.charges.map(c=>[c.kind,c.amountCents]),[['weekly',100],['monthly',500]]);
  assert.equal(result.restaurantId,restaurantId);
  service.invoices=source(true,[]); service.weeklyFees=source(false,[]); service.settings=null;
  assert.deepEqual(await service.overdueCharges(restaurantId),{restaurantId,charges:[],payment:null});
  await assert.rejects(service.overdueCharges('invalid'));
});

test('monthly balances use all unpaid months, not just the most recent invoice',async()=>{
  const service=Object.create(BillingService.prototype);
  const restaurantId=new Types.ObjectId();
  service.invoices={aggregate:async pipeline=>{
    assert.deepEqual(pipeline[0].$match.status.$in,['OPEN','OVERDUE']);
    assert.equal(pipeline[0].$match.paidAt,null);
    assert.equal(pipeline[0].$match.amountCents.$gt,0);
    assert.equal(pipeline[0].$match.period,undefined);
    assert.equal(pipeline[1].$group._id,'$restaurantId');
    return [{_id:restaurantId,pending:1,overdue:1,amountCents:4990,overdueCents:4990}];
  }};
  assert.deepEqual(await service.monthlyBalances(),[{restaurantId:String(restaurantId),pending:1,overdue:1,amountCents:4990,overdueCents:4990}]);
});
