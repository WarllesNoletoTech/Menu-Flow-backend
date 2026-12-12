'use strict';
// Application worker is real; MongoDB and WhatsApp/OpenAI providers are explicitly simulated.
const test=require('node:test');
const assert=require('node:assert/strict');
const {MemoryModel}=require('../../scripts/ia360/memory-model.cjs');
const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
const {WhatsappMessageSchema,WhatsappConnectionSchema,WhatsappConversationSchema}=require('../dist/whatsapp/whatsapp.schemas');
const {encryptToken}=require('../dist/whatsapp/whatsapp.logic');
const {messageRetention,queueRetryDelay,retryAfterMilliseconds}=require('../dist/whatsapp/whatsapp-queue');

Object.assign(process.env,{WHATSAPP_APP_SECRET:'audit-fake-secret',WHATSAPP_VERIFY_TOKEN:'audit-fake-verify',WHATSAPP_ENCRYPTION_KEY:'01'.repeat(32),WHATSAPP_GRAPH_VERSION:'v25.0',WHATSAPP_PUBLIC_MENU_URL:'https://audit.invalid',WHATSAPP_AI_BURST_MS:'0'});
const rid='a'.repeat(24),phoneNumberId='123456789';
const oid=n=>n.toString(16).padStart(24,'0');
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve};};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function until(predicate){const end=Date.now()+3000;while(!predicate()){assert.ok(Date.now()<end,'timed out waiting for test checkpoint');await new Promise(r=>setTimeout(r,1));}}
function fixture(count=1){
 const now=new Date();
 const conversations=new MemoryModel('conversations',Array.from({length:count},(_,i)=>({_id:oid(i+1),restaurantId:rid,phoneNumberId,customerPhone:'55949999'+String(i).padStart(5,'0'),customerName:'Cliente sintético',human:false,optedOut:false,lastIncomingAt:now,lastProcessedIncomingAt:new Date(+now-1000),sessionStartedAt:new Date(+now-60000)})),{unique:[['_id'],['restaurantId','phoneNumberId','customerPhone']]});
 const connections=new MemoryModel('connections',[{_id:oid(900),restaurantId:rid,phoneNumberId,enabled:true,verifiedAt:now,encryptedToken:encryptToken('fake-meta-token',process.env.WHATSAPP_ENCRYPTION_KEY)}]);
 const messages=new MemoryModel('messages',[],{unique:[['key']],start:1000});
 const restaurants=new MemoryModel('restaurants',[{_id:rid,name:'Loja sintética',slug:'loja-audit',blocked:false,open:true}]);
 const settings=new MemoryModel('settings',[{_id:oid(901),restaurantId:rid,openingHours:[],pickupEnabled:true,deliveryEnabled:true}]);
 const calls=[],sent=[];
 const ai={enabled:async()=>true,linkedOrders:async()=>[],expectsNumber:async()=>false,expectsConfirmation:async()=>false,recoverInterruptedOrder:async()=>null,respond:async(c,m)=>{calls.push({cid:c._id,key:m.key,guard:typeof c.aiAssertActive});await c.aiAssertActive?.();return{text:'Resposta sintética à solicitação.',source:'AI'};}};
 const makeService=()=>{const service=new WhatsappService(connections,conversations,messages,restaurants,settings,ai);service.graph=async(_path,_token,body)=>{sent.push(body);return{messages:[{id:'meta-audit-'+sent.length}]};};return service;};
 const service=makeService();
 function incoming(i=0,extra={}){return messages.insert({restaurantId:rid,conversationId:oid(i+1),key:'in:'+phoneNumberId+':m'+(messages.rows.length+1),direction:'IN',incomingKind:'text',text:'Quero consultar as opções.',status:'pending',createdAt:new Date(+now-500),sentAt:now,...extra});}
 function outgoing(extra={}){return messages.insert({restaurantId:rid,conversationId:oid(1),key:'bot:in:'+phoneNumberId+':old',direction:'OUT',text:'Resposta registrada.',status:'pending',createdAt:new Date(+now-2000),source:'AI',sourceAutomationRevision:0,...extra});}
 function payload(text,id='new-message',timestamp=Math.floor(Date.now()/1000)){return{object:'whatsapp_business_account',entry:[{id:'waba-audit',changes:[{field:'messages',value:{metadata:{phone_number_id:phoneNumberId},contacts:[],messages:[{id,from:conversations.rows[0].customerPhone,timestamp:String(timestamp),type:'text',text:{body:text}}]}}]}]};}
 return{service,makeService,ai,calls,sent,conversations,connections,messages,restaurants,settings,incoming,outgoing,payload};
}

test('audit retries use exponential jitter and preserve a provider Retry-After longer than two minutes',()=>{
 assert.equal(queueRetryDelay(1,0,()=>0),5000);assert.equal(queueRetryDelay(1,0,()=>1),10000);
 assert.equal(queueRetryDelay(9,0,()=>1),60000);assert.equal(queueRetryDelay(1,600000,()=>0),600000);
 assert.equal(retryAfterMilliseconds('600'),600000);
 const now=Date.parse('2026-12-10T12:00:00Z');assert.equal(retryAfterMilliseconds('Thu, 10 Dec 2026 12:10:00 GMT',now),600000);
 assert.equal(retryAfterMilliseconds('invalid'),0);
});
test('audit TTL has an explicit terminal expiry; pending/unknown/failed rows receive none',()=>{
 const indexes=WhatsappMessageSchema.indexes();
 assert.ok(indexes.some(([key,opt])=>key.retentionExpiresAt===1&&opt.expireAfterSeconds===0));
 assert.ok(!indexes.some(([key,opt])=>key.createdAt===1&&opt.expireAfterSeconds!==undefined));
 for(const status of ['pending','sending','unknown','failed'])assert.deepEqual(messageRetention(status),{});
 for(const status of ['received','sent','delivered','read','cancelled'])assert.ok(messageRetention(status).retentionExpiresAt instanceof Date);
 assert.deepEqual(WhatsappMessageSchema.options.writeConcern,{w:'majority',j:true,wtimeout:10000});
 assert.deepEqual(WhatsappConnectionSchema.options.writeConcern,{w:'majority',j:true,wtimeout:10000});
 assert.deepEqual(WhatsappConversationSchema.options.writeConcern,{w:'majority',j:true,wtimeout:10000});
});
test('audit fast conversations refill available slots while the first customer is slow',async()=>{
 const f=fixture(12),gate=deferred();for(let i=0;i<12;i++)f.incoming(i);
 let active=0,peak=0;
 f.ai.respond=async(c,m)=>{f.calls.push(c._id);active++;peak=Math.max(peak,active);try{if(c._id===oid(1))await gate.promise;await c.aiAssertActive();return{text:'Resposta sintética.',source:'AI'};}finally{active--;}};
 const work=f.service.tick();
 await until(()=>f.calls.includes(oid(12)));
 assert.equal(peak,4);assert.ok(f.sent.length>=8);assert.equal(f.messages.rows.find(r=>r.conversationId===oid(1)&&r.direction==='IN').status,'pending');
 gate.resolve();await work;assert.equal(f.calls.length,12);assert.equal(f.sent.length,12);
});
test('a 17ª conversa usa uma vaga livre antes de terminar a primeira',async()=>{
 const f=fixture(20),gate=deferred();for(let i=0;i<20;i++)f.incoming(i);
 const completed=new Set();
 f.ai.respond=async(c,m)=>{if(c._id===oid(1))await gate.promise;await c.aiAssertActive();completed.add(c._id);return{text:'Atendimento de teste.',source:'AI'};};
 const work=f.service.tick();
 try{await until(()=>completed.has(oid(20)));assert.equal(completed.has(oid(1)),false);}
 finally{gate.resolve();await work;}
 assert.equal(f.sent.length,20);
});
test('audit two workers sharing the durable store do not process one conversation twice',async()=>{
 const f=fixture(8);for(let i=0;i<8;i++)f.incoming(i);const second=f.makeService();
 await Promise.all([f.service.tick(),second.tick()]);
 assert.equal(f.calls.length,8);assert.equal(new Set(f.calls.map(c=>c.key)).size,8);assert.equal(f.sent.length,8);
 assert.ok(f.calls.every(c=>c.guard==='function'));assert.ok(f.conversations.rows.every(c=>!c.aiTurnOwner&&!c.aiTurnExpiresAt));
});
test('audit taking over and then returning to bot still invalidates the old model result',async()=>{
 const f=fixture(),gate=deferred();f.incoming();
 f.ai.respond=async c=>{f.calls.push(c);await gate.promise;return{text:'Resposta anterior ao atendimento humano.',source:'AI'};};
 const work=f.service.tick();await until(()=>f.calls.length===1);
 await f.service.mode(rid,oid(1),true);await f.service.mode(rid,oid(1),false);
 gate.resolve();await work;
 assert.equal(f.sent.length,0);assert.equal(f.conversations.rows[0].automationRevision,2);
 assert.equal(f.messages.rows[0].error,'automatic_turn_superseded');
});
test('audit explicit human request received while the model waits suppresses its old response',async()=>{
 const f=fixture(),gate=deferred();f.incoming();
 f.ai.respond=async c=>{f.calls.push(c);await gate.promise;return{text:'Resposta antiga.',source:'AI'};};
 const work=f.service.tick();await until(()=>f.calls.length===1);
 await f.service.receive(f.payload('quero falar com um atendente','handoff-now'));
 gate.resolve();await work;
 assert.equal(f.calls.length,1);assert.equal(f.conversations.rows[0].human,true);
 assert.ok(f.messages.rows.some(r=>r.controlIntent==='handoff'));
 assert.ok(!f.sent.some(body=>body.text?.body==='Resposta antiga.'));
});
test('audit an old webhook keeps the current conversation preview and cannot overwrite a newer decision',async()=>{
 const f=fixture();f.conversations.rows[0].lastText='Quero a grande';
 const oldSeconds=Math.floor(Date.now()/1000)-20;
 await f.service.receive(f.payload('Na verdade quero a pequena','late-change',oldSeconds));
 assert.equal(f.conversations.rows[0].lastText,'Quero a grande');
 await f.service.tick();assert.equal(f.calls.length,0);assert.equal(f.conversations.rows[0].human,true);
 const old=f.messages.rows.find(r=>r.direction==='IN');assert.equal(old.status,'failed');assert.equal(old.error,'out_of_order_requires_review');assert.equal(old.retentionExpiresAt,undefined);
});
test('audit duplicate webhook is durably deduplicated and never invokes AI twice',async()=>{
 const f=fixture(),payload=f.payload('quero ver as opções','same-meta-id');
 await Promise.all([f.service.receive(payload),f.service.receive(payload)]);await f.service.tick();
 assert.equal(f.messages.rows.filter(r=>r.direction==='IN').length,1);assert.equal(f.calls.length,1);assert.equal(f.sent.length,1);
});
test('audit an explicit WhatsApp 429 is retried after Retry-After and never before',async()=>{
 const f=fixture();const row=f.outgoing();const fetch=global.fetch;let attempts=0;
 f.service.graph=WhatsappService.prototype.graph;
 global.fetch=async()=>{attempts++;return attempts===1?new Response(JSON.stringify({error:{code:130429}}),{status:429,headers:{'retry-after':'600'}}):new Response(JSON.stringify({messages:[{id:'accepted-after-rate-limit'}]}));};
 try{const start=Date.now();await f.service.tick();const live=f.messages.rows.find(r=>r._id===row._id);assert.equal(live.status,'pending');assert.equal(live.sendAttempts,1);assert.ok(+live.turnRetryAt>=start+600000);await f.service.tick();assert.equal(attempts,1);live.turnRetryAt=new Date(0);await f.service.tick();assert.equal(attempts,2);assert.equal(live.status,'sent');assert.ok(live.retentionExpiresAt);}
 finally{global.fetch=fetch;}
});
test('audit transport uncertainty remains visible and is never blindly resent',async()=>{
 const f=fixture();f.outgoing();const fetch=global.fetch;let attempts=0;
 f.service.graph=WhatsappService.prototype.graph;global.fetch=async()=>{attempts++;throw new Error('simulated socket reset after send');};
 try{await f.service.tick();await f.service.tick();assert.equal(attempts,1);assert.equal(f.messages.rows[0].status,'unknown');assert.equal(f.messages.rows[0].retentionExpiresAt,undefined);}
 finally{global.fetch=fetch;}
});
test('audit a sixth quota rejection is kept for review instead of retrying forever',async()=>{
 const f=fixture();f.outgoing({sendAttempts:5});const fetch=global.fetch;f.service.graph=WhatsappService.prototype.graph;
 global.fetch=async()=>new Response(JSON.stringify({error:{code:130429}}),{status:429});
 try{await f.service.tick();assert.equal(f.messages.rows[0].sendAttempts,6);assert.equal(f.messages.rows[0].status,'failed');assert.equal(f.messages.rows[0].turnRetryAt,undefined);assert.equal(f.messages.rows[0].retentionExpiresAt,undefined);}
 finally{global.fetch=fetch;}
});
test('audit STOP overtakes another pending reply in a long provider backoff',async()=>{
 const f=fixture();f.outgoing({turnRetryAt:new Date(Date.now()+600000)});
 await f.service.receive(f.payload('parar','stop-during-backoff'));await f.service.tick();
 assert.equal(f.conversations.rows[0].optedOut,true);assert.equal(f.calls.length,0);
 assert.ok(f.sent.some(body=>/Pausei o atendimento automático/iu.test(body.text?.body||'')));assert.ok(!f.sent.some(body=>body.text?.body==='Resposta registrada.'));
});
test('audit owner replacement invalidates both a stale guard and its late reply',async()=>{
 const f=fixture(),gate=deferred();f.incoming();let guard;
 f.ai.respond=async c=>{guard=c.aiAssertActive;f.calls.push(c);await gate.promise;return{text:'stale-owner-response',source:'AI'};};
 const work=f.service.tick();await until(()=>!!guard);
 f.conversations.rows[0].aiTurnOwner='new-owner';
 await assert.rejects(guard,{name:'AiTurnSupersededError'});
 gate.resolve();await work;assert.equal(f.sent.length,0);assert.equal(f.conversations.rows[0].aiTurnOwner,'new-owner');assert.equal(f.messages.rows[0].status,'pending');
});
test('audit a new free-text input blocks the final checkout guard without discarding contextual interpretation',async()=>{
 const f=fixture(),gate=deferred();f.incoming();let active,checkout;
 f.ai.respond=async c=>{active=c.aiAssertActive;checkout=c.aiAssertCheckoutActive;f.calls.push(c);await gate.promise;return{text:'Continuamos a conversa.',source:'AI'};};
 const work=f.service.tick();await until(()=>!!checkout);
 await f.service.receive(f.payload('Calma, ainda tô escolhendo.','wait-before-checkout'));
 await active();await assert.rejects(checkout,{name:'AiTurnSupersededError'});
 gate.resolve();await work;
});
test('audit an old recovered handoff cannot undo the operator returning the conversation to automatic mode',async()=>{
 const f=fixture();f.conversations.rows[0].automationRevision=2;
 const incoming=f.incoming();
 const row=f.messages.rows.find(r=>r._id===incoming._id);row.turnStartedAt=new Date(Date.now()-1000);
 row.turnReply={restaurantId:rid,conversationId:oid(1),key:'bot:'+row.key,direction:'OUT',text:'Handoff antigo',source:'AI',controlReply:'handoff',status:'pending',sourceAutomationRevision:0};
 await f.service.tick();assert.equal(f.conversations.rows[0].human,false);assert.equal(f.sent.length,0);assert.equal(row.status,'received');
});
test('audit an already queued old handoff stays cancelled after the operator resumes the bot',async()=>{
 for(const revision of [0,undefined]){const f=fixture();f.conversations.rows[0].automationRevision=2;
 const input=f.incoming();f.outgoing({key:'bot:'+input.key,controlReply:'handoff',sourceAutomationRevision:revision});
 await f.service.tick();assert.equal(f.conversations.rows[0].human,false);assert.equal(f.sent.length,0);
 assert.equal(f.messages.rows.find(r=>r.direction==='OUT').status,'cancelled');}
});
test('audit end-to-end origin stays attached to the outbound journal and final message',async()=>{
 const f=fixture();const input=f.incoming();await f.service.tick();const out=f.messages.rows.find(r=>r.direction==='OUT');
 assert.equal(+out.sourceReceivedAt,+input.createdAt);assert.equal(out.status,'sent');assert.equal(out.sourceAutomationRevision,0);
});
test('audit serial compatibility flag keeps durable fences and never exceeds one active model request',async()=>{
 const prev=process.env.WHATSAPP_AI_QUEUE_V2;process.env.WHATSAPP_AI_QUEUE_V2='false';
 try{const f=fixture(3);for(let i=0;i<3;i++)f.incoming(i);let active=0,peak=0;
 f.ai.respond=async c=>{assert.equal(typeof c.aiAssertActive,'function');active++;peak=Math.max(peak,active);await flush();await c.aiAssertActive();active--;return{text:'Resposta em modo serial.',source:'AI'};};
 await f.service.tick();assert.equal(peak,1);assert.equal(f.sent.length,3);assert.ok(f.messages.rows.filter(r=>r.direction==='IN').every(r=>r.turnStartedAt instanceof Date&&r.status==='received'));
 }finally{if(prev===undefined)delete process.env.WHATSAPP_AI_QUEUE_V2;else process.env.WHATSAPP_AI_QUEUE_V2=prev;}
});
test('audit earlier wakeup replaces another conversation debounce and shutdown prevents new work',async()=>{
 const f=fixture();await f.service.onModuleInit();let ticks=0;f.service.tick=async()=>{ticks++;};
 f.service.wakeQueue(1500);const earlier=Date.now()+100;f.service.wakeQueue(25);assert.ok(f.service.wakeDueAt<earlier);
 await until(()=>ticks===1);await f.service.onModuleDestroy();f.service.wakeQueue(25);await flush();assert.equal(f.service.wakeTimer,undefined);assert.equal(ticks,1);
});
function echoPayload(f,id='manual-echo',timestamp=Math.floor(Date.now()/1000)){
 return{object:'whatsapp_business_account',entry:[{id:'waba-audit',changes:[{field:'smb_message_echoes',value:{metadata:{phone_number_id:phoneNumberId},message_echoes:[{id,to:f.conversations.rows[0].customerPhone,timestamp:String(timestamp),type:'text',text:{body:'Mensagem humana sintética'}}]}}]}]};
}
test('audit echo redelivery repairs a crash between durable echo and human takeover exactly once',async()=>{
 const f=fixture(),payload=echoPayload(f),update=f.conversations.updateOne.bind(f.conversations);let fail=true;
 f.conversations.updateOne=async(q,u,o)=>{if(fail&&u.$set?.lastHumanEchoKey){fail=false;throw Error('simulated crash before human checkpoint');}return update(q,u,o);};
 await assert.rejects(f.service.receive(payload),/simulated crash/);assert.equal(f.messages.rows.length,1);assert.equal(f.conversations.rows[0].human,false);
 await f.service.receive(payload);await f.service.receive(payload);
 assert.equal(f.conversations.rows[0].human,true);assert.equal(f.conversations.rows[0].automationRevision,1);assert.ok(f.messages.rows[0].echoAppliedAt);
 assert.equal(f.messages.rows.length,1);assert.equal(f.sent.length,0);
});
test('audit an echo checkpoint crash and later operator resume cannot reapply the old takeover',async()=>{
 const f=fixture(),payload=echoPayload(f),update=f.messages.updateOne.bind(f.messages);let fail=true;
 f.messages.updateOne=async(q,u,o)=>{if(fail&&u.$set?.echoAppliedAt){fail=false;throw Error('simulated crash after human checkpoint');}return update(q,u,o);};
 await assert.rejects(f.service.receive(payload),/simulated crash/);assert.equal(f.conversations.rows[0].human,true);assert.equal(f.conversations.rows[0].automationRevision,1);
 await f.service.mode(rid,oid(1),false);await f.service.receive(payload);await f.service.receive(payload);
 assert.equal(f.conversations.rows[0].human,false);assert.equal(f.conversations.rows[0].automationRevision,2);assert.ok(f.messages.rows[0].echoAppliedAt);
});
test('audit a previously unseen old echo cannot undo a later explicit operator resume',async()=>{
 const f=fixture();await f.service.mode(rid,oid(1),false);await f.service.receive(echoPayload(f,'late-unseen-echo',Math.floor(Date.now()/1000)-10));
 assert.equal(f.conversations.rows[0].human,false);assert.equal(f.conversations.rows[0].automationRevision,1);assert.ok(f.messages.rows[0].echoAppliedAt);
});

test('encerramento aguarda a varredura em curso e não inicia novos trabalhos',async()=>{
 const f=fixture(1),gate=deferred(),entered=deferred();f.incoming(0);
 const original=f.service.messages.distinct.bind(f.service.messages);
 f.service.messages.distinct=async(...args)=>{entered.resolve();await gate.promise;return original(...args);};
 const scan=f.service.tick(false);await entered.promise;
 let closed=false;const stop=f.service.onModuleDestroy().then(()=>{closed=true;});
 await new Promise(resolve=>setImmediate(resolve));
 try{assert.equal(closed,false);}finally{gate.resolve();await Promise.all([stop,scan]);}
 assert.equal(f.sent.length,0);assert.equal(f.calls.length,0);
});

test('360 replay repairs a failed inbox preview using the durable message after a worker restart', async t => {
  const f=fixture();
  const at=Math.floor(Date.now()/1000);
  f.conversations.rows[0].lastIncomingAt=new Date((at-5)*1000);
  f.conversations.rows[0].lastText='Anterior';
  t.mock.method(f.conversations,'updateOne',async()=>{throw new Error('temporary DB failure')},{times:1});
  await assert.rejects(f.service.receive(f.payload('Qual o prazo?', 'same', at)),/temporary DB failure/);
  assert.equal(f.messages.rows.length,1);
  const next=f.makeService();
  await next.receive(f.payload('Outro texto', 'same', at));
  assert.equal(f.conversations.rows[0].lastText,'Qual o prazo?');
  await next.tick();
  assert.equal(f.calls.length,1);
  assert.equal(f.sent.length,1);
  f.conversations.rows[0].lastText='Outra mensagem no mesmo segundo';
  await next.receive(f.payload('Qual o prazo?', 'same', at));
  assert.equal(f.conversations.rows[0].lastText,'Outra mensagem no mesmo segundo');
});

test('360 two changes of the same cart serialize while the first interpretation is pending', async () => {
  const f=fixture(), entered=deferred(), resume=deferred();
  const cart=['pizza','suco'];
  const edits=[];
  f.ai.respond=async (conversation,message)=>{
    const before=[...cart];
    if(!edits.length){entered.resolve();await resume.promise;}
    await conversation.aiAssertActive();
    edits.push(message.text);
    if(message.text==='troca suco por chá?') before[1]='chá';
    else if(message.text==='e tira a pizza?') before.shift();
    cart.splice(0,cart.length,...before);
    return {text:'Em revisão',source:'AI'};
  };
  await f.service.receive(f.payload('troca suco por chá?','change-1'));
  const first=f.service.tick();
  await entered.promise;
  const other=f.makeService();
  await other.receive(f.payload('e tira a pizza?','change-2'));
  await other.tick();
  assert.deepEqual(edits,[]);
  resume.resolve();
  await first;
  await other.tick();
  assert.deepEqual(edits,['troca suco por chá?','e tira a pizza?']);
  assert.deepEqual(cart,['chá']);
});

test('transferência natural interrompe a IA, preserva mensagens e mantém a fila humana após reinício',async()=>{
 const f=fixture(),gate=deferred();
 f.incoming();
 f.ai.respond=async c=>{f.calls.push(c);await gate.promise;return{text:'Resposta antiga.',source:'AI'};};
 const work=f.service.tick();await until(()=>f.calls.length===1);
 const help=f.payload('Oi! Me transfere pro atendente, por favor?','ajuda');
 await f.service.receive(help);
 await f.service.receive(help);
 gate.resolve();await work;
 const row=f.conversations.rows[0];
 assert.equal(row.human,true);
 assert.ok(row.handoffRequestedAt);
 const restarted=f.makeService();
 await restarted.receive(f.payload('Minha entrega ainda não chegou','problema'));
 await restarted.tick();
 assert.equal(f.sent.length,1);
 assert.match(f.sent[0].text.body,/equipe/);
 assert.equal(f.calls.length,1);
 assert.equal(f.messages.rows.filter(m=>m.metaId==='ajuda').length,1);
 assert.ok(f.messages.rows.some(m=>m.metaId==='problema'&&m.status==='received'));
 assert.equal(row.human,true);
});

test('atalho 4 não interrompe o turno que apresenta opções e ainda chama a equipe no menu inicial',async()=>{
 const f=fixture(),gate=deferred();
 f.incoming();
 f.ai.expectsNumber=async()=>true;
 f.ai.respond=async c=>{f.calls.push(c);await gate.promise;return{text:'Escolha o tamanho.',source:'AI'};};
 const work=f.service.tick();await until(()=>f.calls.length===1);
 await f.service.receive(f.payload('4','opcao'));
 gate.resolve();await work;
 assert.equal(f.conversations.rows[0].human,false);
 assert.ok(f.sent.some(body=>body.text?.body==='Escolha o tamanho.'));
 assert.ok(!f.messages.rows.some(m=>m.controlIntent==='handoff'));
 const idle=fixture();
 await idle.service.receive(idle.payload('4','menu'));
 await idle.service.tick();
 assert.equal(idle.conversations.rows[0].human,true);
 assert.equal(idle.calls.length,0);
});

test('sem IA um novo oi na mesma sessão não repete a apresentação, MENU continua disponível',async()=>{
 const f=fixture();
 f.ai.enabled=async()=>false;
 f.ai.respond=async()=>null;
 for(const [i,text] of ['Oi','Boa tarde!','MENU'].entries()){
  await f.service.receive(f.payload(text,'social-'+i));
  await f.service.tick();
 }
 assert.equal(f.sent.length,3);
 assert.match(f.sent[0].text.body,/assistente virtual/);
 assert.doesNotMatch(f.sent[1].text.body,/assistente virtual|https/);
 assert.match(f.sent[2].text.body,/https/);
});
