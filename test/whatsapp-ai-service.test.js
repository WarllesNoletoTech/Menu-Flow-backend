const test=require('node:test');const assert=require('node:assert/strict');
const {WhatsappAiService}=require('../dist/whatsapp/whatsapp-ai.service');
const rid='a'.repeat(24),cat='b'.repeat(24),pid='c'.repeat(24);
const botData={name:'Loja teste',menuUrl:'https://example.test/loja',openingHours:[],open:true,deliveryEnabled:true,pickupEnabled:true};
const product={_id:pid,name:'Hambúrguer Bacon',description:'Com queijo',price:22,priceCents:2200,addonGroups:[]};
const chain=value=>({select(){return this},sort(){return this},limit(){return this},lean:async()=>value});
function fixture({enabled=true,count=0,fail=false}={}){
 const calls=[],queries=[],updates=[];const settings={findById(id){assert.equal(id,rid);return chain({aiEnabled:enabled})}};
 const products={find(filter){queries.push(filter);return chain([product])}};
 const categories={find(filter){assert.equal(filter.restaurantId,rid);return chain([{_id:cat,name:'Lanches'}])}};
 const usage={countDocuments:async()=>count,create:async row=>calls.push(['reserve',row]),updateOne:async(...args)=>updates.push(args)};
 const conversations={findOne:()=>chain({}),updateOne:async()=>({modifiedCount:1})};const messages={find:()=>chain([])};
 const checkout={create(){throw Error('Checkout must not run with pilot off')}};
 const svc=new WhatsappAiService(settings,products,categories,{}, {},{},conversations,messages,usage,checkout);
 const fetcher=async(url,opts)=>{const body=JSON.parse(opts.body);calls.push(['fetch',body]);if(fail)return new Response(JSON.stringify({error:{code:'invalid_request_error'}}),{status:400});return new Response(JSON.stringify({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify({intent:'SEARCH',productIds:[pid],items:[]})}]}],usage:{input_tokens:10,output_tokens:5}}),{status:200});};
 return {svc,calls,queries,updates,fetcher};
}
async function run(f,fn){const keys=['OPENAI_API_KEY','WHATSAPP_AI_MODEL','WHATSAPP_AI_ORDER_PILOT','WHATSAPP_AI_DAILY_CALLS'];const prior=keys.map(k=>process.env[k]);const fetch=global.fetch;Object.assign(process.env,{OPENAI_API_KEY:'fake-test-key',WHATSAPP_AI_MODEL:'gpt-6-luna',WHATSAPP_AI_ORDER_PILOT:'false',WHATSAPP_AI_DAILY_CALLS:'200'});global.fetch=f.fetcher;try{await fn();}finally{global.fetch=fetch;keys.forEach((k,i)=>prior[i]===undefined?delete process.env[k]:process.env[k]=prior[i]);}}
const respond=(f,text)=>f.svc.respond({_id:'d'.repeat(24),restaurantId:rid},{_id:'e'.repeat(24),key:'test-message',text},{},botData);
test('generic product request sends actual store products and returns real price',async()=>{const f=fixture();await run(f,async()=>{const reply=await respond(f,'quais produtos tem ?');assert.equal(reply.source,'AI');assert.match(reply.text,/Hambúrguer Bacon/);assert.match(reply.text,/22,00/);assert.equal(f.queries[0].restaurantId,rid);assert.equal(f.queries[0].available,true);assert.deepEqual(f.queries[0].categoryId,{$in:[cat]});assert.equal(f.queries[0].$or,undefined);assert.equal(JSON.parse(f.calls.find(c=>c[0]==='fetch')[1].input).products[0].id,pid);assert.equal(f.updates[0][1].$set.status,'OK');});});
test('OpenAI error uses catalog fallback and records unconfirmed usage',async()=>{const f=fixture({fail:true});await run(f,async()=>{const reply=await respond(f,'quais produtos tem?');assert.equal(reply.source,'FALLBACK');assert.match(reply.text,/Hambúrguer Bacon/);assert.equal(f.updates[0][1].$set.status,'UNCONFIRMED');});});
test('disabled AI never queries provider or products',async()=>{const f=fixture({enabled:false});await run(f,async()=>{assert.equal(await respond(f,'quais produtos tem?'),null);assert.equal(f.calls.length,0);assert.equal(f.queries.length,0);});});
test('fixed greeting never consumes provider',async()=>{const f=fixture();await run(f,async()=>{const reply=await respond(f,'Oi');assert.match(reply.text,/bem-vindo/i);assert.equal(f.calls.length,0);assert.equal(f.queries.length,0);});});
test('configured usage limit prevents a provider call but still shows catalog',async()=>{const f=fixture({count:200});await run(f,async()=>{const reply=await respond(f,'quais produtos tem?');assert.equal(reply.source,'FALLBACK');assert.match(reply.text,/Hambúrguer/);assert.equal(f.calls.length,0);});});
