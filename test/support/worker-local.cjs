// Processo auxiliar do teste de recuperação. O único transporte externo é substituído em memória.
const mongoose=require('mongoose');
const {WhatsappService}=require('../../dist/whatsapp/whatsapp.service');
const s=require('../../dist/whatsapp/whatsapp.schemas');
const common=require('../../dist/common/schemas');
(async()=>{
  const {MF_WORKER_DB:name,WHATSAPP_TEST_MONGODB_URI:uri,MF_WORKER_MODE:mode}=process.env;
  if(!/^mf_restart_[a-f0-9]+$/.test(name)||!/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri))throw Error('Banco local de teste obrigatório');
  const db=await mongoose.createConnection(uri,{dbName:name}).asPromise();
  const model=(n,m)=>db.model(n,m[n+'Schema']);
  const connections=model('WhatsappConnection',s),conversations=model('WhatsappConversation',s),messages=model('WhatsappMessage',s);
  const service=new WhatsappService(connections,conversations,messages,model('Restaurant',common),model('RestaurantSettings',common),
    {enabled:async()=>false,linkedOrders:async()=>[],respond:async()=>null,recoverInterruptedOrder:async()=>null});
  global.fetch=async(url,opts)=>{
    if(new URL(url).hostname!=='graph.facebook.com')throw Error('Transporte inesperado');
    const body=JSON.parse(opts.body);
    await db.collection('simulated_acceptances').insertOne({to:body.to,sender:new URL(url).pathname,worker:process.pid});
    return Response.json({messages:[{id:'test-'+require('node:crypto').randomUUID()}]});
  };
  if(mode==='interrupt'){
    service.process=async(connection,message)=>{
      if(!message.turnStartedAt)throw Error('Turno sem journal');
      process.send('claimed');
      await new Promise(()=>{});
    };
  }
  await service.onModuleInit();
  process.on('message',async command=>{
    if(command==='tick'){try{await service.tick();process.send('done');}catch{process.send('error');}}
    if(command==='close'){await service.onModuleDestroy();await db.close();process.disconnect();}
  });
  process.send('ready');
})().catch(e=>{console.error(e.message);process.exitCode=1;process.disconnect();});
