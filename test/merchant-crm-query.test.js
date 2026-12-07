const test = require('node:test');
const assert = require('node:assert/strict');
const { CRM_PHONE_PATTERN, CRM_PAGE_SIZE, crmCutoff, escapeCrmSearch, crmListPipeline, crmDetailPipeline } = require('../dist/orders/merchant-crm-query');
const now = new Date('2026-12-07T12:00:00Z');
const tenant = 'tenant-a';
test('CRM scopes every aggregate to completed orders from the authenticated tenant before grouping', () => {
  for (const pipeline of [crmListPipeline(tenant, now, {page:1}), crmDetailPipeline(tenant, now, '94988887777', 1)]) {
    assert.deepEqual(pipeline[0], {$match:{restaurantId:tenant,status:'COMPLETED'}});
    assert.equal(pipeline.some(stage => stage.$out || stage.$merge), false);
    assert.deepEqual(pipeline[2].$match.purchasedAt, {$type:'date',$lte:now});
  }
});
test('CRM phone format excludes placeholders and incomplete numbers; country prefix is stripped before validation', () => {
  for (const value of ['SALAO','00000000000','88887777','+5594988887777','949188887','949888877777']) assert.equal(CRM_PHONE_PATTERN.test(value), false);
  for (const value of ['94988887777','9432227777','55988887777']) assert.equal(CRM_PHONE_PATTERN.test(value), true);
  const base=crmListPipeline(tenant,now,{page:1});
  assert.deepEqual(base[4].$set.phoneKey.$cond[0].$and[0].$in[1], [12,13]);
  assert.deepEqual(base[5].$match.phoneKey, CRM_PHONE_PATTERN);
  assert.equal(base[1].$project.items, undefined);
});
test('CRM escapes search regex, filters list without modifying global metrics and caps each page',()=>{
  const result=crmListPipeline(tenant,now,{page:2,search:'Ana.*',segment:'returning',sort:'spent'}).at(-1).$facet;
  assert.equal(escapeCrmSearch('Ana.*'),'Ana\\.\\*');
  assert.deepEqual(result.rows[0],{$match:{$and:[{segment:'returning'},{$or:[{name:{$regex:'Ana\\.\\*',$options:'i'}}]}]}});
  assert.deepEqual(result.rows.slice(-3),[{$sort:{totalCents:-1,phone:1}},{$skip:CRM_PAGE_SIZE},{$limit:CRM_PAGE_SIZE}]);
  assert.equal(result.summary[0].$group._id,null);
});
test('CRM detail matches normalized phone within tenant; returns bounded history and favorites without address or token',()=>{
  const result=crmDetailPipeline(tenant,now,'94988887777',3);
  assert.deepEqual(result.at(-2),{$match:{phoneKey:'94988887777'}});
  const facet=result.at(-1).$facet;
  assert.deepEqual(facet.history.slice(1,3),[{$skip:40},{$limit:20}]);
  assert.deepEqual(facet.favorites.at(-2),{$limit:5});
  assert.equal(facet.history.at(-1).$project.address, undefined);
  assert.equal(facet.history.at(-1).$project.publicToken, undefined);
});
test('CRM inactivity means more than 30 days; segments are exclusive',()=>{
  assert.equal(crmCutoff(now).toISOString(),'2026-11-07T12:00:00.000Z');
  const profile=crmListPipeline(tenant,now,{page:1})[8].$set;
  assert.deepEqual(profile.segment.$cond,[{$lt:['$lastPurchase',crmCutoff(now)]},'inactive',{$cond:[{$gte:['$orders',2]},'returning','new']}]);
});
