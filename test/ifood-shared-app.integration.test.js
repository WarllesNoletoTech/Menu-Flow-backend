const {describe,test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID,createHmac}=require('node:crypto');
const {Test}=require('@nestjs/testing');
const {ConfigModule}=require('@nestjs/config');
const {MongooseModule,getConnectionToken}=require('@nestjs/mongoose');
const {RestaurantsModule}=require('../dist/restaurants/restaurants.module');
const {IfoodOrders}=require('../dist/restaurants/ifood-orders');
const {IfoodWebhook}=require('../dist/restaurants/ifood-webhook');
const {IfoodLogisticsClient}=require('../dist/restaurants/ifood-logistics-client');
const {IfoodLogisticsOperational}=require('../dist/restaurants/ifood-logistics-operational');
const uri=process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;
describe('Shared iFood application · signed HTTP, isolated MongoDB and simulated provider', {skip:!uri},()=>{
  let app,db,url,webhook,operational,pdv,client,store,logisticsOnly,old;
  const merchant=randomUUID(),otherMerchant=randomUUID(),secret=randomUUID(),signing=randomUUID(),orderId=randomUUID();
  const now=new Date(),since=new Date(+now-60000);
  const env={IFOOD_PDV_ENABLED:'true',IFOOD_LOGISTICS_ENABLED:'true',IFOOD_CLIENT_ID:'shared-client',
    IFOOD_LOGISTICS_CLIENT_ID:'shared-client',IFOOD_CLIENT_SECRET:secret,IFOOD_LOGISTICS_CLIENT_SECRET:secret,
    IFOOD_WEBHOOK_SECRET:signing,IFOOD_EVENT_MODE:'webhook',JWT_SECRET:randomUUID()};
  const event=(fullCode='CONFIRMED',m=merchant,order=orderId)=>({id:randomUUID(),fullCode,merchantId:m,orderId:order,createdAt:new Date().toISOString()});
  const send=async(body,key=signing,route='/integrations/ifood/webhook')=>{
    const raw=JSON.stringify(body);
    return fetch(url+route,{method:'POST',headers:{'content-type':'application/json','x-ifood-signature':createHmac('sha256',key).update(raw).digest('hex')},body:raw});
  };
  before(async()=>{
    old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
    Object.assign(process.env,{...env,IFOOD_PDV_ENABLED:'false',IFOOD_LOGISTICS_ENABLED:'false'});
    const module=await Test.createTestingModule({imports:[ConfigModule.forRoot({isGlobal:true,ignoreEnvFile:true}),
      MongooseModule.forRoot(uri,{dbName:'ifood_shared_'+randomUUID().replaceAll('-','')}),RestaurantsModule]}).compile();
    app=module.createNestApplication({rawBody:true});
    await app.listen(0,'127.0.0.1');url=await app.getUrl();db=app.get(getConnectionToken());
    await Promise.all(Object.values(db.models).map(m=>m.init()));
    webhook=app.get(IfoodWebhook);operational=app.get(IfoodLogisticsOperational);pdv=app.get(IfoodOrders);client=app.get(IfoodLogisticsClient);
    const binding=m=>({ifoodWidgetMerchantId:m,ifoodLogisticsMerchantId:m,ifoodLogisticsMode:'TEST',ifoodLogisticsSince:since});
    [store,logisticsOnly]=await db.model('Restaurant').create([
      {name:'Shared PDV',slug:randomUUID(),...binding(merchant),ifoodPdvSince:since},
      {name:'Logistics only',slug:randomUUID(),...binding(otherMerchant)}
    ]);
    Object.assign(process.env,env);
    assert.equal(await operational.indexes.wait(),true);
  });
  after(async()=>{
    try{if(db)await db.dropDatabase();}finally{await app?.close();if(old)for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
  });
  test('one signed webhook dispatches both queues, handles duplicates and shares OAuth',async t=>{
    const placed=event('PLACED'),assigned=event('ASSIGN_DRIVER');
    const foreign=event('CONFIRMED',randomUUID());
    assert.equal((await send(placed,secret)).status,401);
    assert.equal((await send([placed,assigned,foreign])).status,200);
    assert.equal((await send(placed,signing,'/integrations/ifood/logistics/webhook')).status,200);
    const ping=await send([{code:'KEEPALIVE',merchantIds:[merchant,otherMerchant]}]);
    assert.equal(ping.status,200);assert.deepEqual(await ping.json(),{merchantIds:[merchant]});
    const inbox=db.model('IfoodWebhookEvent'),journal=db.collection('ifood_logistics_operational_events');
    assert.equal(await inbox.countDocuments({merchantId:merchant}),1);
    assert.equal(await journal.countDocuments({merchantId:merchant}),2);
    assert.equal(await journal.countDocuments({merchantId:foreign.merchantId}),0);
    assert.equal(await inbox.countDocuments({merchantId:foreign.merchantId}),0);
    const original=global.fetch,calls=[];
    t.mock.method(global,'fetch',async(input,init)=>{
      const address=String(input);
      if(address.startsWith(url))return original(input,init);
      calls.push({address,init});
      if(address.endsWith('/oauth/token')){
        assert.equal(init.body.get('clientId'),'shared-client');
        return Response.json({accessToken:'one-token',expiresIn:3600});
      }
      assert.equal(init.headers.Authorization,'Bearer one-token');
      assert.ok(address.endsWith('/'+orderId));
      return Response.json({id:orderId,merchant:{id:merchant},displayId:'1234',createdAt:now.toISOString(),test:true,
        orderType:'DELIVERY',delivery:{deliveredBy:'MERCHANT',deliveryAddress:{formattedAddress:'Rua de teste'}},
        items:[{name:'Pizza',quantity:1}],total:{orderAmount:35}});
    });
    await Promise.all([webhook.drain(),operational.drainIntake()]);
    const orders=db.model('IfoodOrder'),order=await orders.findOne({merchantId:merchant,orderId}).lean();
    assert.equal(await orders.countDocuments({merchantId:merchant,orderId}),1);
    assert.ok(order.pdvImportedAt);assert.ok(order.logisticsImportedAt);assert.equal(order.logisticsChannel,'TEST');
    assert.equal(calls.filter(c=>c.address.endsWith('/oauth/token')).length,1);
    assert.ok(calls.some(c=>c.address.includes('/order/v1.0/orders/')));
    assert.ok(calls.some(c=>c.address.includes('/logistics/v1.0/orders/')));
    await assert.rejects(operational.configure(store.id,'LIVE',true),error=>error.getStatus()===409);
  });
  test('shared polling claims each merchant once, does not acknowledge failed dispatch, and excludes heartbeat for Logistics-only',async t=>{
    process.env.IFOOD_EVENT_MODE='polling';t.after(()=>{process.env.IFOOD_EVENT_MODE='webhook';});
    const ok=event('CONFIRMED'),failed=event('READY_TO_PICKUP'),logOnly=event('CONFIRMED',otherMerchant,randomUUID());
    const polls=[],acks=[];
    t.mock.method(client,'poll',async(ids,excludeHeartbeat)=>{
      polls.push({ids:[...ids],excludeHeartbeat});
      return ids.includes(merchant)?[ok,failed]:[logOnly];
    });
    t.mock.method(client,'acknowledge',async ids=>{acks.push(...ids);});
    const original=operational.accept.bind(operational);
    t.mock.method(operational,'accept',async(body,source)=>{
      if(body.id===failed.id)throw new Error('synthetic storage failure');
      return original(body,source);
    });
    await Promise.all([pdv.poll(),operational.poll(),webhook.pollShared(),webhook.pollShared()]);
    await webhook.pollShared();
    assert.deepEqual(polls,[{ids:[merchant],excludeHeartbeat:false},{ids:[otherMerchant],excludeHeartbeat:true}]);
    assert.deepEqual(acks.sort(),[ok.id,logOnly.id].sort());
    assert.equal(await db.model('IfoodWebhookEvent').countDocuments({eventId:failed.id}),1);
    assert.equal(await db.collection('ifood_logistics_operational_events').countDocuments({id:failed.id}),0);
  });
  test('separate production credentials restore isolated webhook routing',async t=>{
    process.env.IFOOD_LOGISTICS_CLIENT_ID='independent-logistics';
    process.env.IFOOD_LOGISTICS_CLIENT_SECRET='independent-secret';
    t.after(()=>{process.env.IFOOD_LOGISTICS_CLIENT_ID=env.IFOOD_LOGISTICS_CLIENT_ID;process.env.IFOOD_LOGISTICS_CLIENT_SECRET=env.IFOOD_LOGISTICS_CLIENT_SECRET;});
    const orderEvent=event('CONFIRMED',merchant,randomUUID());
    assert.equal((await send(orderEvent)).status,202);
    const journal=db.collection('ifood_logistics_operational_events');
    assert.equal(await journal.countDocuments({id:orderEvent.id}),0);
    assert.equal((await send(orderEvent,signing,'/integrations/ifood/logistics/webhook')).status,401);
    assert.equal((await send(orderEvent,'independent-secret','/integrations/ifood/logistics/webhook')).status,200);
    assert.equal(await journal.countDocuments({id:orderEvent.id}),1);
  });
  for (const failure of ['poll', 'acknowledge']) {
    test(`a shared PDV ${failure} failure leaves the Logistics-only batch eligible`, async t => {
      process.env.IFOOD_EVENT_MODE = 'polling';
      t.after(() => { process.env.IFOOD_EVENT_MODE = 'webhook'; });
      await db.model('Restaurant').updateMany({ _id: { $in: [store._id, logisticsOnly._id] } },
        { $unset: { ifoodPollAfter: 1 } });
      const pdvEvent = event('CONFIRMED', merchant, randomUUID());
      const logisticsEvent = event('CONFIRMED', otherMerchant, randomUUID());
      const polls = [], acknowledged = [];
      t.mock.method(client, 'poll', async (ids, excludeHeartbeat) => {
        polls.push({ ids, excludeHeartbeat });
        if (ids.includes(merchant)) {
          if (failure === 'poll') throw new Error('Unavailable');
          return [pdvEvent];
        }
        return [logisticsEvent];
      });
      t.mock.method(client, 'acknowledge', async ids => {
        if (ids.includes(pdvEvent.id)) throw new Error('Unavailable');
        acknowledged.push(...ids);
      });

      await webhook.pollShared();

      assert.deepEqual(polls, [
        { ids: [merchant], excludeHeartbeat: false },
        { ids: [otherMerchant], excludeHeartbeat: true },
      ]);
      assert.deepEqual(acknowledged, [logisticsEvent.id]);
      assert.equal(await db.model('IfoodWebhookEvent').countDocuments({ eventId: pdvEvent.id }), failure === 'poll' ? 0 : 1);
      assert.equal(await db.collection('ifood_logistics_operational_events').countDocuments({ id: logisticsEvent.id }), 1);
    });
  }
});
