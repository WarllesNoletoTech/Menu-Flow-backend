'use strict';
// Real MongoDB, tenant worker and budget. Meta and OpenAI are local fixtures.
const {before,after,describe,test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {createConnection,Types}=require('mongoose');
const common=require('../dist/common/schemas');
const wa=require('../dist/whatsapp/whatsapp.schemas');
const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
const {WhatsappAiService}=require('../dist/whatsapp/whatsapp-ai.service');
const {WhatsappAiUsageSchema}=require('../dist/whatsapp/whatsapp-ai.schema');
const {RestaurantDevelopmentSettingsSchema}=require('../dist/restaurants/restaurant-development-settings.schema');
const {encryptToken}=require('../dist/whatsapp/whatsapp.logic');
const {DIAGNOSTIC_VOICE}=require('../dist/whatsapp/whatsapp-audio-sample');
const {reserveVoice}=require('../dist/whatsapp/whatsapp-audio-budget');
const uri=process.env.WHATSAPP_TEST_MONGODB_URI;
const limits={daily:null,monthly:null,conversation:null};
const config=(monthlyCents=500,enabled=true)=>({...limits,audio:{monthlyCents,enabled}});

describe('WhatsApp · transcrição por estabelecimento',{
 skip:!uri||!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri)
},()=>{
 let db,models,settings,usage;
 const original=global.fetch;
 before(async()=>{
  Object.assign(process.env,{WHATSAPP_APP_SECRET:'synthetic',WHATSAPP_VERIFY_TOKEN:'test',
   WHATSAPP_ENCRYPTION_KEY:'cd'.repeat(32),WHATSAPP_GRAPH_VERSION:'v25.0',WHATSAPP_PUBLIC_MENU_URL:'https://example.test',
   OPENAI_API_KEY:'test-openai',WHATSAPP_AI_MODEL:'test-model',WHATSAPP_AI_AUDIO_ENABLED:'true',
   WHATSAPP_AI_AUDIO_MODEL:'gpt-transcribe',WHATSAPP_AI_USD_BRL:'5',WHATSAPP_AI_AUDIO_MAX_SECONDS:'120',
   WHATSAPP_AI_BURST_MS:'0',WHATSAPP_AI_ORDER_PILOT:'true'});
  db=await createConnection(uri,{dbName:'mf_voice_'+randomUUID().replaceAll('-','')}).asPromise();
  models=Object.fromEntries(['Restaurant','RestaurantSettings','Order','Product','Category','Payment','DeliveryZone'].map(n=>[n,db.model(n,common[n+'Schema'])]));
  for(const n of ['WhatsappConnection','WhatsappConversation','WhatsappMessage'])models[n]=db.model(n,wa[n+'Schema']);
  settings=db.model('RestaurantDevelopmentSettings',RestaurantDevelopmentSettingsSchema);
  usage=db.model('WhatsappAiUsage',WhatsappAiUsageSchema);
  await Promise.all([...Object.values(models),settings,usage].map(m=>m.init()));
 });
 after(async()=>{global.fetch=original;if(db){try{await db.dropDatabase();}finally{await db.close();}}});
 async function fixture(options={}){
  const {Restaurant,RestaurantSettings,Order,Product,Category,Payment,DeliveryZone,WhatsappConnection,WhatsappConversation,WhatsappMessage}=models;
  const {_id:rid}=await Restaurant.create({name:'Teste voz',slug:randomUUID(),open:true});
  const phone=String(Date.now())+String(Math.floor(Math.random()*10000));
  await WhatsappConnection.create({restaurantId:rid,phoneNumberId:phone,enabled:true,verifiedAt:new Date(),
   encryptedToken:encryptToken('test-meta',process.env.WHATSAPP_ENCRYPTION_KEY)});
  await settings.create({_id:rid,aiEnabled:true});
  const categoryId=new Types.ObjectId();
  await Category.collection.insertOne({_id:categoryId,active:true,restaurantId:rid,name:'Pizzas'});
  await Product.collection.insertOne({categoryId,restaurantId:rid,name:'Pizza Sertaneja',available:true,price:27,priceCents:2700,addonGroups:[]});
  const ai=new WhatsappAiService(settings,Product,Category,Payment,DeliveryZone,Order,WhatsappConversation,WhatsappMessage,usage,{});
  const worker=new WhatsappService(WhatsappConnection,WhatsappConversation,WhatsappMessage,Restaurant,RestaurantSettings,ai,Order);
  const sent=[],calls=[],paid=[];
  worker.graph=async(_,token,body)=>{sent.push(body.text.body);return {messages:[{id:randomUUID()}]};};
  global.fetch=async(url,opt)=>{
   calls.push(url);
   if(url==='https://graph.facebook.com/v25.0/123?phone_number_id='+phone){
    assert.equal(opt.headers.Authorization,'Bearer test-meta');
    return Response.json({id:'123',mime_type:'audio/ogg; codecs=opus',url:'https://lookaside.fbsbx.com/voice'});
   }
   if(url==='https://lookaside.fbsbx.com/voice')return new Response(DIAGNOSTIC_VOICE);
   if(url==='https://api.openai.com/v1/audio/transcriptions'){
    paid.push(opt.body);
    assert.equal(opt.headers.Authorization,'Bearer test-openai');
    if(options.onPaid)await options.onPaid();
    if(options.error)throw new TypeError('private provider failure');
    return Response.json({text:options.text??'Me transfere para um atendente, por favor.'});
   }
   throw Error('Unexpected provider call');
  };
  async function receive(id=randomUUID()){
   await worker.receive({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{
    metadata:{phone_number_id:phone},messages:[{id,from:'5594111111111',timestamp:String(Math.floor(Date.now()/1000)),type:'audio',audio:{id:'123',voice:true}}]
   }}]}]});
  }
  return {rid,ai,worker,sent,calls,paid,receive,
   row:()=>WhatsappMessage.findOne({restaurantId:rid,direction:'IN'}).select('+mediaId').lean(),
   chat:()=>WhatsappConversation.findOne({restaurantId:rid}).lean(),
   charges:()=>usage.find({restaurantId:rid,kind:'AUDIO'}).lean()};
 }
 test('um webhook repetido gera uma transcrição, encaminha ao atendente e contabiliza a loja certa',async()=>{
  const f=await fixture();
  const report=await f.ai.setBudget(f.rid,config());
  assert.equal(report.audio.enabled,true);
  assert.equal(report.audio.monthlyCents,500);
  await f.receive('same');await f.receive('same');await f.worker.tick();
  assert.equal(f.paid.length,1);
  assert.deepEqual(f.paid[0].getAll('keywords[]'),['Pizza Sertaneja']);
  const row=await f.row();
  assert.equal(row.transcriptionStatus,'TRANSCRIBED');
  assert.equal(row.mediaId,undefined);
  assert.match(row.text,/atendente/);
  assert.equal((await f.chat()).human,true);
  assert.equal(f.sent.length,1);
  const charges=await f.charges();
  assert.equal(charges.length,1);
  assert.equal(charges[0].status,'OK');
  const current=await f.ai.budget(f.rid);
  assert.equal(current.audio.reservedBrl,charges[0].estimatedCostBrl);
  assert.ok(current.audio.reservedBrl>0);
  assert.equal(current.usage[0].kind,'AUDIO');
  await f.receive();await f.worker.tick();
  assert.equal(f.paid.length,1);
  assert.equal(f.sent.length,1);
 });
 test('sem autorização da loja não baixa áudio e o teto zero também pausa a transcrição',async()=>{
  const f=await fixture();
  assert.equal((await f.ai.budget(f.rid)).audio.enabled,false);
  await f.receive();await f.worker.tick();
  assert.equal(f.calls.length,0);
  assert.equal((await f.row()).mediaId,undefined);
  assert.match(f.sent[0],/texto/);
  await f.ai.setBudget(f.rid,config(0));
  await f.receive();await f.worker.tick();
  assert.equal(f.calls.length,0);
  assert.equal((await f.chat()).human,true);
 });
 test('limite de duração rejeita a nota antes da transcrição e preserva o saldo',async()=>{
  const f=await fixture();
  await f.ai.setBudget(f.rid,config());
  process.env.WHATSAPP_AI_AUDIO_MAX_SECONDS='1';
  try{await f.receive();await f.worker.tick();}
  finally{process.env.WHATSAPP_AI_AUDIO_MAX_SECONDS='120';}
  assert.equal(f.paid.length,0);
  assert.equal((await f.charges()).length,0);
  assert.match(f.sent[0],/áudio menor/);
 });
 test('voz interpretada pelo mesmo fluxo de texto sem pedir o cardápio outra vez',async()=>{
  const f=await fixture({text:'Só um minutinho!'});
  await f.ai.setBudget(f.rid,config());
  await f.receive();await f.worker.tick();
  assert.equal(f.paid.length,1);
  assert.match(f.sent[0],/quando precisar|sem pressa/);
  assert.equal((await f.chat()).human,false);
 });
 test('transcrição incerta pede esclarecimento e mantém o pedido',async()=>{
  const f=await fixture({text:'Quero [inaudível] com queijo.'});
  await f.ai.setBudget(f.rid,config());
  await f.receive();await f.worker.tick();
  assert.equal(f.paid.length,1);
  assert.equal((await f.row()).transcriptionStatus,'UNAVAILABLE');
  assert.match(f.sent[0],/repetir/);
  assert.equal((await f.charges()).length,1);
  assert.equal((await f.chat()).human,false);
 });
 test('falha da API paga não é repetida nem devolve o orçamento em caso incerto',async()=>{
  const f=await fixture({error:true});
  await f.ai.setBudget(f.rid,config());
  await f.receive('lost');await f.worker.tick();await f.receive('lost');await f.worker.tick();
  assert.equal(f.paid.length,1);
  assert.match(f.sent[0],/indisponível/);
  assert.equal((await f.charges())[0].status,'UNCONFIRMED');
  assert.ok((await f.ai.budget(f.rid)).audio.reservedBrl>0);
 });
 test('atendente que assume durante a transcrição impede a resposta tardia',async()=>{
  const f=await fixture({onPaid:async()=>{const c=await f.chat();await f.worker.mode(String(f.rid),String(c._id),true,'a'.repeat(24));}});
  await f.ai.setBudget(f.rid,config());
  await f.receive();await f.worker.tick();
  assert.equal(f.paid.length,1);
  assert.equal((await f.chat()).human,true);
  assert.equal(f.sent.length,0);
  assert.equal((await f.row()).mediaId,undefined);
 });
 test('teto mensal atômico entre processos, rotação mensal e isolamento entre lojas',async()=>{
  const f=await fixture(), other=await fixture();
  await f.ai.setBudget(f.rid,config(3));
  const reserve=(id,day='2026-12-09')=>reserveVoice(settings,usage,{rid:f.rid,cid:new Types.ObjectId(),day,seconds:60,key:'audio:'+id,held:{daily:0,monthly:0,conversation:0}});
  const results=await Promise.allSettled([reserve('one'),reserve('two')]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'audio_quota');
  assert.equal((await f.charges()).length,1);
  assert.equal((await other.ai.budget(other.rid)).audio.reservedBrl,0);
  await reserve('next','2027-01-01');
  await assert.rejects(reserve('late','2026-12-31'),{code:'audio_quota'});
  await assert.rejects(reserve('same','2027-01-01'),{code:'audio_quota'});
  assert.equal((await f.charges()).length,2);
 });
 test('edições de modelo antigas preservam o teto e limites gerais restringem o áudio',async()=>{
  const f=await fixture();
  await assert.rejects(f.ai.setBudget(f.rid,config(-1)),/limite/);
  await assert.rejects(f.ai.setBudget(f.rid,config(1.5)),/limite/);
  await f.ai.setBudget(f.rid,config(100));
  const r=await f.ai.setBudget(f.rid,{...limits,conversation:0});
  assert.equal(r.audio.enabled,true);
  assert.equal(r.audio.monthlyCents,100);
  await f.receive();await f.worker.tick();
  assert.equal(f.paid.length,0);
  assert.equal((await f.charges()).length,0);
 });
});
