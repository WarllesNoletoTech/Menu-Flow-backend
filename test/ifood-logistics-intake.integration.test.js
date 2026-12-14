const {describe,test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID,createHmac}=require('node:crypto');
const {Test}=require('@nestjs/testing');
const {ValidationPipe}=require('@nestjs/common');
const {ConfigModule}=require('@nestjs/config');
const {getConnectionToken,MongooseModule}=require('@nestjs/mongoose');
const {JwtService}=require('@nestjs/jwt');
const {CourierModule}=require('../dist/couriers/courier.module');
const {CourierService}=require('../dist/couriers/courier.service');
const {IfoodLogisticsOperational}=require('../dist/restaurants/ifood-logistics-operational');
const {IfoodLogisticsClient}=require('../dist/restaurants/ifood-logistics-client');
const {IfoodRappidexSync}=require('../dist/restaurants/ifood-rappidex');
const {statuses}=require('../dist/restaurants/ifood-actions');

const uri=process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;
describe('Logistics independent of PDV · real HTTP and MongoDB, simulated provider transport',{skip:!uri},()=>{
  let app,db,url,admin,owner,courier,other,store,foreign,operational,worker,sync,client,previous;
  const env={IFOOD_LOGISTICS_ENABLED:'true',IFOOD_LOGISTICS_CLIENT_ID:'synthetic-logistics-id',
    IFOOD_LOGISTICS_CLIENT_SECRET:'synthetic-logistics-secret',IFOOD_PDV_ENABLED:'false',
    RAPPIDEX_API_URL:'https://logistics-reservation.invalid',RAPPIDEX_INTEGRATION_SECRET:'synthetic-rappidex-secret'};
  const merchantId=randomUUID(),orderId=randomUUID();
  const profile={pay:'FIXED',limit:3,bps:0,daily:0,fixed:500,districts:[],whatsapp:'5594999999999',vehicle:'moto'};
  const request=async(path,token,body,method='GET',expected=200)=>{
    const response=await fetch(url+path,{method,headers:{...(token&&{Authorization:'Bearer '+token}),'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
    const text=await response.text(); const data=text?JSON.parse(text):undefined;
    assert.equal(response.status,expected,path+' '+text.slice(0,500));return data;
  };
  const event=(fullCode,id=orderId,merchant=merchantId)=>({id:randomUUID(),orderId:id,merchantId:merchant,fullCode,createdAt:new Date().toISOString()});
  const send=async(e,expected=200,valid=true)=>{
    const body=JSON.stringify(e);
    const signature=createHmac('sha256',valid?env.IFOOD_LOGISTICS_CLIENT_SECRET:'wrong').update(body).digest('hex');
    const res=await fetch(url+'/integrations/ifood/logistics/webhook',{method:'POST',headers:{'Content-Type':'application/json','x-ifood-signature':signature},body});
    assert.equal(res.status,expected,await res.text());
  };
  const configure=(id,body,expected=200,token=admin)=>request('/admin/ifood-logistics/operational/'+id,token,body,'PATCH',expected);
  before(async()=>{
    previous=Object.fromEntries(Object.keys({...env,JWT_SECRET:''}).map(k=>[k,process.env[k]]));
    // Keep real API timers stopped during the deterministic integration test.
    Object.assign(process.env,{...env,IFOOD_LOGISTICS_ENABLED:'false',JWT_SECRET:randomUUID()});
    const mod=await Test.createTestingModule({imports:[ConfigModule.forRoot({isGlobal:true,ignoreEnvFile:true}),
      MongooseModule.forRoot(uri,{dbName:'ifood_logistics_'+randomUUID().replaceAll('-','')}),CourierModule]}).compile();
    app=mod.createNestApplication({rawBody:true});
    app.useGlobalPipes(new ValidationPipe({transform:true,whitelist:true,forbidNonWhitelisted:true}));
    await app.listen(0,'127.0.0.1');url=await app.getUrl();db=app.get(getConnectionToken());
    await Promise.all(Object.values(db.models).map(m=>m.init()));
    operational=app.get(IfoodLogisticsOperational);client=app.get(IfoodLogisticsClient);
    worker=app.get(CourierService);worker.onModuleDestroy();sync=app.get(IfoodRappidexSync);sync.onModuleDestroy();
    [store,foreign]=await db.model('Restaurant').create([
      {name:'Logistics A',slug:randomUUID(),ownAllowed:true,logisticsMode:'OWN',autoRelease:false},
      {name:'Logistics B',slug:randomUUID(),ownAllowed:true,logisticsMode:'OWN',autoRelease:false},
    ]);
    const sign=async(role,restaurantId,extra={})=>{
      const user=await db.model('User').create({name:role,email:randomUUID()+'@example.test',passwordHash:'test',role,restaurantId,...extra});
      return {id:user.id,token:app.get(JwtService).sign({sub:user.id,role,restaurantId,...(extra.employeePosition&&{employeePosition:extra.employeePosition})})};
    };
    admin=(await sign('SUPER_ADMIN')).token;
    owner=(await sign('RESTAURANT_ADMIN',store.id)).token;
    other=(await sign('RESTAURANT_ADMIN',foreign.id)).token;
    courier=await sign('EMPLOYEE',store.id,{employeePosition:'COURIER',courierAvailable:true,courier:profile});
    Object.assign(process.env,env);
  });
  after(async()=>{
    try{if(db)await db.dropDatabase();}finally{await app?.close();
      if(previous)for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
  });
  test('authorize merchant with no PDV, persist signed events, isolate test delivery, wait and release',async t=>{
    const config=await request('/admin/ifood-logistics/operational',admin);
    assert.ok(config.stores.some(s=>s.id===store.id&&!s.merchantId));
    await configure(store.id,{mode:'TEST',merchantId},403,owner);
    await configure(store.id,{mode:'TEST',merchantId,storeName:'Loja de teste'});
    await configure(foreign.id,{mode:'TEST',merchantId},409);
    const binding=await db.model('Restaurant').findById(store.id).select('+ifoodPdvSince +ifoodWidgetEnabled +ifoodLogisticsMerchantId +ifoodLogisticsSince').lean();
    assert.equal(binding.ifoodPdvSince,undefined);assert.notEqual(binding.ifoodWidgetEnabled,true);
    assert.equal(binding.ifoodLogisticsMerchantId,merchantId);
    const placedAt=new Date(Math.max(Date.now(),binding.ifoodLogisticsSince.getTime()));
    const details=(id,test=true)=>({id,merchant:{id:merchantId},displayId:'LOG-1',createdAt:placedAt.toISOString(),test,
      orderType:'DELIVERY',delivery:{deliveredBy:'MERCHANT',deliveryAddress:{formattedAddress:'Rua de teste 1',neighborhood:'Centro'}},
      items:[{name:'Produto',quantity:1}],total:{orderAmount:30,deliveryFee:5},customer:{phone:{number:'5594999999999'}}});
    const realId=randomUUID();
    t.mock.method(client,'details',async id=>details(id,id!==realId));
    const actions=[];
    t.mock.method(client,'action',async(id,action,payload)=>{actions.push({id,action,payload});return {status:202};});
    const original=global.fetch,remote=[];
    t.mock.method(global,'fetch',async(input,init)=>{
      if(String(input).startsWith(env.RAPPIDEX_API_URL)){
        const body=JSON.parse(init.body);remote.push(body);
        assert.equal(body.action,'ISOLATE_TEST');assert.equal(body.merchantId,merchantId);
        return Response.json({found:false,linked:false,isolated:true,orderId:body.orderId,merchantId:body.merchantId});
      }
      return original(input,init);
    });
    const accepted=event('CONFIRMED');
    await send(accepted,401,false);
    await send(accepted);await send(accepted);
    await send(event('CONFIRMED',realId));await send(event('CONFIRMED',randomUUID(),randomUUID()));
    await operational.drainIntake();
    const orders=db.model('IfoodOrder');
    const row=await orders.findOne({orderId}).lean();
    assert.ok(row);assert.equal(row.status,statuses.CONFIRMED);assert.equal(row.logisticsChannel,'TEST');
    assert.equal(await orders.countDocuments({orderId}),1);assert.equal(await orders.countDocuments({orderId:realId}),0);
    assert.equal(await db.collection('ifood_logistics_operational_events').countDocuments({merchantId,id:accepted.id}),1);
    await worker.tick();
    const jobs=db.collection('courier_jobs');
    assert.equal(await jobs.countDocuments({_id:row._id}),0,'no local delivery without remote isolation');
    await sync.tick();assert.equal(remote.length,1);
    await worker.tick();
    let job=await jobs.findOne({_id:row._id});
    assert.equal(job.stage,'WAITING');assert.equal(job.test,true);
    const visible=await request('/couriers',owner);
    assert.ok(visible.jobs.some(j=>j.id===String(row._id)&&j.stage==='WAITING'));
    assert.ok(!(await request('/couriers',other)).jobs.some(j=>j.id===String(row._id)));
    const command=(token,action,version,expected=201)=>request('/couriers/jobs/'+row._id,token,{action,version},'POST',expected);
    await command(owner,'RELEASE',job.version);
    job=await jobs.findOne({_id:row._id});assert.equal(job.stage,'FREE');
    await command(courier.token,'ACCEPT',job.version);
    job=await jobs.findOne({_id:row._id});assert.equal(job.stage,'ASSIGNED');assert.equal(job.price,0);
    assert.equal(actions.length,1);assert.equal(actions[0].action,'assignDriver');
    assert.equal(job.logistics.step,0,'HTTP 202 is not official confirmation');
    const confirm=async(code,step)=>{
      await send(event(code));await operational.drainIntake();await worker.tick();
      job=await jobs.findOne({_id:row._id});assert.equal(job.logistics.step,step);
    };
    await confirm('ASSIGN_DRIVER',1);
    await command(courier.token,'GOING_ORIGIN',job.version);await confirm('GOING_TO_ORIGIN',2);
    await command(courier.token,'AT_ORIGIN',job.version);await confirm('ARRIVED_AT_ORIGIN',3);
    await command(courier.token,'PICKED',job.version,409);
    assert.equal(actions.some(a=>a.action==='dispatch'),false);
    await send(event('READY_TO_PICKUP'));await operational.drainIntake();await worker.tick();
    job=await jobs.findOne({_id:row._id});
    await command(courier.token,'PICKED',job.version);await confirm('DISPATCHED',4);
    await command(courier.token,'ARRIVED',job.version);await confirm('ARRIVED_AT_DESTINATION',5);
    await confirm('CONCLUDED',5);
    assert.equal(job.stage,'DONE');
    assert.equal(await db.collection('courier_earnings').countDocuments({job:row._id}),0);
    assert.deepEqual(actions.map(a=>a.action),['assignDriver','goingToOrigin','arrivedAtOrigin','dispatch','arrivedAtDestination']);
  });
});
