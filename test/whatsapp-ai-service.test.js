// Legacy routing regression: the RC3 AI-first route has dedicated tests.
process.env.WHATSAPP_AI_FIRST='false';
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
test('generic product request sends actual store products and returns real price',async()=>{const f=fixture();await run(f,async()=>{const reply=await respond(f,'quais produtos tem ?');assert.equal(reply.source,'AI');assert.match(reply.text,/Hambúrguer Bacon/);assert.match(reply.text,/22,00/);assert.equal(f.queries[0].restaurantId,rid);assert.equal(f.queries[0].available,true);assert.deepEqual(f.queries[0].$expr,{$in:[{$convert:{input:'$categoryId',to:'string',onError:'',onNull:''}},[cat]]});assert.equal(f.queries[0].$or,undefined);assert.equal(JSON.parse(f.calls.find(c=>c[0]==='fetch')[1].input).products[0].id,pid);assert.equal(f.updates[0][1].$set.status,'OK');});});
test('OpenAI error uses catalog fallback and records unconfirmed usage',async()=>{const f=fixture({fail:true});await run(f,async()=>{const reply=await respond(f,'quais produtos tem?');assert.equal(reply.source,'FALLBACK');assert.match(reply.text,/Hambúrguer Bacon/);assert.equal(f.updates[0][1].$set.status,'UNCONFIRMED');});});
test('disabled AI never queries provider or products',async()=>{const f=fixture({enabled:false});await run(f,async()=>{assert.equal(await respond(f,'quais produtos tem?'),null);assert.equal(f.calls.length,0);assert.equal(f.queries.length,0);});});
test('fixed greeting never consumes provider',async()=>{const f=fixture();await run(f,async()=>{const reply=await respond(f,'Oi');assert.match(reply.text,/IA de atendimento/);assert.match(reply.text,/https:\/\/example.test\/loja/);assert.equal(f.calls.length,0);assert.equal(f.queries.length,0);});});
test('configured usage limit prevents a provider call but still shows catalog',async()=>{const f=fixture({count:200});await run(f,async()=>{const reply=await respond(f,'quais produtos tem?');assert.equal(reply.source,'FALLBACK');assert.match(reply.text,/Hambúrguer/);assert.equal(f.calls.length,0);});});

function diagnosticFixture(intent){const f=fixture();f.fetcher=async(url,opts)=>{const data=JSON.parse(JSON.parse(opts.body).input);assert.equal(data.request,'Quanto custa o Hambúrguer teste?');assert.equal(data.products.length,2);return new Response(JSON.stringify({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(intent)}]}],usage:{input_tokens:10,output_tokens:5}}),{status:200});};return f;}
test('diagnostic verifies explicit price question and selected product',async()=>{const f=diagnosticFixture({intent:'SEARCH',productIds:['000000000000000000000001'],items:[]});await run(f,async()=>{const d=await f.svc.diagnose();assert.equal(d.ok,true);assert.equal(d.structuredResponse,true);assert.equal(d.productMatched,true);assert.equal(d.inputTokens,10);});});
test('diagnostic distinguishes valid structured response from wrong intent',async()=>{const f=diagnosticFixture({intent:'MENU',productIds:[],items:[]});await run(f,async()=>{const d=await f.svc.diagnose();assert.equal(d.ok,false);assert.equal(d.structuredResponse,true);assert.equal(d.intent,'MENU');assert.equal(d.expectedIntent,'SEARCH');assert.equal(d.code,'unexpected_test_intent');assert.equal(d.outputTokens,5);});});
test('diagnostic rejects wrong product and HTTP failure separately',async()=>{const f=diagnosticFixture({intent:'SEARCH',productIds:['000000000000000000000002'],items:[]});await run(f,async()=>{const d=await f.svc.diagnose();assert.equal(d.ok,false);assert.equal(d.structuredResponse,true);assert.equal(d.productMatched,false);});const failing=fixture({fail:true});await run(failing,async()=>{const d=await failing.svc.diagnose();assert.equal(d.ok,false);assert.equal(d.structuredResponse,false);assert.equal(d.http,400);});});

test('pizza request never selects esfiha with same flavor, and size clarification stays short',async()=>{
 const pizzaCat='1'.repeat(24),esfihaCat='2'.repeat(24),medium='3'.repeat(24),large='4'.repeat(24),esfiha='5'.repeat(24),gid='6'.repeat(24),aid='7'.repeat(24);
 const group={_id:gid,name:'Sabores',required:true,min:1,max:2,pricingMode:'MAX',addons:[{_id:aid,name:'Calabresa',price:0,priceCents:0},...Array.from({length:12},(_,i)=>({_id:(i+8).toString(16).padStart(24,'0'),name:'Sabor '+i,price:0,priceCents:0}))]};
 const docs=[{_id:esfiha,categoryId:esfihaCat,name:'Calabresa',description:'Esfiha',price:10,addonGroups:[]},{_id:medium,categoryId:pizzaCat,name:'Monte sua Pizza - Média',description:'8 fatias',price:60,addonGroups:[group]},{_id:large,categoryId:pizzaCat,name:'Monte sua Pizza - Grande',description:'10 fatias',price:70,addonGroups:[group]}];
 let draft;const calls=[];let intent={intent:'CART',productIds:[esfiha],items:[{productId:esfiha,quantity:1,addons:[],observation:''}]};
 const products={find(filter){let rows=docs.filter(p=>filter.$expr.$in[1].includes(String(p.categoryId)));if(filter._id?.$in)rows=rows.filter(p=>filter._id.$in.includes(p._id));if(filter._id?.$nin)rows=rows.filter(p=>!filter._id.$nin.includes(p._id));return chain(rows);}};
 const categories={find:()=>chain([{_id:pizzaCat,name:'Pizzas'},{_id:esfihaCat,name:'Esfihas'}])};
 const conversations={findOne:()=>chain({aiDraft:draft}),updateOne:async(_,update)=>{if(update.$set?.aiDraft)draft=structuredClone(update.$set.aiDraft);if(update.$unset?.aiDraft)draft=undefined;return {modifiedCount:1}}};
 const svc=new WhatsappAiService({findById:()=>chain({aiEnabled:true})},products,categories,{}, {},{},conversations,{}, {countDocuments:async()=>0,create:async()=>{},updateOne:async()=>{}},{});
 const f={fetcher:async(url,opts)=>{calls.push(JSON.parse(JSON.parse(opts.body).input));return new Response(JSON.stringify({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(intent)}]}],usage:{input_tokens:10,output_tokens:5}}));}};
 await run(f,async()=>{process.env.WHATSAPP_AI_ORDER_PILOT='true';const ask=async(text)=>svc.respond({_id:'d'.repeat(24),restaurantId:rid},{key:'m'+calls.length,text},{},botData);
 const r=await ask('pizza calabresa');assert.match(r.text,/Média/);assert.match(r.text,/Grande/);assert.doesNotMatch(r.text,/R\$\s*10,00|Esfiha/);assert.ok(r.text.length<400);assert.equal(draft.items.length,0);
 intent={intent:'ASK',productIds:[medium],items:[]};const sized=await ask('média');assert.match(sized.text,/Qual sabor/);assert.match(sized.text,/Há mais sabores/);assert.doesNotMatch(sized.text,/Sabor 9/);assert.doesNotMatch(sized.text,/Grande/);assert.ok(sized.text.length<400);assert.match(calls.at(-1).recent[0],/pizza calabresa/);
 intent={intent:'CART',productIds:[medium],items:[{productId:medium,quantity:1,addons:[{groupId:gid,addonId:aid}],observation:''}]};const cart=await ask('calabresa');assert.match(cart.text,/entrega ou retirada/);assert.equal(draft.items[0].productId,medium);assert.equal(draft.items[0].addons[0].addonId,aid);
 });
});

// Same service and safety checks used for any merchant category, with a deliberately wrong model response.
test('all pizza sizes are shown, G selects only Grande, and follow-up flavor cannot switch to Gigante',async()=>{
 const pizzaCat='1'.repeat(24),groupId='6'.repeat(24),addonId='7'.repeat(24);
 const docs=['Média','Pequena','Gigante','Grande'].map((name,i)=>({_id:String(i+2).repeat(24),categoryId:pizzaCat,name:'Monte sua Pizza - '+name,description:'',price:45+i*10,addonGroups:[{_id:groupId,name:'Sabores',required:true,min:1,max:2,pricingMode:'MAX',addons:[{_id:addonId,name:'Calabresa',price:0}]}]}));
 const large=docs[3]._id, giant=docs[2]._id;let draft;const calls=[];let intent={intent:'ASK',productIds:docs.slice(0,3).map(x=>x._id),items:[]};
 const products={find(filter){let rows=docs.filter(p=>filter.$expr.$in[1].includes(String(p.categoryId)));if(filter._id?.$in)rows=rows.filter(p=>filter._id.$in.includes(p._id));if(filter._id?.$nin)rows=rows.filter(p=>!filter._id.$nin.includes(p._id));return chain(rows);}};
 const conversations={findOne:()=>chain({aiDraft:draft}),updateOne:async(_,u)=>{if(u.$set?.aiDraft)draft=structuredClone(u.$set.aiDraft);return {modifiedCount:1}}};
 const svc=new WhatsappAiService({findById:()=>chain({aiEnabled:true})},products,{find:()=>chain([{_id:pizzaCat,name:'Pizzas'}])},{},{},{},conversations,{}, {countDocuments:async()=>0,create:async()=>{},updateOne:async()=>{}},{});
 const f={fetcher:async(url,opts)=>{calls.push(JSON.parse(JSON.parse(opts.body).input));return new Response(JSON.stringify({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(intent)}]}],usage:{input_tokens:10,output_tokens:5}}));}};
 await run(f,async()=>{process.env.WHATSAPP_AI_ORDER_PILOT='true';const ask=text=>svc.respond({_id:'d'.repeat(24),restaurantId:rid},{key:'m'+calls.length,text},{},botData);
 let r=await ask('quero uma pizza');assert.match(r.text,/Grande/);assert.match(r.text,/Gigante/);assert.equal(draft.candidateIds.length,4);
 intent={intent:'CART',productIds:[giant],items:[{productId:giant,quantity:1,addons:[{groupId,addonId}],observation:''}]};
 r=await ask('g');assert.match(r.text,/Grande/);assert.doesNotMatch(r.text,/Gigante/);assert.deepEqual(calls.at(-1).products.map(x=>x.id),[large]);assert.equal(draft.items.length,0);assert.equal(draft.pendingVariant,'g');
 const callsBeforeFlavor=calls.length;r=await ask('calabresa');assert.equal(calls.length,callsBeforeFlavor);assert.match(r.text,/entrega ou retirada/);assert.equal(draft.items.length,1);assert.equal(draft.items[0].productId,large);assert.notEqual(draft.items[0].productId,giant);assert.deepEqual(draft.items[0].addons,[{groupId,addonId}]);
 });
});
test('non-food size variants and drink volume constrain model candidates',async()=>{
 const runScenario=async(category,names,query,selection)=>{const cat='1'.repeat(24);const docs=names.map((name,i)=>({_id:String(i+2).repeat(24),categoryId:cat,name,description:'',price:20+i,addonGroups:[]}));let draft;const calls=[];let selected=false;
 const products={find(filter){let rows=docs.filter(p=>filter.$expr.$in[1].includes(String(p.categoryId)));if(filter._id?.$in)rows=rows.filter(p=>filter._id.$in.includes(p._id));if(filter._id?.$nin)rows=rows.filter(p=>!filter._id.$nin.includes(p._id));return chain(rows);}};
 const conversations={findOne:()=>chain({aiDraft:draft}),updateOne:async(_,u)=>{if(u.$set?.aiDraft)draft=structuredClone(u.$set.aiDraft);return {modifiedCount:1}}};
 const svc=new WhatsappAiService({findById:()=>chain({aiEnabled:true})},products,{find:()=>chain([{_id:cat,name:category}])},{},{},{},conversations,{}, {countDocuments:async()=>0,create:async()=>{},updateOne:async()=>{}},{});
 const f={fetcher:async(url,opts)=>{calls.push(JSON.parse(JSON.parse(opts.body).input));return new Response(JSON.stringify({status:'completed',output:[{content:[{type:'output_text',text:JSON.stringify(selected?{intent:'CART',productIds:[docs[1]._id],items:[{productId:docs[1]._id,quantity:1,addons:[],observation:''}]}:{intent:'ASK',productIds:docs.map(p=>p._id),items:[]})}]}]}));}};
 await run(f,async()=>{process.env.WHATSAPP_AI_ORDER_PILOT='true';const ask=text=>svc.respond({_id:'d'.repeat(24),restaurantId:rid},{key:'m'+calls.length,text},{},botData);await ask(query);selected=true;const r=await ask(selection);assert.deepEqual(calls.at(-1).products.map(p=>p.id),[docs[1]._id]);assert.equal(draft.items[0].productId,docs[1]._id);assert.match(r.text,/entrega ou retirada/);});};
 await runScenario('Camisetas',['Camiseta M','Camiseta G'],'quero uma camiseta','g');await runScenario('Refrigerantes',['Coca-Cola 350ml','Coca-Cola 2L'],'quero uma coca','2 litros');
});

test('linked orders accepts only string keys scoped to the current conversation and preserves missing status',async()=>{
 const f=fixture(), cid='d'.repeat(24), prefix=`wa-ai:${cid}:`, key=prefix+'first', missing=prefix+'missing';
 f.svc.orders={find(filter){assert.deepEqual(filter,{restaurantId:rid,checkoutSource:'AI',idempotencyKey:{$in:[key,missing]}});return chain([{idempotencyKey:key,status:'READY'}]);}};
 assert.deepEqual(await f.svc.linkedOrders({_id:cid,restaurantId:rid,activeOrderKeys:[key,17,null,'wa-ai:other:first',missing]}),['READY','UNKNOWN']);
});
