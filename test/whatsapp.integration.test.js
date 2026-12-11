// Legacy routing regression: the RC3 AI-first route has dedicated tests.
process.env.WHATSAPP_AI_FIRST='false';
// Run against a disposable database: WHATSAPP_TEST_MONGODB_URI=mongodb://... npm test
const test=require('node:test');const assert=require('node:assert/strict');const crypto=require('node:crypto');
const {Module,ValidationPipe}=require('@nestjs/common');const {NestFactory}=require('@nestjs/core');const {ConfigModule}=require('@nestjs/config');const {MongooseModule,getModelToken}=require('@nestjs/mongoose');const {JwtService}=require('@nestjs/jwt');
const {WhatsappModule}=require('../dist/whatsapp/whatsapp.module');const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
const {WhatsappConnection,WhatsappConversation,WhatsappMessage}=require('../dist/whatsapp/whatsapp.schemas');const {Restaurant,RestaurantSettings,User}=require('../dist/common/schemas');

test('WhatsApp HTTP, persistence and multi-store workflow', {skip:!process.env.WHATSAPP_TEST_MONGODB_URI}, async t=>{
 Object.assign(process.env,{JWT_SECRET:'local-tests-only',WHATSAPP_APP_SECRET:'test-app-secret',WHATSAPP_VERIFY_TOKEN:'test-verify',WHATSAPP_ENCRYPTION_KEY:'01'.repeat(32),WHATSAPP_GRAPH_VERSION:'v25.0',WHATSAPP_PUBLIC_MENU_URL:'https://menu.example'});
 class TestModule{};Module({imports:[ConfigModule.forRoot({isGlobal:true,ignoreEnvFile:true}),MongooseModule.forRoot(process.env.WHATSAPP_TEST_MONGODB_URI,{dbName:'whatsapp_test_'+crypto.randomBytes(6).toString('hex')}),WhatsappModule]})(TestModule);
 const app=await NestFactory.create(TestModule,{logger:false,rawBody:true});app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));await app.listen(0,'127.0.0.1');
 const base=await app.getUrl();const service=app.get(WhatsappService);clearInterval(service.timer);service.timer=undefined;
 const model=n=>app.get(getModelToken(n.name));const connections=model(WhatsappConnection),conversations=model(WhatsappConversation),messages=model(WhatsappMessage),restaurants=model(Restaurant),settings=model(RestaurantSettings),users=model(User);
 const nativeFetch=global.fetch;const sent=[],attempted=[];let mode='ok';
 global.fetch=async(url,options)=>{
  if(String(url).startsWith('https://graph.facebook.com/')){
   if(options.method==='GET')return new Response(JSON.stringify({id:String(url).match(/\/(\d+)\?/)[1],display_phone_number:'+55 11 90000-0000'}));
   const outbound=JSON.parse(options.body);attempted.push(outbound);
   if(mode==='recipient'&&['559481234567','551187654321'].includes(outbound.to))return new Response(JSON.stringify({error:{code:131030}}),{status:400});
   if(mode==='gateway')return new Response(null,{status:502});
   if(mode==='timeout')throw Error('network');
   if(mode==='reject')return new Response(JSON.stringify({error:{code:190}}),{status:400});
   sent.push(JSON.parse(options.body));return new Response(JSON.stringify({messages:[{id:'out-'+sent.length}]}));
  }return nativeFetch(url,options);
 };
 const call=async(path,token,method='GET',body)=>{const res=await nativeFetch(base+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:res.status,body:await res.json()}};
 const incoming=(phone,id,text='Oi',from='5511999999999')=>({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:phone},contacts:[{wa_id:from,profile:{name:'Cliente teste'}}],messages:[{from,id,type:'text',text:{body:text},timestamp:String(Math.floor(Date.now()/1000))}]}}]}]});
 const webhook=async payload=>{const body=JSON.stringify(payload);return nativeFetch(base+'/whatsapp/webhook',{method:'POST',headers:{'Content-Type':'application/json','x-hub-signature-256':'sha256='+crypto.createHmac('sha256',process.env.WHATSAPP_APP_SECRET).update(body).digest('hex')},body})};
 const drain=async()=>{for(let i=0;i<15&&await messages.countDocuments({status:'pending'});i++)await service.tick()};
 try{
  const a=await restaurants.create({name:'Loja A',slug:'loja-a'}),b=await restaurants.create({name:'Loja B',slug:'loja-b'});
  const mkUser=async(role,restaurantId)=>{const u=await users.create({email:crypto.randomUUID()+'@test.invalid',passwordHash:'not-used',name:'Test',role,...(restaurantId?{restaurantId}:{})});return app.get(JwtService).sign({sub:u.id,role,...(restaurantId?{restaurantId:String(restaurantId)}:{})})};
  const owner=await mkUser('RESTAURANT_ADMIN',a._id),other=await mkUser('RESTAURANT_ADMIN',b._id),admin=await mkUser('SUPER_ADMIN');
  await t.test('auth denies anonymous and non-admin credentials access',async()=>{assert.equal((await call('/whatsapp/settings')).status,401);assert.equal((await call('/whatsapp/admin/stores',owner)).status,403);assert.equal((await call('/whatsapp/admin/stores',admin)).status,200)});
  await t.test('signature validates HTTP raw body; spoofed callbacks denied',async()=>{const bad=await nativeFetch(base+'/whatsapp/webhook',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});assert.equal(bad.status,401);const challenge=await nativeFetch(base+'/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=123');assert.equal(await challenge.text(),'123')});
  await t.test('connect validates token, encrypts it, never returns it, rejects duplicate numbers',async()=>{
   const r=await call(`/whatsapp/admin/stores/${a.id}/connection`,admin,'POST',{phoneNumberId:'111111',accessToken:'private-test-token-123456789'});assert.equal(r.status,201);assert.equal(r.body.connected,true);assert.ok(!JSON.stringify(r.body).includes('private-test-token'));
   assert.equal((await call(`/whatsapp/admin/stores/${b.id}/connection`,admin,'POST',{phoneNumberId:'111111',accessToken:'private-test-token-123456789'})).status,409);
   await service.connect(b.id,{phoneNumberId:'222222',accessToken:'another-private-test-token'});await service.updateSettings(a.id,{enabled:true});await service.updateSettings(b.id,{enabled:true});
   const stored=await connections.findOne({restaurantId:a._id}).select('+encryptedToken').lean();assert.ok(!stored.encryptedToken.includes('private-test-token'));
   assert.equal((await call('/whatsapp/settings',owner,'PATCH',{restaurantId:b.id})).status,400);
  });
  await t.test('concurrent webhook duplicates produce one inbound and one tenant-specific response',async()=>{
   const payload=incoming('111111','m1');const responses=await Promise.all(Array.from({length:6},()=>webhook(payload)));assert.ok(responses.every(r=>r.status===200));await drain();
   assert.equal(await messages.countDocuments({direction:'IN'}),1);assert.equal(sent.length,1);assert.match(sent[0].text.body,/loja-a/);
   await webhook(incoming('222222','m2'));await drain();assert.equal(sent.length,2);assert.match(sent[1].text.body,/loja-b/);
  });
  const ca=await conversations.findOne({restaurantId:a._id});
  await t.test('history, replies and handoff are isolated from other stores',async()=>{assert.equal((await call(`/whatsapp/conversations/${ca.id}`,other)).status,404);assert.equal((await call(`/whatsapp/conversations/${ca.id}`,other,'PATCH',{human:true})).status,404);assert.equal((await call(`/whatsapp/conversations/${ca.id}/messages`,other,'POST',{text:'attack',requestId:crypto.randomUUID()})).status,404)});
  await t.test('human handoff stops bot; human sends are idempotent; MENU resumes',async()=>{
   await webhook(incoming('111111','h1','4'));await drain();assert.equal((await conversations.findById(ca._id)).human,true); const waiting=await call('/whatsapp/handoffs/pending',owner); assert.equal(waiting.status,200); assert.ok(waiting.body.some(row=>row._id===ca.id)); assert.equal((await call('/whatsapp/handoffs/pending',other)).body.length,0); const before=sent.length;
   await webhook(incoming('111111','h2','Quero falar'));await drain();assert.equal(sent.length,before);
   const input={text:'Olá, sou da loja.',requestId:crypto.randomUUID()};await call(`/whatsapp/conversations/${ca.id}/messages`,owner,'POST',input);await call(`/whatsapp/conversations/${ca.id}/messages`,owner,'POST',input);await drain();assert.equal(sent.length,before+1); assert.equal((await call('/whatsapp/handoffs/pending',owner)).body.length,0);
   await webhook(incoming('111111','h3','MENU'));await drain();assert.equal(sent.length,before+2);assert.equal((await conversations.findById(ca._id)).human,false);
  });
  await t.test('SAIR gets one confirmation then suppresses replies until MENU',async()=>{
   const before=sent.length;await webhook(incoming('111111','stop1','SAIR'));await drain();assert.equal(sent.length,before+1);assert.match(sent.at(-1).text.body,/pausei|pausado/i);
   await webhook(incoming('111111','stop2','Oi'));await drain();assert.equal(sent.length,before+1);
   assert.equal((await call(`/whatsapp/conversations/${ca.id}/messages`,owner,'POST',{text:'Olá',requestId:crypto.randomUUID()})).status,400);
   await webhook(incoming('111111','stop3','MENU'));await drain();assert.equal(sent.length,before+2);
  });
  await t.test('expired window rejects manual replies and old events',async()=>{
   await conversations.updateOne({_id:ca._id},{$set:{lastIncomingAt:new Date(Date.now()-86401000)}});
   assert.equal((await call(`/whatsapp/conversations/${ca.id}/messages`,owner,'POST',{text:'Olá',requestId:crypto.randomUUID()})).status,400);
   const count=await messages.countDocuments();const old=incoming('111111','old');old.entry[0].changes[0].value.messages[0].timestamp='1';await webhook(old);assert.equal(await messages.countDocuments(),count);
  });
  await t.test('network failure is unknown and never automatically resent',async()=>{
   mode='timeout';await webhook(incoming('111111','timeout','1'));await drain();mode='ok';const before=sent.length;await drain();assert.equal(sent.length,before);assert.equal(await messages.countDocuments({status:'unknown'}),1);
  });
  await t.test('test recipient fallback works for bot and manual replies without creating duplicate conversations',async()=>{
   const previous=process.env.WHATSAPP_TEST_BR_RECIPIENTS, previousSenders=process.env.WHATSAPP_TEST_PHONE_NUMBER_IDS;
   delete process.env.WHATSAPP_TEST_PHONE_NUMBER_IDS;
   const original='559481234567',alternate='5594981234567';
   process.env.WHATSAPP_TEST_BR_RECIPIENTS=`222222:${alternate}`;mode='recipient';
   try {
    const before=attempted.length;
    await webhook(incoming('222222','br-fallback','Oi',original));await drain();
    assert.deepEqual(attempted.slice(before).map(p=>p.to),[original,alternate]);
    const c=await conversations.findOne({restaurantId:b._id,customerPhone:original});assert.ok(c);
    assert.equal(await conversations.countDocuments({restaurantId:b._id,customerPhone:alternate}),0);
    assert.equal(await messages.countDocuments({conversationId:c._id,direction:'OUT',status:'sent'}),1);
    const manual=await call(`/whatsapp/conversations/${c.id}/messages`,other,'POST',{text:'Resposta manual',requestId:crypto.randomUUID()});assert.equal(manual.status,201);await drain();
    assert.deepEqual(attempted.slice(before).map(p=>p.to),[original,alternate,original,alternate]);
    assert.equal(await messages.countDocuments({conversationId:c._id,direction:'OUT',status:'sent'}),2);
    const second='551187654321', secondAlternate='5511987654321';
    await webhook(incoming('222222','br-fallback-second','Oi',second));await drain();
    assert.deepEqual(attempted.slice(before+4).map(p=>p.to),[second,secondAlternate]);
    const secondConversation=await conversations.findOne({restaurantId:b._id,customerPhone:second});assert.ok(secondConversation);
    assert.equal(await messages.countDocuments({conversationId:secondConversation._id,direction:'OUT',status:'sent'}),1);
    assert.equal(await conversations.countDocuments({restaurantId:b._id,customerPhone:secondAlternate}),0);
    await webhook(incoming('111111','br-production','Oi',second));await drain();
    assert.deepEqual(attempted.slice(before+6).map(p=>p.to),[second]);
    const productionConversation=await conversations.findOne({restaurantId:a._id,customerPhone:second});assert.ok(productionConversation);
    assert.equal(await messages.countDocuments({conversationId:productionConversation._id,direction:'OUT',status:'failed'}),1);
   } finally {mode='ok';if(previous===undefined)delete process.env.WHATSAPP_TEST_BR_RECIPIENTS;else process.env.WHATSAPP_TEST_BR_RECIPIENTS=previous;if(previousSenders===undefined)delete process.env.WHATSAPP_TEST_PHONE_NUMBER_IDS;else process.env.WHATSAPP_TEST_PHONE_NUMBER_IDS=previousSenders;}
  });
  await t.test('connection management is admin-only even with legacy signup env vars',async()=>{
   const keys=['WHATSAPP_APP_ID','WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID'];const previous=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
   Object.assign(process.env,{WHATSAPP_APP_ID:'999999',WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID:'888888'});
   try {
    const c=await restaurants.create({name:'Loja C',slug:'loja-c'}),userC=await mkUser('RESTAURANT_ADMIN',c._id);
    const path=`/whatsapp/admin/stores/${c.id}/connection`,input={phoneNumberId:'333333',accessToken:'private-test-token-123456789'};
    assert.equal((await call('/whatsapp/embedded-signup',userC,'POST',{code:'code-test-123456789',wabaId:'555555',phoneNumberId:'333333'})).status,404);
    assert.equal((await call('/whatsapp/embedded-signup',userC,'DELETE')).status,404);
    assert.equal((await call(path,userC,'POST',input)).status,403);
    assert.equal((await call(path,userC,'DELETE')).status,403);
    const r=await call(path,admin,'POST',input);assert.equal(r.status,201);assert.equal(r.body.connected,true);assert.equal(r.body.connectionSource,'manual');assert.ok(!JSON.stringify(r.body).includes(input.accessToken));
    const settingsResult=await call('/whatsapp/settings',userC);assert.equal(settingsResult.status,200);assert.equal(settingsResult.body.connected,true);assert.ok(!('signup' in settingsResult.body));
    await service.updateSettings(c.id,{enabled:true});
    const echo={object:'whatsapp_business_account',entry:[{id:'555555',changes:[{field:'smb_message_echoes',value:{metadata:{phone_number_id:'333333'},message_echoes:[{to:'5511999999999',id:'echo-1',type:'text',text:{body:'Oi do celular'},timestamp:String(Math.floor(Date.now()/1000))}]}}]}]};
    const before=sent.length;assert.equal((await webhook(echo)).status,200);assert.equal((await webhook(echo)).status,200);await drain();assert.equal(sent.length,before);
    const conversation=await conversations.findOne({restaurantId:c._id,customerPhone:'5511999999999'});assert.equal(conversation.human,true);assert.equal(await messages.countDocuments({conversationId:conversation._id,direction:'OUT'}),1);
    await webhook(incoming('333333','after-echo','Oi'));await drain();assert.equal(sent.length,before);
    assert.equal((await call(path,admin,'DELETE')).status,200);assert.equal((await service.getSettings(c.id)).connected,false);assert.equal((await service.getSettings(b.id)).connected,true);
   }finally{for(const k of keys){if(previous[k]===undefined)delete process.env[k];else process.env[k]=previous[k];}}
  });
  await t.test('resposta 502 deixa o envio incerto e não repete a mensagem',async()=>{
   const c=await conversations.create({restaurantId:b._id,phoneNumberId:'222222',customerPhone:'5511440000004',lastIncomingAt:new Date()});
   const key='manual:gateway:'+c.id;
   await messages.create({restaurantId:b._id,conversationId:c._id,key,direction:'OUT',text:'Oi',source:'MANUAL',status:'pending'});
   const before=attempted.length;
   try{mode='gateway';await service.tick();mode='ok';await service.tick();}finally{mode='ok';}
   assert.equal(attempted.length,before+1);assert.equal((await messages.findOne({key})).status,'unknown');
  });
  await t.test('falha de persistência no webhook não recebe ACK de sucesso',async()=>{
   const original=messages.create;
   const payload=incoming('222222','retry-persist','cardápio','5511440000005');
   try{
    messages.create=async()=>{throw new Error('falha local simulada');};
    const failed=await webhook(payload);assert.ok(failed.status>=500);
   }finally{messages.create=original;}
   assert.equal((await webhook(payload)).status,200);await drain();
   const key='in:222222:retry-persist';
   assert.equal(await messages.countDocuments({key,status:'received'}),1);
   assert.equal(await messages.countDocuments({key:'bot:'+key,status:'sent'}),1);
  });
  if(process.env.MF_WEBHOOK_BENCH==='1'){
    await t.test('latência do ACK HTTP assinado após persistência em Mongo',async()=>{
      const timings=[];
      for(let batch=0;batch<4;batch++){
        await Promise.all(Array.from({length:15},async(_,j)=>{
          const i=batch*15+j,t=performance.now();
          const r=await webhook(incoming('222222','http-bench-'+i,'cardápio',String(5522000000000+i)));
          await r.arrayBuffer();timings.push(performance.now()-t);assert.equal(r.status,200);
        }));
      }
      timings.sort((a,b)=>a-b);
      const q=n=>Math.round(timings[Math.ceil(timings.length*n)-1]);
      assert.equal(await messages.countDocuments({metaId:/^http-bench-/}),60);
      console.log('MF_HTTP '+JSON.stringify({n:60,parallel:15,mean:Math.round(timings.reduce((a,b)=>a+b,0)/timings.length),p50:q(.5),p95:q(.95),p99:q(.99),max:q(1)}));
      await drain();
    });
  }
  await t.test('paused bot still records inbound; disconnected number cannot send',async()=>{
   await service.updateSettings(a.id,{enabled:false});const before=sent.length;await webhook(incoming('111111','paused'));await drain();assert.equal(sent.length,before);
   await service.disconnect(a.id);assert.equal((await service.getSettings(a.id)).connected,false);assert.equal((await call(`/whatsapp/conversations/${ca.id}/messages`,owner,'POST',{text:'Olá',requestId:crypto.randomUUID()})).status,400);
  });
 }finally{global.fetch=nativeFetch;await restaurants.db.dropDatabase();await app.close()}
});
