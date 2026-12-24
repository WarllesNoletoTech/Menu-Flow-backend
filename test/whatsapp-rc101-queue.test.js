const test=require('node:test');const assert=require('node:assert/strict');
const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
const {WhatsappAiService}=require('../dist/whatsapp/whatsapp-ai.service');
const {parallelQueue,rotateQueue,queueLimit,interruptedTurnText}=require('../dist/whatsapp/whatsapp-queue');
const {burstText}=require('../dist/whatsapp/whatsapp-turn-context');
const rid='a'.repeat(24),cid='b'.repeat(24),now=new Date(),connection={_id:'conn',restaurantId:rid,phoneNumberId:'123',enabled:true};
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}};
const chain=v=>({select(){return this},sort(){return this},lean:async()=>v});
const flush=()=>new Promise(r=>setImmediate(r));
const incoming=(extra={})=>({_id:'in',restaurantId:rid,conversationId:cid,key:'in:m1',direction:'IN',text:'quero pizza',status:'pending',incomingKind:'text',sentAt:now,createdAt:now,...extra});
function matches(row,q){return Object.entries(q).every(([k,v])=>{const val=row[k];if(v instanceof Date)return val instanceof Date&&+val===+v;if(v&&typeof v==='object')return Object.entries(v).every(([op,x])=>op==='$exists'?((val!==undefined)===x):op==='$ne'?val!==x:op==='$in'?x.includes(val):op==='$lte'?val<=x:true);return val===v;});}
function fixture(rows=[incoming()],convExtra={}){
 const c={_id:cid,restaurantId:rid,phoneNumberId:'123',customerPhone:'5594999999999',lastIncomingAt:now,human:false,optedOut:false,...convExtra};
 const writes=[],calls=[];let failInsert=false,queueReads=0;
 const messages={findOne:q=>chain(rows.find(r=>matches(r,q))||null),updateOne:async(q,u,opts)=>{writes.push({q,u});let r=rows.find(r=>matches(r,q));if(!r&&opts?.upsert){if(failInsert){failInsert=false;throw Error('database temporarily unavailable')}r={...u.$setOnInsert};rows.push(r);return{matchedCount:0,modifiedCount:0,upsertedCount:1};}if(!r)return{matchedCount:0,modifiedCount:0};Object.assign(r,u.$set||{});Object.keys(u.$unset||{}).forEach(k=>delete r[k]);return{matchedCount:1,modifiedCount:1};}};
 messages.aggregate=async ([scope,,facets])=>{
  queueReads++;
  const pending=rows.filter(row=>matches(row,scope.$match));
  return [Object.fromEntries(Object.entries(facets.$facet).map(([name,stages])=>[
   name,pending.filter(row=>matches(row,stages[0].$match??{})).slice(0,stages.at(-1).$limit),
  ]))];
 };
 const conversations={findOne:q=>chain(matches(c,q)?c:null),updateOne:async(q,u)=>{if(!matches(c,q))return{modifiedCount:0};Object.assign(c,u.$set||{});Object.keys(u.$unset||{}).forEach(k=>delete c[k]);return{modifiedCount:1};}};
 const ai={recoverInterruptedOrder:async()=>{calls.push('recover-order');return null;}};
 const svc=new WhatsappService({updateOne:async()=>({modifiedCount:1})},conversations,messages,{findById:()=>chain({blocked:false})},{},ai);
 svc.prepareBurst=async(_c,m)=>({...m});svc.process=async(_c,m)=>{calls.push(m.key);await messages.updateOne({_id:m._id},{$set:{status:m.direction==='OUT'?'sent':'received'}})};
 return{svc,rows,c,writes,calls,queueReads:()=>queueReads,fail:()=>{failInsert=true},ai};
}
const payload={restaurantId:rid,conversationId:cid,key:'bot:in:m1',direction:'OUT',text:'Pizza adicionada. Quer borda?',source:'AI',status:'pending',controlReply:''};
test('RC10.1 limits config to safe range and rotates tenants',()=>{assert.equal(queueLimit('999',3,6),3);assert.equal(queueLimit('2',3,6),2);assert.deepEqual(rotateQueue(['a','b','c','d'],3,3),['d','a','b']);});
test('tenant slots default to twelve, respect an explicit cap and stay serial in legacy mode', async () => {
  const originalMode = process.env.WHATSAPP_AI_QUEUE_V2;
  const originalSlots = process.env.WHATSAPP_QUEUE_TENANTS;
  const countStarted = async () => {
    const shops = Array.from({ length: 15 }, (_, n) => String(n));
    const service = new WhatsappService({}, { distinct: async () => [] },
      { distinct: async () => shops, updateMany: async () => {} }, {}, {}, {});
    service.readiness = () => ({ ready: true });
    let started = 0;
    service.processTenant = async () => { started++; };
    await service.tick();
    return started;
  };
  try {
    process.env.WHATSAPP_AI_QUEUE_V2 = 'true';
    delete process.env.WHATSAPP_QUEUE_TENANTS;
    assert.equal(await countStarted(), 12);
    process.env.WHATSAPP_QUEUE_TENANTS = '3';
    assert.equal(await countStarted(), 3);
    process.env.WHATSAPP_AI_QUEUE_V2 = 'false';
    assert.equal(await countStarted(), 1);
  } finally {
    if (originalMode === undefined) delete process.env.WHATSAPP_AI_QUEUE_V2;
    else process.env.WHATSAPP_AI_QUEUE_V2 = originalMode;
    if (originalSlots === undefined) delete process.env.WHATSAPP_QUEUE_TENANTS;
    else process.env.WHATSAPP_QUEUE_TENANTS = originalSlots;
  }
});
test('RC10.1 parallel queue bounds active tasks, handles rejection and waits for all',async()=>{let running=0,peak=0,completed=0,errors=0;const gates=[deferred(),deferred(),deferred()];const job=parallelQueue([0,1,2],2,async i=>{running++;peak=Math.max(peak,running);try{await gates[i].promise;if(i===1)throw Error('test');completed++;}finally{running--;}},()=>errors++);await flush();assert.equal(peak,2);gates[1].resolve();await flush();assert.equal(running,2);gates[2].resolve();gates[0].resolve();await job;assert.equal(completed,2);assert.equal(errors,1);assert.equal(running,0);});
test('RC10.1 timer can schedule a fast tenant again while a slow one is still active',async()=>{const slow=deferred(),log=[];const svc=new WhatsappService({}, {distinct:async()=>[]},{updateMany:async()=>{},distinct:async()=>['a','b']},{},{},{});svc.readiness=()=>({ready:true});svc.processTenant=async id=>{log.push(id);if(id==='a')await slow.promise;};await svc.tick(false);await flush();assert.deepEqual(log,['a','b']);await svc.tick(false);await flush();assert.deepEqual(log,['a','b','b']);slow.resolve();await flush();});
test('RC10.1 tenant reservation is held until all conversation tasks settle',async()=>{const slow=deferred(),fast=deferred(),seen=[],releases=[];const svc=new WhatsappService({findOneAndUpdate:()=>chain(connection),updateOne:async(q,u)=>{releases.push({q,u});return{matchedCount:1};}},{},{aggregate:async pipeline=>{assert.equal(pipeline[0].$match.restaurantId,rid);assert.equal(pipeline[2].$group._id,'$conversationId');return[{_id:'c1'},{_id:'c2'}];}},{},{},{});svc.processConversation=async(_c,id)=>{seen.push(id);await(id==='c1'?slow.promise:fast.promise);};const job=svc.processTenant(rid,false);await flush();assert.deepEqual(seen,['c1','c2']);fast.resolve();await flush();assert.equal(releases.length,0);slow.resolve();await job;assert.equal(releases.length,1);assert.ok(releases[0].q.leaseOwner);assert.ok(releases[0].u.$unset.leaseUntil);});
test('RC10.1 unavailable tenant lease never starts conversation processing',async()=>{const svc=new WhatsappService({findOneAndUpdate:()=>chain(null)}, {},{aggregate:async()=>{throw Error('must not run')}},{},{},{});await svc.processTenant(rid,false);});
test('RC10.1 a single queue read chooses the queued reply before a later customer choice',async()=>{const f=fixture([incoming(),{...payload,_id:'out'}]);await f.svc.processConversation(connection,cid);assert.deepEqual(f.calls,['bot:in:m1']);assert.equal(f.rows[0].status,'pending');assert.equal(f.queueReads(),1);});
test('RC10.1 STOP retains priority over a queued bot reply',async()=>{const f=fixture([incoming({text:'sair'}),{...payload,_id:'out'}]);await f.svc.processConversation(connection,cid);assert.deepEqual(f.calls,['in:m1']);assert.ok(f.rows[0].turnStartedAt instanceof Date);});
test('RC10.1 interruption before processing uses recovery message, never reinterprets input',async()=>{const f=fixture([incoming({turnStartedAt:now})]);await f.svc.processConversation(connection,cid);assert.deepEqual(f.calls,['recover-order']);assert.equal(f.rows[0].status,'received');assert.equal(f.rows[1].text,interruptedTurnText);});
test('RC10.1 writes journal before outbound insert; restarts recover exact reply',async()=>{const f=fixture([incoming({turnStartedAt:now})]);f.fail();await assert.rejects(f.svc.queueTurnReply(f.rows[0],payload));assert.equal(f.rows[0].turnReply.text,payload.text);assert.equal(f.rows.length,1);await f.svc.processConversation(connection,cid);assert.deepEqual(f.calls,[]);assert.equal(f.rows[1].text,payload.text);assert.equal(f.rows[1].source,'AI');assert.equal(f.rows[0].status,'received');assert.equal(f.rows[0].turnReply,undefined);});
test('RC10.1 existing durable outbound is never duplicated after crash',async()=>{const f=fixture([incoming({turnStartedAt:now,turnReply:payload}),{...payload,_id:'out'}]);await f.svc.processConversation(connection,cid);assert.equal(f.rows.length,2);assert.deepEqual(f.calls,[]);assert.equal(f.rows[0].status,'received');});
test('RC10.1 recovery honors a human takeover, no stale bot reply',async()=>{const f=fixture([incoming({turnStartedAt:now,turnReply:payload})],{human:true});await f.svc.processConversation(connection,cid);assert.equal(f.rows.length,1);assert.equal(f.rows[0].status,'received');assert.deepEqual(f.calls,[]);});
test('RC10.1 forged cross-tenant journal cannot be materialized',async()=>{const f=fixture([incoming({turnStartedAt:now,turnReply:{...payload,restaurantId:'other',text:'private data'}})]);await f.svc.processConversation(connection,cid);assert.equal(f.rows[1].restaurantId,rid);assert.equal(f.rows[1].text,interruptedTurnText);});
test('RC10.1 recovery respects interrupted opt-out',async()=>{const f=fixture([incoming({text:'sair',turnStartedAt:now})]);await f.svc.processConversation(connection,cid);assert.equal(f.c.optedOut,true);assert.equal(f.rows[1].controlReply,'stop');assert.deepEqual(f.calls,[]);});
test('RC10.1 durable handoff intent is restored after crash',async()=>{const f=fixture([incoming({turnStartedAt:now,turnReply:{...payload,controlReply:'handoff'}})]);await f.svc.processConversation(connection,cid);assert.equal(f.c.human,true);assert.equal(f.rows[1].controlReply,'handoff');});
test('RC10.1 retry backoff blocks a later turn and does not call AI',async()=>{const f=fixture([incoming({turnStartedAt:now,turnRetryAt:new Date(Date.now()+60000)})]);await f.svc.processConversation(connection,cid);assert.deepEqual(f.calls,[]);assert.equal(f.rows[0].status,'pending');});
test('RC10.1 lost lease stops turn before processing',async()=>{const f=fixture();await f.svc.processConversation(connection,cid,()=>false);assert.deepEqual(f.calls,[]);assert.equal(f.rows[0].turnStartedAt,undefined);});
test('RC10.1 interruption after execution starts backoffs and does not execute twice',async()=>{const f=fixture();let runs=0;f.svc.process=async()=>{runs++;throw Error('simulated crash');};await f.svc.processConversation(connection,cid);assert.equal(runs,1);assert.ok(f.rows[0].turnStartedAt instanceof Date);assert.ok(f.rows[0].turnRetryAt instanceof Date);f.rows[0].turnRetryAt=new Date(0);await f.svc.processConversation(connection,cid);assert.equal(runs,1);assert.equal(f.rows[0].status,'received');});
test('RC10.1 journaled messages are excluded from new bursts',()=>{assert.equal(burstText(incoming()),true);assert.equal(burstText(incoming({turnStartedAt:now})),false);});
test('RC10.1 recovery-only AI entry point uses original draft, never calls checkout creation',async()=>{let recovered=0;const live={_id:cid,restaurantId:rid,aiDraft:{items:[],pendingKey:'original'}};const ai=new WhatsappAiService({}, {}, {}, {}, {}, {}, {findOne:q=>{assert.equal(q.restaurantId,rid);assert.equal(q._id,cid);return chain(live)}}, {}, {}, {create:()=>{throw Error('must not create')}});ai.recoverPendingOrder=async(c,d,key)=>{recovered++;assert.equal(d.pendingKey,'original');assert.equal(key,'in:m1');return{text:'Pedido recuperado',source:'RULE'};};assert.equal((await ai.recoverInterruptedOrder(live,'in:m1')).text,'Pedido recuperado');assert.equal(recovered,1);delete live.aiDraft.pendingKey;assert.equal(await ai.recoverInterruptedOrder(live,'in:m1'),null);});
test('RC10.1 fast conversation sends its queued reply without waiting for slow sibling',async()=>{const gate=deferred(),log=[],counts={slow:0,fast:0};const svc=new WhatsappService({findOneAndUpdate:()=>chain(connection),updateOne:async()=>({matchedCount:1})},{},{aggregate:async()=>[{_id:'slow'},{_id:'fast'}]},{},{},{});svc.processConversation=async(_c,id)=>{const n=++counts[id];log.push(`${id}:${n}`);if(id==='slow')await gate.promise;return id==='fast'&&n===1;};const job=svc.processTenant(rid,false);await flush();assert.deepEqual(log,['slow:1','fast:1','fast:2']);gate.resolve();await job;});
// RC10.5: interruption of control commands must not replay a business operation.
test('RC10.5 interrupted MENU resumes opted-out automatic conversation without replay',async()=>{const f=fixture([incoming({text:'MENU',turnStartedAt:now})],{optedOut:true});await f.svc.processConversation(connection,cid);assert.equal(f.c.optedOut,false);assert.match(f.rows[1].text,/retomado/);assert.equal(f.rows[0].status,'received');assert.deepEqual(f.calls,[]);});
test('RC10.5 interrupted MENU never overrides a human takeover',async()=>{const f=fixture([incoming({text:'MENU',turnStartedAt:now})],{optedOut:true,human:true});await f.svc.processConversation(connection,cid);assert.equal(f.c.optedOut,true);assert.equal(f.c.human,true);assert.equal(f.rows.length,1);assert.deepEqual(f.calls,[]);});
test('RC10.5 interrupted MENU never re-enables a disabled connection',async()=>{const f=fixture([incoming({text:'MENU',turnStartedAt:now})],{optedOut:true});await f.svc.processConversation({...connection,enabled:false},cid);assert.equal(f.c.optedOut,true);assert.equal(f.rows.length,1);assert.deepEqual(f.calls,[]);});
test('RC10.5 interrupted MENU with stored reply preserves exact reply and resumes',async()=>{const f=fixture([incoming({text:'inicio',turnStartedAt:now,turnReply:payload})],{optedOut:true});await f.svc.processConversation(connection,cid);assert.equal(f.c.optedOut,false);assert.equal(f.rows[1].text,payload.text);assert.deepEqual(f.calls,[]);});
