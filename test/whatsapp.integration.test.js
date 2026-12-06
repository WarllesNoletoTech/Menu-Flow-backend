// Run against a disposable database: WHATSAPP_TEST_MONGODB_URI=mongodb://... npm test
const test=require('node:test');const assert=require('node:assert/strict');const crypto=require('node:crypto');
const {Module,ValidationPipe}=require('@nestjs/common');const {NestFactory}=require('@nestjs/core');const {ConfigModule}=require('@nestjs/config');const {MongooseModule,getModelToken}=require('@nestjs/mongoose');const {JwtService}=require('@nestjs/jwt');
const {WhatsappModule}=require('../dist/whatsapp/whatsapp.module');const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
const {WhatsappConnection,WhatsappConversation,WhatsappMessage}=require('../dist/whatsapp/whatsapp.schemas');const {Restaurant,RestaurantSettings,User}=require('../dist/common/schemas');

test('WhatsApp HTTP, persistence and multi-store workflow', {skip:!process.env.WHATSAPP_TEST_MONGODB_URI}, async t=>{
 Object.assign(process.env,{JWT_SECRET:'local-tests-only',WHATSAPP_APP_SECRET:'test-app-secret',WHATSAPP_VERIFY_TOKEN:'test-verify',WHATSAPP_ENCRYPTION_KEY:'01'.repeat(32),WHATSAPP_GRAPH_VERSION:'v25.0',WHATSAPP_PUBLIC_MENU_URL:'https://menu.example'});
 class TestModule{};Module({imports:[ConfigModule.forRoot({isGlobal:true,ignoreEnvFile:true}),MongooseModule.forRoot(process.env.WHATSAPP_TEST_MONGODB_URI,{dbName:'whatsapp_test_'+crypto.randomBytes(6).toString('hex')}),WhatsappModule]})(TestModule);
 const app=await NestFactory.create(TestModule,{logger:false,rawBody:true});app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));await app.listen(0,'127.0.0.1');
 const base=await app.getUrl();const service=app.get(WhatsappService);service.onModuleDestroy();
 const model=n=>app.get(getModelToken(n.name));const connections=model(WhatsappConnection),conversations=model(WhatsappConversation),messages=model(WhatsappMessage),restaurants=model(Restaurant),settings=model(RestaurantSettings),users=model(User);
 const nativeFetch=global.fetch;const sent=[],attempted=[];let mode='ok';
 global.fetch=async(url,options)=>{
  if(String(url).startsWith('https://graph.facebook.com/')){
   if(options.method==='GET')return new Response(JSON.stringify({id:String(url).match(/\/(\d+)\?/)[1],display_phone_number:'+55 11 90000-0000'}));
   const outbound=JSON.parse(options.body);attempted.push(outbound);
   if(mode==='recipient'&&['559481234567','551187654321'].includes(outbound.to))return new Response(JSON.stringify({error:{code:131030}}),{status:400});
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
   await webhook(incoming('111111','h1','4'));await drain();assert.equal((await conversations.findById(ca._id)).human,true);const before=sent.length;
   await webhook(incoming('111111','h2','Quero falar'));await drain();assert.equal(sent.length,before);
   const input={text:'Olá, sou da loja.',requestId:crypto.randomUUID()};await call(`/whatsapp/conversations/${ca.id}/messages`,owner,'POST',input);await call(`/whatsapp/conversations/${ca.id}/messages`,owner,'POST',input);await drain();assert.equal(sent.length,before+1);
   await webhook(incoming('111111','h3','MENU'));await drain();assert.equal(sent.length,before+2);assert.equal((await conversations.findById(ca._id)).human,false);
  });
  await t.test('SAIR gets one confirmation then suppresses replies until MENU',async()=>{
   const before=sent.length;await webhook(incoming('111111','stop1','SAIR'));await drain();assert.equal(sent.length,before+1);assert.match(sent.at(-1).text.body,/pausado/);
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
   await webhook(incoming('111111','timeout','1'));await service.tick();mode='timeout';await service.tick();mode='ok';const before=sent.length;await drain();assert.equal(sent.length,before);assert.equal(await messages.countDocuments({status:'unknown'}),1);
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
  await t.test('embedded signup authorizes and isolates two stores, subscribes and skips registration for coexistence',async()=>{
   const previousFetch=global.fetch; const keys=['WHATSAPP_APP_ID','WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID']; const old=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
   Object.assign(process.env,{WHATSAPP_APP_ID:'999999',WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID:'888888'});
   const calls=[];const token='embedded-private-token-123456';
   global.fetch=async(url,options)=>{
    if(!String(url).startsWith('https://graph.facebook.com/'))return previousFetch(url,options);
    const u=new URL(url);const path=u.pathname.replace(/^\/v\d+\.0\//,'');calls.push({path,body:options.body?JSON.parse(options.body):null});
    const data=path==='oauth/access_token'?{access_token:token}:path==='debug_token'?{data:{app_id:'999999',is_valid:true,scopes:['whatsapp_business_management','whatsapp_business_messaging']}}:path==='555555/phone_numbers'?{data:[{id:'333333'}]}:path==='666666/phone_numbers'?{data:[{id:'444444'}]}:path==='333333'?{id:'333333',display_phone_number:'+55 11 90000-0001',is_on_biz_app:true,platform_type:'CLOUD_API'}:path==='444444'?{id:'444444',display_phone_number:'+55 11 90000-0002',is_on_biz_app:false,platform_type:'CLOUD_API'}:{success:true};
    return new Response(JSON.stringify(data));
   };
   try {
    const c=await restaurants.create({name:'Loja C',slug:'loja-c'}),d=await restaurants.create({name:'Loja D',slug:'loja-d'});
    const userC=await mkUser('RESTAURANT_ADMIN',c._id),userD=await mkUser('RESTAURANT_ADMIN',d._id);
    const signup={code:'code-test-123456789',wabaId:'555555',phoneNumberId:'333333'};
    assert.equal((await call('/whatsapp/embedded-signup',admin,'POST',signup)).status,403);
    assert.equal((await call('/whatsapp/embedded-signup',userC,'POST',{...signup,restaurantId:d.id})).status,400);
    const r=await call('/whatsapp/embedded-signup',userC,'POST',signup);assert.equal(r.status,201);assert.equal(r.body.connected,true);assert.equal(r.body.coexistence,true);assert.ok(!JSON.stringify(r.body).includes(token));assert.ok(!calls.some(c=>c.path==='333333/register'));
    assert.equal((await call('/whatsapp/embedded-signup',userD,'POST',signup)).status,409);
    const r2=await call('/whatsapp/embedded-signup',userD,'POST',{...signup,wabaId:'666666',phoneNumberId:'444444',pin:'123456'});assert.equal(r2.status,201);assert.equal(r2.body.coexistence,false);assert.ok(calls.some(c=>c.path==='444444/register'));
    assert.ok(calls.some(c=>c.path==='555555/subscribed_apps'));assert.ok(calls.some(c=>c.path==='666666/subscribed_apps'));
    await service.updateSettings(c.id,{enabled:true});
    const echo={object:'whatsapp_business_account',entry:[{id:'555555',changes:[{field:'smb_message_echoes',value:{metadata:{phone_number_id:'333333'},message_echoes:[{to:'5511999999999',id:'echo-1',type:'text',text:{body:'Oi do celular'},timestamp:String(Math.floor(Date.now()/1000))}]}}]}]};
    assert.equal((await webhook(echo)).status,200);assert.equal((await webhook(echo)).status,200);
    const conversation=await conversations.findOne({restaurantId:c._id,customerPhone:'5511999999999'});assert.equal(conversation.human,true);assert.equal(await messages.countDocuments({conversationId:conversation._id,direction:'OUT'}),1);assert.equal(await messages.countDocuments({restaurantId:d._id}),0);
    assert.equal((await call('/whatsapp/embedded-signup',userC,'DELETE')).status,200);assert.equal((await service.getSettings(c.id)).connected,false);assert.equal((await service.getSettings(d.id)).connected,true);
    assert.equal((await call('/whatsapp/embedded-signup',owner,'DELETE')).status,409);
   }finally{global.fetch=previousFetch;for(const k of keys){if(old[k]===undefined)delete process.env[k];else process.env[k]=old[k];}}
  });
  await t.test('paused bot still records inbound; disconnected number cannot send',async()=>{
   await service.updateSettings(a.id,{enabled:false});const before=sent.length;await webhook(incoming('111111','paused'));await drain();assert.equal(sent.length,before);
   await service.disconnect(a.id);assert.equal((await service.getSettings(a.id)).connected,false);assert.equal((await call(`/whatsapp/conversations/${ca.id}/messages`,owner,'POST',{text:'Olá',requestId:crypto.randomUUID()})).status,400);
  });
 }finally{global.fetch=nativeFetch;await restaurants.db.dropDatabase();await app.close()}
});
