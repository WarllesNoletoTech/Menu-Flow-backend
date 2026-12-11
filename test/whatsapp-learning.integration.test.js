'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const { Module, ValidationPipe } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { JwtService } = require('@nestjs/jwt');
const { getModelToken } = require('@nestjs/mongoose');
const { WhatsappLearningService } = require('../dist/whatsapp/whatsapp-learning.service');
const { WhatsappLearningController, WhatsappLearningAdminController } = require('../dist/whatsapp/whatsapp-learning.controller');
const learning = require('../dist/whatsapp/whatsapp-learning.schema');
const wa = require('../dist/whatsapp/whatsapp.schemas');
const common = require('../dist/common/schemas');
const { RestaurantDevelopmentSettingsSchema } = require('../dist/restaurants/restaurant-development-settings.schema');
const { JwtGuard } = require('../dist/auth/jwt.guard');
const { RolesGuard } = require('../dist/common/roles.guard');
const { Role } = require('../dist/common/roles');
const uri = process.env.WHATSAPP_TEST_MONGODB_URI;

test('aprendizado: coleta real Mongo, isolamento HTTP e nenhuma alteração do atendimento', { skip: !uri && 'Use scripts/phase1/with-local-mongo.cjs', timeout: 60000 }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\//);
  const db = await mongoose.createConnection(uri, { dbName:'learning_' + randomUUID().replaceAll('-',''), serverSelectionTimeoutMS:5000 }).asPromise();
  const models = {};
  for (const name of ['User','Restaurant','Order']) models[name] = db.model(name, common[name+'Schema']);
  for (const name of ['WhatsappConversation','WhatsappMessage']) models[name] = db.model(name, wa[name+'Schema']);
  for (const name of ['WhatsappLearningCandidate','WhatsappLearningEvent','WhatsappLearningState']) models[name] = db.model(name, learning[name+'Schema']);
  models.RestaurantDevelopmentSettings = db.model('RestaurantDevelopmentSettings', RestaurantDevelopmentSettingsSchema);
  await Promise.all(Object.values(models).map(m => m.init()));
  const service = new WhatsappLearningService(models.RestaurantDevelopmentSettings, models.WhatsappMessage, models.WhatsappConversation, models.WhatsappLearningCandidate, models.WhatsappLearningEvent, models.WhatsappLearningState);
  let app;
  t.after(async () => { await app?.close(); await db.dropDatabase(); await db.close(); });
  const store = await models.Restaurant.create({name:'Loja de teste',slug:randomUUID()});
  const other = await models.Restaurant.create({name:'Outra loja',slug:randomUUID()});
  await models.RestaurantDevelopmentSettings.create([{_id:store._id,aiEnabled:true},{_id:other._id,aiEnabled:true}]);
  const jwt = new JwtService({secret:'learning-isolated-only',signOptions:{expiresIn:'1h'}});
  async function actor(role, rid) {
    const user = await models.User.create({name:'Operador de teste',email:randomUUID()+'@example.test',passwordHash:'unused',role,...(rid?{restaurantId:rid}:{})});
    const payload = {sub:user.id,role,authVersion:0,...(rid?{restaurantId:String(rid)}:{})};
    return {user,payload,token:jwt.sign(payload)};
  }
  const merchant=await actor(Role.RESTAURANT_ADMIN,store._id), foreign=await actor(Role.RESTAURANT_ADMIN,other._id), employee=await actor(Role.EMPLOYEE,store._id), customer=await actor(Role.CUSTOMER), admin=await actor(Role.SUPER_ADMIN);
  class TestModule {}
  Module({controllers:[WhatsappLearningController,WhatsappLearningAdminController],providers:[
    {provide:WhatsappLearningService,useValue:service},{provide:JwtService,useValue:jwt},
    {provide:getModelToken('User'),useValue:models.User},{provide:getModelToken('Restaurant'),useValue:models.Restaurant},JwtGuard,RolesGuard,
  ]})(TestModule);
  app = await NestFactory.create(TestModule,{logger:false,abortOnError:false});
  app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));
  await app.listen(0,'127.0.0.1'); const base=await app.getUrl();
  const path='/whatsapp/ai-learning';
  async function req(suffix='',token=merchant.token,body,method=body===undefined?'GET':'POST') {
    const response=await fetch(base+path+suffix,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
    return {status:response.status,body:await response.json(),headers:response.headers};
  }
  async function expected(status,...args) { const r=await req(...args);assert.equal(r.status,status,JSON.stringify(r.body));return r.body; }
  const at = ms => new Date(Date.now()-ms);
  async function conversation(rid=store._id,extra={}) { return models.WhatsappConversation.create({restaurantId:rid,phoneNumberId:'1234567',customerPhone:'5511'+Math.floor(Math.random()*1e9).toString().padStart(9,'0'),customerName:'Não deve vazar',...extra}); }
  async function pair(c,q,a,ago=600000,status='read') {
    const incoming={_id:new mongoose.Types.ObjectId(),restaurantId:c.restaurantId,conversationId:c._id,key:randomUUID(),direction:'IN',text:q,status:'received',createdAt:at(ago+1000),updatedAt:at(ago+1000)};
    const outgoing={_id:new mongoose.Types.ObjectId(),restaurantId:c.restaurantId,conversationId:c._id,key:randomUUID(),direction:'OUT',source:'MANUAL',text:a,status,createdAt:at(ago),updatedAt:at(ago)};
    await models.WhatsappMessage.collection.insertMany([incoming,outgoing]);return {incoming,outgoing};
  }
  const c=await conversation(), c2=await conversation(), blocked=await conversation(store._id,{optedOut:true});
  const parking=await pair(c,'Vocês têm estacionamento?','Sim, temos estacionamento.');
  await pair(blocked,'Tem wifi?','Sim',500000);
  const quality={_id:new mongoose.Types.ObjectId(),restaurantId:store._id,conversationId:c2._id,key:randomUUID(),direction:'IN',text:'Texto do cliente que não pode ser copiado',status:'received',aiQualityEvents:['CART_EDIT','CART_EDIT'],createdAt:at(240000),updatedAt:at(240000)};
  await models.WhatsappMessage.collection.insertOne(quality);
  const operational = async () => JSON.stringify(await Promise.all(['WhatsappConversation','WhatsappMessage','Order'].map(name=>models[name].collection.find({}).sort({_id:1}).toArray())));
  let candidate;
  await t.test('HTTP rejeita sessão ausente, expirada ou revogada e perfis indevidos',async()=>{
    await expected(401,'','');
    await expected(401,'',jwt.sign(merchant.payload,{expiresIn:-1}));
    await models.User.updateOne({_id:merchant.user._id},{$set:{authVersion:1}});
    await expected(401,'',merchant.token); await models.User.updateOne({_id:merchant.user._id},{$set:{authVersion:0}});
    await expected(403,'',employee.token);await expected(403,'',customer.token);
    const r=await fetch(base+`/whatsapp/admin/stores/${other.id}/ai-learning`,{headers:{Authorization:'Bearer '+merchant.token}});assert.equal(r.status,403);
  });
  await t.test('coleta, revisão e simulação não modificam mensagens, conversas ou pedidos',async()=>{
    const before=await operational();
    const result=await expected(200,'/analyze',merchant.token,{});assert.equal(result.created,1);assert.equal(result.busy,false);
    const state=await expected(200);assert.equal(state.mode,'observe');assert.equal(state.liveLearningEnabled,false);assert.equal(state.counts.pending,1);
    assert.equal(state.signals.find(s=>s.code==='CART_EDIT').count,1);
    candidate=state.candidates[0];assert.equal(candidate.occurrences,1);assert.equal(candidate.status,'pending');
    assert.equal(JSON.stringify(state).includes('Não deve vazar'),false);assert.equal(JSON.stringify(state).includes('Texto do cliente'),false);
    assert.equal((await expected(200,'/preview',merchant.token,{question:'Tem estacionamento?'})).matched,false);
    const approved=await expected(200,`/candidates/${candidate.id}`,merchant.token,{decision:'approve',revision:0},'PATCH');assert.equal(approved.status,'approved');
    const preview=await expected(200,'/preview',merchant.token,{question:'Tem estacionamento?'});assert.equal(preview.answer,'Temos estacionamento.');assert.equal(preview.liveLearningEnabled,false);
    assert.equal(await operational(),before,'only parallel learning collections may be written');
  });
  await t.test('tenant do corpo é rejeitado e candidato estrangeiro é invisível',async()=>{
    await expected(400,'/analyze',merchant.token,{restaurantId:other.id});
    await expected(400,'/preview',merchant.token,{question:'Tem estacionamento?',restaurantId:other.id});
    await expected(404,`/candidates/${candidate.id}`,foreign.token,{decision:'approve',revision:1},'PATCH');
    assert.equal((await expected(200,'',foreign.token)).counts.approved,0);
    const r=await fetch(base+`/whatsapp/admin/stores/${store.id}/ai-learning`,{headers:{Authorization:'Bearer '+admin.token}});assert.equal(r.status,200);assert.equal((await r.json()).counts.approved,1);
    await expected(409,`/candidates/${candidate.id}`,merchant.token,{decision:'reject',revision:0},'PATCH');
  });
  await t.test('fonte do exemplo é a pergunta e consentimento entre pergunta e resposta não autoriza reutilização',async()=>{
    const event=await models.WhatsappLearningEvent.findOne({messageId:parking.outgoing._id}).lean();
    assert.equal(event.sourceAt.getTime(),parking.incoming.createdAt.getTime());
    await models.WhatsappConversation.updateOne({_id:c._id},{$set:{memoryForgotAt:new Date(parking.incoming.createdAt.getTime()+100),memoryAllowedAt:new Date(parking.incoming.createdAt.getTime()+200)}});
    assert.equal((await service.preview(store.id,'Tem estacionamento?')).matched,false);
    await models.WhatsappConversation.updateOne({_id:c._id},{$unset:{memoryForgotAt:1,memoryAllowedAt:1}});
  });
  await t.test('revisão valida conteúdo e usa concorrência otimista',async()=>{
    await expected(400,`/candidates/${candidate.id}`,merchant.token,{decision:'approve',revision:1,answer:'Sim, senha secreta cliente123.'},'PATCH');
    const rs=await Promise.all([req(`/candidates/${candidate.id}`,merchant.token,{decision:'reject',revision:1},'PATCH'),req(`/candidates/${candidate.id}`,merchant.token,{decision:'approve',revision:1},'PATCH')]);
    assert.deepEqual(rs.map(r=>r.status).sort(),[200,409]);
    const current=(await expected(200)).candidates[0];
    await expected(200,`/candidates/${candidate.id}`,merchant.token,{decision:'reject',revision:current.revision},'PATCH');
  });
  await t.test('reprocessamento de status e análises concorrentes não duplicam nem reabrem rejeitados',async()=>{
    await models.WhatsappMessage.collection.updateOne({_id:parking.outgoing._id},{$set:{status:'delivered',updatedAt:at(180000)}});
    const results=await Promise.all([service.analyze(store.id),service.analyze(store.id),service.analyze(store.id)]);
    assert.equal(results.filter(r=>!r.busy).length>=1,true);
    const state=await service.snapshot(store.id);assert.equal(state.candidates[0].status,'rejected');assert.equal(state.candidates[0].occurrences,1);
    assert.equal(await models.WhatsappLearningEvent.countDocuments({restaurantId:store._id}),2);
  });
  await t.test('cursor por atualização captura envio que estava pendente antes do último lote',async()=>{
    const fresh=await conversation();const late=await pair(fresh,'Tem wifi?','Sim',550000,'pending');
    await service.analyze(store.id);assert.equal((await service.snapshot(store.id)).totalCandidates,1);
    await models.WhatsappMessage.collection.updateOne({_id:late.outgoing._id},{$set:{status:'sent',updatedAt:at(90000)}});
    assert.equal((await service.analyze(store.id)).created,1);
    const list=await service.snapshot(store.id);assert.equal(list.totalCandidates,2);
    const wifi=list.candidates.find(x=>x.question.includes('Wi-Fi'));assert.ok(wifi);
    await service.review(store.id,wifi.id,{decision:'approve',revision:wifi.revision});
    assert.equal((await service.preview(store.id,'Tem wifi?')).matched,true);
    await models.WhatsappLearningCandidate.updateOne({_id:wifi.id},{$set:{expiresAt:at(1)}});
    assert.equal((await service.preview(store.id,'Tem wifi?')).matched,false,'TTL must not be required for immediate expiry');
  });
  await t.test('esquecimento invalida prova anterior mesmo se houver autorização posterior',async()=>{
    let item=(await service.snapshot(store.id)).candidates.find(x=>x.id===candidate.id);
    await service.review(store.id,candidate.id,{decision:'approve',revision:item.revision});
    assert.equal((await service.preview(store.id,'Tem estacionamento?')).matched,true);
    await models.WhatsappConversation.updateOne({_id:c._id},{$set:{memoryForgotAt:at(400000),memoryAllowedAt:at(300000)}});
    assert.equal((await service.preview(store.id,'Tem estacionamento?')).matched,false);
    assert.equal((await service.snapshot(store.id)).candidates.some(x=>x.id===candidate.id),false);
    await expected(404,`/candidates/${candidate.id}`,merchant.token,{decision:'approve',revision:0},'PATCH');
  });
  await t.test('aprovações conflitantes exigem revisão em vez de escolher arbitrariamente',async()=>{
    const convA=await conversation(),convB=await conversation();
    const yes=await pair(convA,'Aceitam pets?','Sim',300000),no=await pair(convB,'Aceitam pets?','Não',280000);
    await models.WhatsappMessage.collection.updateMany({_id:{$in:[yes.outgoing._id,no.outgoing._id]}},{$set:{updatedAt:at(70000)}});
    await service.analyze(store.id);
    for(const item of (await service.snapshot(store.id)).candidates.filter(x=>x.question.includes('animais'))) await service.review(store.id,item.id,{decision:'approve',revision:item.revision});
    const preview=await service.preview(store.id,'Aceitam pets?');assert.equal(preview.matched,false);assert.match(preview.message,/conflitantes/);
  });
  await t.test('IA desabilitada impede coleta e consulta mesmo para lojista autenticado',async()=>{
    await models.RestaurantDevelopmentSettings.updateOne({_id:store._id},{$set:{aiEnabled:false}});
    await expected(403);await expected(403,'/analyze',merchant.token,{});await expected(403,'/preview',merchant.token,{question:'Tem wifi?'});
  });
});
