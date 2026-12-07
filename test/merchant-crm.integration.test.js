// Optional integration against an isolated test DB; never point at production.
const test=require('node:test');const assert=require('node:assert/strict');
const { randomUUID }=require('node:crypto');
const { crmListPipeline, crmDetailPipeline }=require('../dist/orders/merchant-crm-query');
const uri=process.env.CRM_TEST_MONGODB_URI;
test('CRM real MongoDB: normalization, segmentation, monetary metrics, favorites, tenant isolation and canceled orders', {skip: !uri}, async()=>{
  const mongoose=require('mongoose');
  const connection=await mongoose.createConnection(uri,{dbName:`crm_test_${randomUUID().replaceAll('-','')}`,serverSelectionTimeoutMS:5000}).asPromise();
  try {
    const orders=connection.collection('orders'); const a=new mongoose.Types.ObjectId(),b=new mongoose.Types.ObjectId();
    const now=new Date('2026-12-07T12:00:00Z');
    const order=(restaurantId,phone,day,cents,more={})=>({restaurantId,phone,customerName:'Ana',status:'COMPLETED',completedAt:new Date(day),totalCents:cents,fulfillment:'DELIVERY',items:[{productName:'Pizza',quantity:2}],...more});
    await orders.insertMany([
      order(a,'+55 (94) 98888-7777','2026-12-06',2000),order(a,'94988887777','2026-11-20',4000),
      order(a,'9432227777','2026-10-01',1000),order(a,'94922223333','2026-12-05',3000),
      order(a,'SALAO','2026-12-06',100000),order(a,'94988887777','2026-12-06',100000,{status:'CANCELLED'}),
      order(b,'94988887777','2026-12-06',900000),order(b,'94944445555','2026-12-06',900000),
    ]);
    const [list]=await orders.aggregate(crmListPipeline(a,now,{page:1})).toArray();
    assert.deepEqual(list.summary,[{customers:3,returning:1,inactive:1,new:1,orders:4,totalCents:10000,averageCents:2500}]);
    assert.equal(list.count[0].value,3);
    const [filtered]=await orders.aggregate(crmListPipeline(a,now,{page:1,search:'+55 (94) 98888-7777',segment:'returning'})).toArray();
    assert.equal(filtered.rows.length,1);assert.equal(filtered.rows[0].phone,'94988887777');assert.equal(filtered.summary[0].customers,3);
    const [detail]=await orders.aggregate(crmDetailPipeline(a,now,'94988887777',1)).toArray();
    assert.equal(detail.profile[0].totalCents,6000);assert.equal(detail.history.length,2);assert.deepEqual(detail.favorites,[{name:'Pizza',quantity:4}]);
    const [missing]=await orders.aggregate(crmDetailPipeline(a,now,'94944445555',1)).toArray();assert.deepEqual(missing.profile,[]);
  } finally { await connection.dropDatabase();await connection.close(); }
});
