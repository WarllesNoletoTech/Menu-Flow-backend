const test=require('node:test');
const assert=require('node:assert/strict');
const {fork}=require('node:child_process');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const mongoose=require('mongoose');
const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
const {encryptToken}=require('../dist/whatsapp/whatsapp.logic');
const schema=require('../dist/whatsapp/whatsapp.schemas');
const common=require('../dist/common/schemas');
const uri=process.env.WHATSAPP_TEST_MONGODB_URI;
test('dois processos retomam mensagens duráveis após interrupção de um terceiro',{skip:!uri||!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri),timeout:30000},async()=>{
 const name='mf_restart_'+randomUUID().replaceAll('-',''), db=await mongoose.createConnection(uri,{dbName:name}).asPromise();
 const children=[],env={...process.env,MF_WORKER_DB:name,WHATSAPP_APP_SECRET:'local',WHATSAPP_VERIFY_TOKEN:'local',
   WHATSAPP_GRAPH_VERSION:'v25.0',WHATSAPP_ENCRYPTION_KEY:'cd'.repeat(32),WHATSAPP_PUBLIC_MENU_URL:'https://example.test',WHATSAPP_AI_QUEUE_V2:'true'};
 const next=(child,expected)=>new Promise((ok,fail)=>{
   const stop=()=>{clearTimeout(timer);child.off('exit',exit);child.off('message',message);};
   const exit=()=>{stop();fail(Error('Worker encerrou cedo'));};
   const message=v=>{if(v===expected){stop();ok();}else if(v==='error'){stop();fail(Error('Falha ao processar'));}};
   const timer=setTimeout(()=>{stop();fail(Error('Tempo esgotado: '+expected));},8000);
   child.on('message',message);child.once('exit',exit);
 });
 async function spawn(mode){const child=fork(require.resolve('./support/worker-local.cjs'),[],{env:{...env,MF_WORKER_MODE:mode},stdio:['ignore','ignore','inherit','ipc']});children.push(child);await next(child,'ready');return child;}
 const model=(n,s)=>db.model(n,s[n+'Schema']);
 const con=model('WhatsappConnection',schema),chats=model('WhatsappConversation',schema),msgs=model('WhatsappMessage',schema),stores=model('Restaurant',common);
 const s=new WhatsappService(con,chats,msgs,stores,{},{});
 const accept=db.collection('simulated_acceptances');
 try{
  await Promise.all(Object.values(db.models).map(m=>m.init()));
  const shops=await stores.insertMany(Array.from({length:8},(_,i)=>({name:'Teste '+i,slug:'teste-'+i})));
  await con.insertMany(shops.map((store,i)=>({restaurantId:store._id,phoneNumberId:String(9900000+i),enabled:true,verifiedAt:new Date(),encryptedToken:encryptToken('teste',env.WHATSAPP_ENCRYPTION_KEY)})));
  const ingest=i=>s.receive({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:String(9900000+i)},messages:[
   {from:String(5566000000000+i),id:'local'+i,timestamp:String(Math.floor(Date.now()/1000)),type:'text',text:{body:'Oi'}}]}}]}]});
  await ingest(0);
  const died=await spawn('interrupt'), claimed=next(died,'claimed');died.send('tick');await claimed;
  const exited=once(died,'exit');died.kill('SIGKILL');await exited;
  const pending=await msgs.findOne({direction:'IN'}).select('+turnStartedAt').lean();
  assert.ok(pending.turnStartedAt);assert.equal(await accept.countDocuments(),0);
  // Avança os dois prazos do worker morto. Ambos usam o mesmo deadline de cinco minutos.
  await con.updateOne({restaurantId:shops[0]._id},{$set:{leaseUntil:new Date(0)}});
  await chats.updateOne({_id:pending.conversationId,restaurantId:shops[0]._id},{$set:{aiTurnExpiresAt:new Date(0)}});
  await Promise.all(shops.map((_,i)=>ingest(i)));
  const live=await Promise.all([spawn('normal'),spawn('normal')]);
  const deadline=Date.now()+12000;
  while(await msgs.exists({status:{$in:['pending','sending']}})){
    assert.ok(Date.now()<deadline,'A fila deve chegar a um estado terminal');
    await Promise.all(live.map(child=>{const done=next(child,'done');child.send('tick');return done;}));
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.equal(await msgs.countDocuments({direction:'IN',status:'received'}),8);
  assert.equal(await msgs.countDocuments({direction:'OUT',status:'sent'}),8,JSON.stringify(await msgs.find({status:{$nin:['sent','received']}}).select('key status error').lean()));
  assert.equal(await accept.countDocuments(),8);assert.equal((await accept.distinct('to')).length,8);
  const rows=await accept.find().toArray();
  for(const r of rows)assert.equal(r.sender,'/v25.0/'+(9900000+Number(r.to)-5566000000000)+'/messages');
  for(const child of live){const exited=once(child,'exit');child.send('close');await exited;}
 }finally{
  for(const child of children)if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await exited;}
  await db.dropDatabase();await db.close();
 }
});
