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
  let app,db,url,admin,owner,courier,replacement,other,store,foreign,operational,worker,sync,client,previous;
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
    replacement=await sign('EMPLOYEE',store.id,{name:'Camila',employeePosition:'COURIER',courierAvailable:true,courier:profile});
    Object.assign(process.env,env);
  });
  after(async()=>{
    try{if(db)await db.dropDatabase();}finally{await app?.close();
      if(previous)for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
  });
  test('authorize merchant with no PDV, persist signed events, isolate test delivery, wait and release',async t=>{
    const evidence=await request('/admin/ifood-logistics/evidence',admin);
    assert.equal(evidence.clientId,env.IFOOD_LOGISTICS_CLIENT_ID);
    assert.ok(Date.parse(evidence.consultedAt));
    assert.ok(!JSON.stringify(evidence).includes(env.IFOOD_LOGISTICS_CLIENT_SECRET));
    await request('/admin/ifood-logistics/evidence',owner,undefined,'GET',403);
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
    let unavailable=false;
    t.mock.method(client,'details',async id=>{
      if(unavailable)throw new Error('details unavailable');
      return details(id,id!==realId);
    });
    const actions=[];
    t.mock.method(client,'action',async(id,action,payload)=>{actions.push({id,action,payload});
      if(action==='verifyDeliveryCode'&&payload?.code==='654321')return {status:200,body:{orderId:id,status:'VERIFIED'}};
      if(action==='verifyDeliveryCode'&&payload?.code==='222222')throw new (require('../dist/restaurants/ifood-logistics-client').LogisticsHttpError)(409,0,true);
      if(action==='verifyDeliveryCode'&&payload?.code==='111111')return {status:200,body:{valid:false}};
      return {status:202};});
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
    const page = await request('/restaurants/me/ifood-orders?group=in_progress',owner);
    assert.equal(page.enabled,true,'Logistics-only imports are visible in the PDV');
    assert.equal(page.items.length,1);
    assert.deepEqual(page.items[0].actions,[]);
    assert.equal(page.items[0].manageable,false);
    assert.equal((await request('/restaurants/integrations/ifood-orders?group=in_progress',admin)).items.length,1);
    assert.deepEqual((await request('/restaurants/me/ifood-orders?group=in_progress',other)).items,[]);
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
    await command(owner,'RELEASE',job.version,409);
    await command(courier.token,'ACCEPT',job.version,409);
    assert.equal(actions.length,0,'never publish a courier job during preparation');
    await send(event('READY_TO_PICKUP'));await operational.drainIntake();await worker.tick();
    job=await jobs.findOne({_id:row._id});
    await command(owner,'RELEASE',job.version);
    job=await jobs.findOne({_id:row._id});assert.equal(job.stage,'FREE');
    unavailable=true;
    await command(courier.token,'ACCEPT',job.version,409);
    job=await jobs.findOne({_id:row._id});
    assert.equal(String(job.driver),courier.id);
    assert.equal(job.logistics.step,0);
    assert.equal(actions.length,0);
    assert.ok(job.logistics.retryAt);
    const changeDriver=async(driver)=>{
      const before=job;
      const count=actions.length;
      await request('/couriers/jobs/'+row._id,owner,{action:'REASSIGN',version:job.version,driver:driver.id,
        message:'Substituição na frota',handoverConfirmed:true},'POST',201);
      job=await jobs.findOne({_id:row._id});
      assert.equal(String(job.driver),driver.id);
      assert.deepEqual(job.logistics,before.logistics,'retry, code request and step must survive handover');
      assert.equal(job.stage,before.stage);
      assert.equal(actions.length,count,'handover must not call the provider');
    };
    await changeDriver(replacement);
    await command(courier.token,'LOGISTICS_ASSIGN',job.version,403);
    assert.equal(job.ifoodDriverName,undefined);
    await changeDriver(courier);
    unavailable=false;
    await jobs.updateOne({_id:row._id},{$set:{'logistics.retryAt':new Date(0)}});
    await command(courier.token,'LOGISTICS_ASSIGN',job.version);
    job=await jobs.findOne({_id:row._id});assert.equal(job.stage,'ASSIGNED');assert.equal(job.price,0);
    assert.equal(actions.length,1);assert.equal(actions[0].action,'assignDriver');
    assert.equal(job.logistics.step,0,'HTTP 202 is not official confirmation');
    const confirm=async(code,step)=>{
      await send(event(code));await operational.drainIntake();await worker.tick();
      job=await jobs.findOne({_id:row._id});assert.equal(job.logistics.step,step);
    };
    await command(courier.token,'PICKED',job.version,409);
    const jobPath='/couriers/jobs/'+row._id;
    const transfer=(expected)=>request(jobPath,owner,{action:'REASSIGN',version:job.version,
      driver:replacement.id,handoverConfirmed:true,message:'Troca por avaria'},'POST',expected);
    await transfer(409);
    await request(jobPath,courier.token,{action:'ISSUE',version:job.version,message:'Moto com defeito'},'POST',201);
    job=await jobs.findOne({_id:row._id});
    assert.equal(job.logistics.pending.action,'assignDriver');
    assert.equal(actions.length,1);
    await confirm('ASSIGN_DRIVER',1);
    const rowOnBoard=async()=> (await request('/couriers/order-board',owner)).find(r=>r.id===String(row._id));
    assert.equal((await rowOnBoard()).issue,'Moto com defeito');
    assert.equal((await request('/restaurants/me/ifood-orders?group=in_progress',owner)).items[0].courierJobId,String(row._id));
    assert.deepEqual((await request(jobPath+'/replacements',owner)).options.map(d=>d.id),[replacement.id]);
    await request(jobPath,owner,{action:'ASSIGN',version:job.version,driver:replacement.id},'POST',409);
    await transfer(201);
    job=await jobs.findOne({_id:row._id});
    assert.equal(job.logistics.step,1);
    assert.equal(String(job.driver),replacement.id);
    assert.equal(job.price,0);
    assert.equal(actions.length,1,'provider assignment must never be duplicated');
    assert.equal((await rowOnBoard()).ifoodDriver,'EMPLOYEE');
    assert.equal((await rowOnBoard()).driverName,'Camila');
    assert.equal((await rowOnBoard()).issue,'Moto com defeito');
    assert.ok(!(await request('/couriers',courier.token)).jobs.some(r=>r.id===String(row._id)));
    assert.equal((await request('/couriers',owner)).jobs.find(r=>r.id===String(row._id)).issue,'Moto com defeito');
    await command(courier.token,'GOING_ORIGIN',job.version,403);
    await command(owner,'RESOLVE_ISSUE',job.version);
    job=await jobs.findOne({_id:row._id});
    assert.equal((await rowOnBoard()).issue,undefined);
    assert.equal(actions.length,1);
    await command(replacement.token,'GOING_ORIGIN',job.version);await confirm('GOING_TO_ORIGIN',2);
    await command(replacement.token,'AT_ORIGIN',job.version);await confirm('ARRIVED_AT_ORIGIN',3);
    assert.equal(actions.some(a=>a.action==='dispatch'),false);
    await command(replacement.token,'PICKED',job.version);await confirm('DISPATCHED',4);
    await command(replacement.token,'ARRIVED',job.version);await confirm('ARRIVED_AT_DESTINATION',5);
    await confirm('DELIVERY_DROP_CODE_REQUESTED',5);
    await command(replacement.token,'DONE',job.version,400);
    await request('/couriers/jobs/'+row._id,replacement.token,{action:'DONE',version:job.version,code:'222222'},'POST',422);
    job=await jobs.findOne({_id:row._id});
    assert.equal(job.logistics.pending,undefined,'a confirmed wrong code on 409 must release the attempt');
    assert.ok(+job.logistics.retryAt>Date.now()+20000);
    await changeDriver(courier);
    assert.equal((await rowOnBoard()).reassignedLocally,false,'original iFood driver is back');
    await request(jobPath,courier.token,{action:'DONE',version:job.version,code:'654321'},'POST',409);
    await request(jobPath,replacement.token,{action:'DONE',version:job.version,code:'654321'},'POST',403);
    await changeDriver(replacement);
    assert.equal((await rowOnBoard()).reassignedLocally,true);
    assert.equal((await rowOnBoard()).ifoodDriver,'EMPLOYEE');
    assert.equal(await db.collection('courier_earnings').countDocuments({job:row._id}),0);
    await jobs.updateOne({_id:row._id},{$set:{'logistics.retryAt':new Date(0)}});
    const rejected=await request('/couriers/jobs/'+row._id,replacement.token,{action:'DONE',version:job.version,code:'111111'},'POST',422);
    assert.match(rejected.message,/Código de entrega incorreto/);
    job=await jobs.findOne({_id:row._id});
    assert.equal(job.stage,'ARRIVED');assert.equal(job.logistics.step,5);
    assert.equal(job.logistics.pending,undefined);assert.ok(job.logistics.retryAt);
    assert.equal(JSON.stringify(job).includes('111111'),false);
    assert.match(job.error,/Código de entrega incorreto/);
    assert.equal(await db.collection('courier_earnings').countDocuments({job:row._id}),0);
    await jobs.updateOne({_id:row._id},{$set:{'logistics.retryAt':new Date(0)}});
    await request('/couriers/jobs/'+row._id,replacement.token,{action:'DONE',version:job.version,code:'654321'},'POST',201);
    job=await jobs.findOne({_id:row._id});
    assert.equal(job.stage,'VERIFYING');
    await request(jobPath,owner,{action:'REASSIGN',version:job.version,driver:courier.id,
      message:'Tarde demais',handoverConfirmed:true},'POST',409);
    assert.equal(JSON.stringify(job).includes('654321'),false);
    const finish=worker.finish.bind(worker);
    const failure=t.mock.method(worker,'finish',async(...args)=>{
      await finish(...args);
      throw new Error('transaction interrupted before commit');
    });
    await confirm('CONCLUDED',6);
    assert.equal(job.stage,'VERIFYING','a failed commit must not close the job');
    assert.ok((await orders.findOne({orderId})).courierDue);
    failure.mock.restore();
    await orders.updateOne({orderId},{$set:{courierDue:new Date(0)}});
    await worker.tick();
    job=await jobs.findOne({_id:row._id});
    assert.equal(job.stage,'DONE');
    assert.equal(await db.collection('courier_earnings').countDocuments({job:row._id}),0);
    assert.deepEqual(actions.map(a=>a.action),['assignDriver','goingToOrigin','arrivedAtOrigin','dispatch','arrivedAtDestination','verifyDeliveryCode','verifyDeliveryCode','verifyDeliveryCode']);
  });
  test('only persisted members of the polled batch qualify for acknowledgment',async t=>{
    const valid=event('ASSIGN_DRIVER',randomUUID());
    const batch=[valid,valid,event('CONFIRMED',randomUUID(),randomUUID()),
      {...event('PLACED'),createdAt:'2000-01-01T00:00:00Z'},event('UNKNOWN'),{...event('CONFIRMED'),orderId:'bad'}];
    const ack=[];
    const poll=t.mock.method(client,'poll',async ids=>{assert.deepEqual(ids,[merchantId]);return batch;});
    t.mock.method(client,'acknowledge',async ids=>{
      const journal=db.collection('ifood_logistics_operational_events');
      for(const id of ids){
        const row=await journal.findOne({merchantId,id});
        assert.equal(row?.source,'POLLING');
        assert.equal(String(row?.restaurantId),store.id);
        ack.push(id);
      }
    });
    await Promise.all([operational.poll(),operational.poll()]);
    await operational.poll();
    assert.equal(poll.mock.callCount(),1);
    assert.deepEqual(ack,[valid.id]);
    await assert.rejects(operational.accept({...valid,orderId:randomUUID()}),/divergente/);
  });

  test('independent polling shares Retry-After between instances',async t=>{
    const {LogisticsHttpError}=require('../dist/restaurants/ifood-logistics-client');
    const shops=db.model('Restaurant');
    await shops.updateOne({_id:store._id},{$unset:{ifoodLogisticsPollAfter:1}});
    const earliest=Date.now()+115000;
    const poll=t.mock.method(client,'poll',async()=>{throw new LogisticsHttpError(429,120000)});
    await operational.poll();
    const saved=await shops.findById(store.id).select('+ifoodLogisticsPollAfter').lean();
    assert.ok(+saved.ifoodLogisticsPollAfter>=earliest);
    await operational.poll();
    assert.equal(poll.mock.callCount(),1);
  });

  test('exclusive LIVE intake survives a rate limit, merges PDV and releases once without Rappidex',async t=>{
    const {generateKeyPairSync,sign}=require('node:crypto');
    const {IfoodOrders}=require('../dist/restaurants/ifood-orders');
    const {LogisticsHttpError}=require('../dist/restaurants/ifood-logistics-client');
    const {initialRoute}=require('../dist/restaurants/ifood-logistics-policy');
    const {privateKey,publicKey}=generateKeyPairSync('ed25519');
    const merchant=randomUUID(),id=randomUUID();
    const since=Date.now()-10000,until=Date.now()+120000;
    const key=foreign.id+':'+merchant;
    const signature=sign(null,Buffer.from(['menuflow-exclusive-v1',foreign.id,merchant,since,until].join(':')),privateKey).toString('base64');
    const grants=JSON.stringify({[key]:{since,until,signature}});
    const config={IFOOD_EXCLUSIVITY_PUBLIC_KEY:publicKey.export({type:'spki',format:'pem'}),IFOOD_EXCLUSIVITY_GRANTS:grants,
      IFOOD_PDV_ENABLED:'false',IFOOD_CLIENT_ID:'pdv-only',IFOOD_CLIENT_SECRET:'pdv-secret',IFOOD_EVENT_MODE:'webhook'};
    const restore=Object.keys(config).map(k=>[k,process.env[k]]);
    t.after(()=>{for(const [k,v] of restore)if(v===undefined)delete process.env[k];else process.env[k]=v;});
    Object.assign(process.env,config);
    await db.model('Restaurant').updateOne({_id:foreign._id},{$set:{autoRelease:true}});
    await configure(foreign.id,{mode:'LIVE',merchantId:merchant,productionApproved:true});
    const binding=await db.model('Restaurant').findById(foreign._id).select('+ifoodLogisticsSince').lean();
    const placedAt=new Date();
    const decision={restaurantId:foreign.id,merchantId:merchant,placedAt,orderType:'DELIVERY',deliveredBy:'MERCHANT',test:false};
    assert.equal(initialRoute(decision,'OWN').owner,'OWN');
    assert.equal(initialRoute({...decision,restaurantId:store.id},'OWN').owner,'UNRESOLVED');
    assert.equal(initialRoute({...decision,placedAt:new Date(since-1)},'OWN').owner,'UNRESOLVED');
    assert.equal(initialRoute({...decision,deliveredBy:'IFOOD'},'OWN').owner,'IFOOD');
    assert.equal(initialRoute({...decision,orderType:'TAKEOUT'},'RAPPIDEX').owner,'NONE');
    process.env.IFOOD_EXCLUSIVITY_GRANTS=JSON.stringify({[key]:{since,until:until+10000,signature}});
    assert.equal(initialRoute(decision,'OWN').owner,'UNRESOLVED');
    process.env.IFOOD_EXCLUSIVITY_GRANTS=grants;

    const details={id,merchant:{id:merchant},createdAt:placedAt.toISOString(),orderType:'DELIVERY',
      delivery:{deliveredBy:'MERCHANT',deliveryAddress:{formattedAddress:'Rua 1',neighborhood:'Centro'}}};
    const original=global.fetch,remote=[];
    t.mock.method(global,'fetch',async(input,init)=>{
      if(String(input).startsWith(url))return original(input,init);
      remote.push(String(input));throw new Error('external transport unavailable');
    });
    let first=true;
    t.mock.method(client,'details',async order=>{
      assert.equal(order,id);
      if(first){first=false;throw new LogisticsHttpError(429,8000);}
      return details;
    });
    const confirmed=event('CONFIRMED',id,merchant);
    await send({events:[confirmed,confirmed]});
    await operational.drainIntake();
    const queue=db.collection('ifood_logistics_operational_events');
    const record=await queue.findOne({merchantId:merchant,id:confirmed.id});
    assert.match(record.intakeError,/429/);
    assert.ok(record.intakeDue>new Date());
    const orders=db.model('IfoodOrder'),jobs=db.collection('courier_jobs');
    assert.equal(await orders.countDocuments({orderId:id}),0);
    await queue.updateOne({_id:record._id},{$set:{intakeDue:new Date(0)}});
    const restarted=new IfoodLogisticsOperational(db,db.model('Restaurant'),orders,client,operational.legacy,app.get(IfoodOrders));
    await restarted.requireIndexes();
    await Promise.all([restarted.drainIntake(),operational.drainIntake()]);
    assert.equal((await queue.findOne({_id:record._id})).attempts,2);
    await worker.tick();await sync.tick();
    const row=await orders.findOne({orderId:id}).lean();
    assert.equal(row.owner,'OWN');
    assert.equal(row.totalCents,undefined);
    assert.equal((await jobs.findOne({_id:row._id})).stage,'WAITING');
    const list=async()=>request('/restaurants/me/ifood-orders?group=in_progress',other);
    assert.deepEqual((await list()).items[0].actions,[]);
    assert.deepEqual((await request('/restaurants/me/ifood-orders?group=in_progress',owner)).items,[]);

    process.env.IFOOD_PDV_ENABLED='true';
    const pdv=app.get(IfoodOrders),scope={_id:foreign._id,ifoodWidgetMerchantId:merchant,ifoodPdvSince:binding.ifoodLogisticsSince};
    await db.model('Restaurant').updateOne({_id:foreign._id},{$set:{ifoodPdvSince:scope.ifoodPdvSince,ifoodManagedMerchantId:merchant}});
    t.mock.method(pdv,'call',async()=>Response.json({...details,customer:{name:'Cliente único'},items:[{name:'Pizza',quantity:1}],total:{orderAmount:39}}));
    assert.equal(await pdv.receive(scope,confirmed),true);
    const page=await list();
    assert.equal(page.items.length,1);
    assert.equal(page.items[0].totalCents,3900);
    assert.equal(page.items[0].preparation.customer,'Cliente único');
    assert.equal(page.items[0].manageable,true);
    const adminPage=await request('/restaurants/integrations/ifood-orders?group=in_progress',admin);
    assert.equal(adminPage.items[0].preparation,undefined);
    assert.equal(adminPage.items[0].identity,page.items[0].identity);
    const ready=event('READY_TO_PICKUP',id,merchant);
    await send([ready,ready]);await operational.drainIntake();await worker.tick();
    await send(event('PLACED',id,merchant));await operational.drainIntake();await worker.tick();await sync.tick();
    assert.equal(await orders.countDocuments({orderId:id}),1);
    assert.equal((await jobs.findOne({_id:row._id})).stage,'FREE');
    const result=await list();
    assert.equal(result.items[0].status,statuses.READY_TO_PICKUP);
    assert.equal(result.items[0].totalCents,3900);
    assert.deepEqual(remote,[]);
  });
  test('Rappidex mode reuses a remote delivery after downtime and never takes over on a generic refusal',async t=>{
    const remoteStore=await db.model('Restaurant').create({name:'Rota remota',slug:randomUUID(),logisticsMode:'RAPPIDEX',ownAllowed:true});
    const merchant=randomUUID(),id=randomUUID(),deliveryId=randomUUID();
    await configure(remoteStore.id,{mode:'LIVE',merchantId:merchant,productionApproved:true});
    const placedAt=new Date().toISOString();
    t.mock.method(client,'details',async orderId=>({id:orderId,createdAt:placedAt,merchant:{id:merchant},
      orderType:'DELIVERY',delivery:{deliveredBy:'MERCHANT',deliveryAddress:{formattedAddress:'Rua 1'}}}));
    const original=global.fetch,calls=[];
    let response;
    t.mock.method(global,'fetch',async(input,init)=>{
      if(String(input).startsWith(url))return original(input,init);
      const body=JSON.parse(init.body);
      calls.push({url:String(input),body});
      if(!response)throw new Error('offline');
      return Response.json(response);
    });
    const action=t.mock.method(client,'action',async()=>{throw new Error('no local commands');});
    const orders=db.model('IfoodOrder'),jobs=db.collection('courier_jobs');
    const filter={restaurantId:remoteStore._id,merchantId:merchant,orderId:id};
    const read=()=>orders.findOne(filter).lean();
    const retry=async()=>{
      await orders.updateOne(filter,{$set:{rappidexSyncAfter:new Date(0)}});
      await sync.tick();await worker.tick();
    };
    await send(event('CONFIRMED',id,merchant));await operational.drainIntake();
    await sync.tick();await worker.tick();
    assert.equal((await read()).owner,'UNRESOLVED');
    assert.ok((await read()).rappidexSyncAfter);
    response={found:false,linked:false};
    await retry();
    assert.equal((await read()).owner,'UNRESOLVED');
    response={found:true,merchantId:merchant,orderId:id,deliveryId,status:'AGUARDANDO_LIBERACAO'};
    await retry();
    const linked=await read();
    assert.equal(linked.owner,'RAPPIDEX');
    assert.equal(linked.rappidexDeliveryId,deliveryId);
    await db.model('Restaurant').updateOne({_id:remoteStore._id},{$set:{logisticsMode:'OWN'}});
    assert.deepEqual(calls.map(c=>c.body.action),['STATUS','STATUS','STATUS']);
    await send(event('READY_TO_PICKUP',id,merchant));await operational.drainIntake();
    response.status='PENDENTE';
    await sync.tick();await worker.tick();
    assert.equal(calls.at(-1).body.action,'READY');
    assert.equal(calls.at(-1).body.deliveryId,deliveryId);
    await retry();
    assert.equal(calls.at(-1).body.action,'STATUS');
    assert.equal(calls.filter(c=>c.body.action==='READY').length,1);
    assert.ok(calls.every(c=>c.url.endsWith('/ifood/sync')&&c.body.reserveLocal===false));
    assert.equal(await jobs.countDocuments({_id:linked._id}),0);
    assert.equal(await db.collection('courier_earnings').countDocuments({job:linked._id}),0);
    assert.equal(action.mock.callCount(),0);
  });
  test('only admin selects the delivery app, recovers an unclaimed PDV order, and releases automatically at ready',async t=>{
    const restaurant=await db.model('Restaurant').create({name:'Seleção administrativa',slug:randomUUID(),
      ownAllowed:true,logisticsMode:'MANUAL',autoRelease:false});
    const merchant=randomUUID(),id=randomUUID(),eventId=randomUUID(),knownId=randomUUID();
    await configure(restaurant.id,{mode:'TEST',merchantId:merchant});
    const binding=await db.model('Restaurant').findById(restaurant.id)
      .select('+ifoodLogisticsSince +courierConfigRevision').lean();
    const placedAt=new Date(Math.max(Date.now(),+binding.ifoodLogisticsSince));
    const orders=db.model('IfoodOrder'),jobs=db.collection('courier_jobs');
    const key={restaurantId:restaurant._id,merchantId:merchant,orderId:id};
    const row=await orders.create({...key,eventId,eventAt:placedAt,placedAt,displayId:'ADMIN-1',status:statuses.CONFIRMED,
      orderType:'DELIVERY',deliveredBy:'MERCHANT',test:true,items:[],owner:'UNRESOLVED',requestedMode:'MANUAL',
      rappidexSyncAfter:new Date(Date.now()+60000),logisticsError:'Sem confirmação da Rappidex',pdvImportedAt:placedAt});
    const known=await orders.create({...key,orderId:knownId,eventId:randomUUID(),eventAt:placedAt,placedAt,displayId:'KEEP',
      status:statuses.CONFIRMED,orderType:'DELIVERY',deliveredBy:'MERCHANT',items:[],owner:'RAPPIDEX',requestedMode:'RAPPIDEX',
      rappidexDeliveryId:randomUUID(),rappidexStatus:'ACAMINHO',rappidexSyncAfter:new Date(Date.now()+600000)});
    const details=(orderId)=>({id:orderId,merchant:{id:merchant},createdAt:placedAt.toISOString(),displayId:'ADMIN-1',test:true,
      orderType:'DELIVERY',delivery:{deliveredBy:'MERCHANT',deliveryAddress:{formattedAddress:'Rua de teste 1',neighborhood:'Centro'}},
      items:[{name:'Pizza',quantity:1}],total:{orderAmount:30,deliveryFee:5}});
    t.mock.method(client,'details',async orderId=>details(orderId));
    const original=global.fetch,requests=[];
    t.mock.method(global,'fetch',async(input,init)=>{
      if(String(input).startsWith(url))return original(input,init);
      const body=JSON.parse(init.body);
      if(body.orderId!==id)return Response.json({found:false,linked:true});
      requests.push(body);
      if(body.action==='ISOLATE_TEST')return new Response(null,{status:403});
      assert.equal(body.action,'STATUS');assert.equal(body.reserveLocal,true);
      return Response.json({found:false,linked:false,localOwner:true,restaurantId:restaurant.id,merchantId:merchant,orderId:id});
    });
    const jwt=app.get(JwtService);
    const account=async(role,extra={})=>{
      const person=await db.model('User').create({name:role,email:randomUUID()+'@example.test',role,
        restaurantId:restaurant._id,passwordHash:'test',...extra});
      return jwt.sign({sub:person.id,role,restaurantId:restaurant.id,...(extra.employeePosition&&{employeePosition:extra.employeePosition})});
    };
    const merchantToken=await account('RESTAURANT_ADMIN');
    const driverToken=await account('EMPLOYEE',{employeePosition:'COURIER',courierAvailable:true,courier:profile});
    const path='/couriers/admin/'+restaurant.id+'/mode';
    const change={mode:'OWN',revision:binding.courierConfigRevision??0};
    await request(path,merchantToken,change,'PATCH',403);
    await request(path,admin,change,'PATCH');
    await request(path,admin,change,'PATCH',409);
    assert.equal((await db.model('Restaurant').findById(restaurant.id)).logisticsMode,'OWN');
    assert.equal((await db.model('Restaurant').findById(restaurant.id)).autoRelease,true);
    assert.equal((await orders.findById(row._id)).requestedMode,'OWN');
    assert.equal((await orders.findById(known._id)).requestedMode,'RAPPIDEX');
    assert.equal((await orders.findById(known._id)).owner,'RAPPIDEX');
    await sync.tick();
    assert.deepEqual(requests,[],'a PDV-only row must first recover its Logistics channel');
    await operational.drainIntake();
    assert.equal((await orders.findById(row._id)).logisticsChannel,'TEST');
    await sync.tick();await worker.tick();
    assert.deepEqual(requests.map(r=>r.action),['ISOLATE_TEST','STATUS']);
    const owned=await orders.findById(row._id).lean();
    assert.equal(owned.owner,'OWN');assert.equal(owned.rappidexLocalReserved,true);
    assert.equal(owned.rappidexTestIsolated,true);
    assert.equal(owned.logisticsError,undefined);
    assert.equal((await jobs.findOne({_id:row._id})).stage,'WAITING');
    assert.ok((await request('/couriers',merchantToken)).jobs.some(j=>j.id===String(row._id)&&j.stage==='WAITING'));
    assert.ok(!(await request('/couriers',driverToken)).jobs.some(j=>j.id===String(row._id)));
    await send(event('READY_TO_PICKUP',id,merchant));
    await operational.drainIntake();await worker.tick();
    assert.equal((await jobs.findOne({_id:row._id})).stage,'FREE');
    assert.ok((await request('/couriers',driverToken)).jobs.some(j=>j.id===String(row._id)&&j.stage==='FREE'));
    assert.equal(await jobs.countDocuments({_id:row._id}),1);
    assert.equal(await db.collection('courier_earnings').countDocuments({job:row._id}),0);
    // Manual mode does not transfer a confirmed reservation or an existing job.
    await request(path,admin,{mode:'MANUAL',revision:change.revision+1},'PATCH');
    assert.equal((await orders.findById(row._id)).owner,'OWN');
    assert.equal((await jobs.findOne({_id:row._id})).stage,'FREE');
  });

  test('recovers an already concluded iFood order with pending verifyDeliveryCode without another POST or payout',async t=>{
    const orders=db.model('IfoodOrder'),jobs=db.collection('courier_jobs');
    const binding=await db.model('Restaurant').findById(store.id).select('+ifoodLogisticsSince').lean();
    const at=new Date(Math.max(Date.now(),+binding.ifoodLogisticsSince)),id=randomUUID();
    const row=await orders.create({restaurantId:store._id,merchantId,orderId:id,eventId:randomUUID(),eventAt:at,placedAt:at,
      displayId:'1367-recovery',status:statuses.DISPATCHED,orderType:'DELIVERY',deliveredBy:'MERCHANT',
      items:[],owner:'OWN',requestedMode:'OWN',test:true,logisticsChannel:'TEST',courierStage:'ARRIVED',
      rappidexStatus:'DESVINCULADO',rappidexTestIsolated:true,destination:{requiresExternalCode:true}});
    const sentAt=new Date(),pending={nonce:randomUUID(),action:'verifyDeliveryCode',at:sentAt,sentAt,http:200};
    await jobs.insertOne({_id:row._id,restaurantId:store._id,number:'1367-recovery',source:'IFOOD',stage:'ARRIVED',
      version:1,neighborhood:'TESTE',fee:500,price:0,test:true,ready:at,assigned:at,picked:at,
      driver:new (require('mongoose').Types.ObjectId)(courier.id),
      logistics:{mode:'TEST',step:5,codeRequested:true,pending},
      error:'Conclusão externa sem comprovação das etapas. Confira o iFood.'});
    await db.model('User').updateOne({_id:courier.id},{$addToSet:{courierJobs:row._id}});
    const action=t.mock.method(client,'action',async()=>{throw Error('must not resend verification');});
    const final=event('CONCLUDED',id);
    await send(final);
    // Reproduce the old code's state: the terminal event is durable, but the
    // due marker has been consumed while the job remains at destination.
    await orders.updateOne({_id:row._id},{$set:{status:statuses.CONCLUDED,eventAt:new Date(final.createdAt),eventId:final.id},
      $unset:{courierDue:1}});
    await worker.recoverFinalVerifications();
    await worker.tick();
    const finished=await jobs.findOne({_id:row._id});
    assert.equal(finished.stage,'DONE');assert.ok(finished.closed);
    assert.equal(finished.logistics.pending,undefined);
    assert.equal(finished.logistics.completionEvidence,'OFFICIAL_CONCLUSION');
    assert.notEqual(finished.logistics.verified,true,'do not invent a verified code receipt');
    assert.equal(finished.error,undefined);
    assert.equal((await orders.findById(row._id)).courierStage,'DONE');
    const user=await db.model('User').findById(courier.id).select('+courierJobs').lean();
    assert.ok(!(user.courierJobs??[]).some(j=>String(j)===String(row._id)));
    await send(final);await worker.recoverFinalVerifications();await worker.tick();
    assert.equal((await jobs.findOne({_id:row._id})).version,finished.version);
    assert.equal(await db.collection('courier_earnings').countDocuments({job:row._id}),0);
    assert.equal(action.mock.callCount(),0);
  });

});
