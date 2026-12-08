const test=require('node:test');const assert=require('node:assert/strict');
const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
const rid='a'.repeat(24),cid='b'.repeat(24),now=new Date();
const chain=v=>({select(){return this},sort(){return this},lean:async()=>v});
function fixture(){
 const c={_id:cid,restaurantId:rid,phoneNumberId:'123',customerPhone:'5594999999999',lastIncomingAt:now,lastProcessedIncomingAt:now,sessionStartedAt:new Date(now-10000),human:false,optedOut:false};const out=[],calls=[],queries=[];
 const conversations={findOne:()=>chain(c),updateOne:async(q,u)=>{Object.assign(c,u.$set||{});return {modifiedCount:1};}};
 const messages={exists:async q=>{if(typeof q.key==='object'){queries.push(q);return out.some(x=>x.restaurantId===q.restaurantId&&x.conversationId===q.conversationId&&x.direction===q.direction&&x.key.startsWith('bot:'));}return out.some(x=>x.key===q.key);},updateOne:async(q,u)=>{if(u.$setOnInsert)out.push(u.$setOnInsert);return {modifiedCount:1};},findOne:()=>chain(null)};
 const ai={enabled:async()=>true,linkedOrders:async()=>[],expectsNumber:async()=>false,expectsConfirmation:async()=>false,respond:async(c,m)=>{calls.push(m);return m.aiInitialGreeting?{text:'Oi!',source:'RULE',sendGreetingMenu:true}:{text:'Como posso ajudar?',source:'AI',sendGreetingMenu:false};}};
 const service=new WhatsappService({},conversations,messages,{findById:()=>chain({name:'Loja',slug:'loja',open:true})},{findOne:()=>chain({openingHours:[],deliveryEnabled:true,pickupEnabled:true})},ai);
 const connection={restaurantId:rid,phoneNumberId:'123',enabled:true,greetingMenuType:'document',greetingMenuUrl:'https://cdn.example.com/menu.pdf'};
 return {out,calls,queries,process:(text,key)=>service.process(connection,{_id:key,conversationId:cid,direction:'IN',key,text,sentAt:now})};
}
test('RC3 worker uses persisted tenant/session outbound lookup to distinguish first and repeat greeting',async()=>{const prev=process.env.WHATSAPP_AI_FIRST;delete process.env.WHATSAPP_AI_FIRST;try{const f=fixture();await f.process('Oi','m1');assert.equal(f.calls[0].aiInitialGreeting,true);assert.equal(f.out[0].source,'RULE');assert.ok(f.out[0].greetingMenu);await f.process('Oi','m2');assert.equal(f.calls[1].aiInitialGreeting,false);assert.equal(f.out[1].source,'AI');assert.equal(f.out[1].greetingMenu,undefined);await f.process('Quero um combo família','m3');assert.equal(f.calls[2].aiInitialGreeting,undefined);assert.equal(f.out[2].source,'AI');assert.equal(f.queries.length,2);assert.ok(f.queries.every(q=>q.restaurantId===rid&&q.conversationId===cid&&q.createdAt.$gte instanceof Date));}finally{if(prev===undefined)delete process.env.WHATSAPP_AI_FIRST;else process.env.WHATSAPP_AI_FIRST=prev;}});
