// Contract/regression tests: real orchestration, simulated database and model responses.
// They do not measure a real model's interpretation accuracy.
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const dist=process.env.MENUFLOW_AUDIT_DIST||path.join(__dirname,'../dist');
const {WhatsappAiService}=require(path.join(dist,'whatsapp/whatsapp-ai.service'));
const {runAgent}=require(path.join(dist,'whatsapp/whatsapp-agent'));
const {modelCatalogProduct,naturalName,addressAnswer}=require(path.join(dist,'whatsapp/whatsapp-ai.logic'));
const {commercialOptions}=require(path.join(dist,'whatsapp/whatsapp-commercial'));

const rid='a'.repeat(24),cid='b'.repeat(24),cat='c'.repeat(24),pid='d'.repeat(24),gid='e'.repeat(24);
const id=n=>n.toString(16).padStart(24,'0');
const chain=value=>({select(){return this;},sort(){return this;},limit(n){if(Array.isArray(value))value=value.slice(0,n);return this;},lean:async()=>structuredClone(value)});
const get=(obj,key)=>key.split('.').reduce((v,k)=>v?.[k],obj);
const equal=(a,b)=>a instanceof Date||b instanceof Date?new Date(a).getTime()===new Date(b).getTime():String(a)===String(b);
function matches(row,query){
 return Object.entries(query).every(([key,value])=>{
  if(key==='$or')return value.some(q=>matches(row,q));
  const actual=get(row,key);
  if(value&&typeof value==='object'&&!(value instanceof Date)){
   if('$exists' in value&&Boolean(actual!==undefined)!==value.$exists)return false;
   if('$ne' in value&&equal(actual,value.$ne))return false;
   if('$in' in value&&!value.$in.some(x=>x===null?actual==null:equal(x,actual)))return false;
   if('$gt' in value&&!(actual>value.$gt))return false;
   if('$gte' in value&&!(actual>=value.$gte))return false;
   return true;
  }
  return equal(actual,value);
 });
}
function put(row,key,value){const parts=key.split('.');let node=row;for(const k of parts.slice(0,-1))node=node[k]??=( {} );node[parts.at(-1)]=structuredClone(value);}
function unset(row,key){const parts=key.split('.');let node=row;for(const k of parts.slice(0,-1)){node=node?.[k];if(!node)return;}delete node[parts.at(-1)];}
const plainProduct={id:pid,name:'Suco natural',category:'Sucos',description:'',priceCents:1200,groups:[]};
const final=(intent,productIds=[],items=[])=>({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({intent,productIds,items,question:'',social:''})}]}],usage:{input_tokens:20,output_tokens:10}});
const tool=args=>({status:'completed',output:[{type:'function_call',name:'consultar_opcoes',arguments:JSON.stringify(args),call_id:'options_1'}]});
const step=data=>({data,usage:{inputTokens:20,outputTokens:10}});
function fixture({draft,guard=false,products=[plainProduct],sales=false,modelIntent='HUMAN'}={}){
 const state={_id:cid,restaurantId:rid,customerPhone:'5594999999999',sessionStartedAt:new Date(),human:false,optedOut:false,...(draft?{aiDraft:structuredClone(draft)}:{}),...(guard?{aiTurnOwner:'turn-owner',aiTurnExpiresAt:new Date(Date.now()+60000),automationRevision:0,aiStateRevision:0}:{})};
 const writes=[],queries=[],requests=[],usage=[];let orderCreates=0,checkoutCheck;
 const categories=[...new Set(products.map(p=>p.category))].map((name,i)=>({_id:i? id(i):cat,name}));
 const productDocs=products.map(p=>({_id:p.id,categoryId:categories.find(c=>c.name===p.category)._id,name:p.name,description:p.description,price:p.priceCents/100,addonGroups:p.groups.map(g=>({_id:g.id,name:g.name,min:g.min,max:g.max,required:g.min>0,pricingMode:g.mode,addons:g.addons.map(a=>({_id:a.id,name:a.name,priceCents:a.priceCents,price:a.priceCents/100}))}))}));
 const conversations={findOne:q=>chain(matches(state,q)?state:null),updateOne:async(q,u)=>{
  writes.push({q:structuredClone(q),u:structuredClone(u)});if(!matches(state,q))return {matchedCount:0,modifiedCount:0};
  for(const [k,v] of Object.entries(u.$set||{}))put(state,k,v);
  for(const k of Object.keys(u.$unset||{}))unset(state,k);
  for(const [k,v] of Object.entries(u.$inc||{}))put(state,k,(get(state,k)||0)+v);
  return {matchedCount:1,modifiedCount:1};
 }};
 const svc=new WhatsappAiService(
  {findById:()=>chain({aiEnabled:true,aiFeatures:{sales},aiBudget:{daily:500,monthly:500,conversation:50}})},
  {find:q=>{queries.push(q);assert.equal(q.restaurantId,rid);let rows=productDocs.filter(p=>q.$expr.$in[1].includes(String(p.categoryId)));if(q._id?.$in)rows=rows.filter(p=>q._id.$in.includes(p._id));if(q._id?.$nin)rows=rows.filter(p=>!q._id.$nin.includes(p._id));if(q.$or)rows=rows.filter(p=>q.$or.some(m=>m.name?.test(p.name)||m.description?.test(p.description)||m.$expr?.$in[1].includes(String(p.categoryId))||m['addonGroups.addons.name']&&p.addonGroups.some(g=>g.addons.some(a=>m['addonGroups.addons.name'].test(a.name)))));return chain(rows);}},
  {find:()=>chain(categories)},
  {find:()=>chain([{method:'PIX'},{method:'CASH'}]),exists:async()=>true},
  {find:()=>chain([])},
  {find:()=>chain([]),findOne:()=>chain(null)},conversations,
  {find:()=>chain([]),updateOne:async()=>({matchedCount:1,modifiedCount:1})},
  {countDocuments:async()=>usage.length,create:async row=>usage.push(row),updateOne:async()=>({matchedCount:1})},
  {quote:async(_rid,input)=>{const subtotalCents=input.items.reduce((s,i)=>s+(products.find(p=>p.id===i.productId)?.priceCents||0)*i.quantity,0);return {subtotalCents,totalCents:subtotalCents,developmentFeeCents:0,deliveryFeeCents:0,customerServiceFeeCents:0,discountCents:0};},create:async()=>{orderCreates++;return {orderNumber:'FIXTURE',totalCents:1200};}}
 );
 const store={name:'Loja de teste',open:true,city:'Redenção',state:'PA',establishmentType:'RESTAURANT'};
 const bot={name:store.name,open:true,menuUrl:'https://example.test/cardapio',openingHours:[],deliveryEnabled:true,pickupEnabled:true};
 const fetcher=async(_url,options)=>{requests.push(JSON.parse(options.body));return new Response(JSON.stringify(final(modelIntent)));};
 const activeCheck=guard?async()=>{
  if(state.aiTurnOwner!=='turn-owner'||state.human||state.optedOut||state.aiTurnExpiresAt<=new Date())throw Object.assign(new Error('superseded'),{name:'AiTurnSupersededError'});
 }:undefined;
 const context=()=>({...state,customerName:'Cliente Teste',aiAssertActive:activeCheck,...(checkoutCheck?{aiAssertCheckoutActive:async()=>{await activeCheck?.();await checkoutCheck();}}:{})});
 return {svc,state,writes,queries,requests,usage,fetcher,context,setCheckoutCheck:fn=>{checkoutCheck=fn;},get creates(){return orderCreates;},respond:text=>svc.respond(context(),{key:'fixture-message',text},store,bot)};
}
async function env(f,fn){const options={OPENAI_API_KEY:'test-only-no-external-network',WHATSAPP_AI_MODEL:'audit-test-model',WHATSAPP_AI_ORDER_PILOT:'true',WHATSAPP_AI_FIRST:'true',WHATSAPP_AI_UNIFIED:'true',WHATSAPP_AI_OPERATIONAL_AGENT:'true'};const old=Object.fromEntries(Object.keys(options).map(k=>[k,process.env[k]]));const fetcher=global.fetch;Object.assign(process.env,options);if(f)global.fetch=f.fetcher;try{return await fn();}finally{global.fetch=fetcher;for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}}
const cart=()=>({items:[{productId:pid,quantity:1,addons:[]}],fulfillment:'PICKUP',stage:'payment',updatedAt:Date.now(),suggestionDone:true});

for(const phrase of ['me transfere pra alguém que resolva isso','pode me passar para quem está atendendo agora?','preciso de uma pessoa para resolver um problema'])test('semantic handoff preserves active checkout: '+phrase,async()=>{
 const original=cart(),f=fixture({draft:original});await env(f,async()=>{const answer=await f.respond(phrase);assert.equal(answer.human,true);assert.deepEqual(f.state.aiDraft,original);assert.equal(f.creates,0);assert.equal(f.requests.length,1);assert.doesNotMatch(answer.text,/diga.*atendente|repita|repetir/i);});
});
for(const stage of ['name','address'])test('service request is not stored as '+stage,async()=>{
 const original={...cart(),stage,fulfillment:stage==='address'?'DELIVERY':'PICKUP'};const f=fixture({draft:original});await env(f,async()=>{const answer=await f.respond('me transfere pra alguém que resolva isso');assert.equal(answer.human,true);assert.deepEqual(f.state.aiDraft,original);assert.equal(f.creates,0);});
});
test('a model-only handoff for uncertainty does not end an active conversation',async()=>{const original=cart(),f=fixture({draft:original});await env(f,async()=>{const reply=await f.respond('não entendi a escolha');assert.equal(reply.human,undefined);assert.match(reply.text,/Posso ajudar/);assert.deepEqual(f.state.aiDraft,original);assert.equal(f.creates,0);});});
for(const phrase of ['me passa para alguém','consegue chamar uma pessoa','preciso falar com a equipe'])test('field parser leaves a service request to the interpreter: '+phrase,()=>{
 assert.equal(naturalName(phrase),null);assert.equal(addressAnswer('street',phrase),null);assert.equal(addressAnswer('neighborhood',phrase),null);
});
test('valid names and literal street names remain accepted',()=>{assert.equal(naturalName('Maria das Graças'),'Maria das Graças');assert.equal(naturalName('pode colocar no nome de José Silva'),'José Silva');assert.equal(addressAnswer('street','Rua das Acácias'),'Rua das Acácias');});

const large={...plainProduct,groups:Array.from({length:3},(_,g)=>({id:id(g+200),name:'Grupo '+g,min:0,max:4,mode:'SUM',addons:Array.from({length:40},(_,i)=>({id:id(g*40+i+1000),name:'Opção '+(g*40+i),priceCents:g*40+i}))}))};
const optionContext={products:[large],cart:[],pending:null,allowDiscovery:false,search:async()=>[]};
async function lookup(args){let answer;await runAgent('{}',optionContext,async(input,index)=>{if(!index)return step(tool(args));answer=JSON.parse(input.at(-1).output);return step(final('SEARCH',[pid]));});return answer;}
test('compact catalogue declares the omitted options instead of hiding them',()=>{const compact=modelCatalogProduct(large);assert.equal(compact.optionsTruncated,true);assert.deepEqual(compact.groups.map(g=>g.totalOptions),[40,40,40]);assert.equal(compact.groups.flatMap(g=>g.addons).length,12);});
test('option search reaches a real option omitted from the initial prompt',async()=>{const out=await lookup({produtoId:pid,grupoId:null,busca:'Opção 119',pagina:1});assert.equal(out.produtos[0].groups.flatMap(g=>g.addons)[0].id,id(1119));assert.equal(out.produtos[0].groups.flatMap(g=>g.addons)[0].priceCents,119);assert.equal(out.paginacao.totalOpcoes,1);assert.equal(out.produtos[0].optionsTruncated,true);});
test('all 120 real options are reachable through bounded pages without duplicates',async()=>{const ids=[];for(let page=1;page<=4;page++){const out=await lookup({produtoId:pid,grupoId:null,busca:null,pagina:page});const options=out.produtos[0].groups.flatMap(g=>g.addons);assert.equal(options.length,30);assert.ok(JSON.stringify(out).length<18000);assert.equal(out.paginacao.proximaPagina,page<4?page+1:null);ids.push(...options.map(a=>a.id));}assert.equal(ids.length,120);assert.equal(new Set(ids).size,120);});
test('option pagination does not disclose a foreign product or group',async()=>{const foreign=await lookup({produtoId:id(9999),grupoId:null,busca:null,pagina:1});assert.deepEqual(foreign.produtos,[]);assert.equal(foreign.erro,'produto_fora_do_contexto');const group=await lookup({produtoId:pid,grupoId:id(9999),busca:null,pagina:1});assert.deepEqual(group.produtos,[]);assert.equal(group.erro,'grupo_fora_do_contexto');});
for(const args of [{produtoId:pid,pagina:0},{produtoId:pid,pagina:1.5},{produtoId:pid,pagina:1001},{produtoId:pid,grupoId:'invalid'},{produtoId:pid,busca:'x'.repeat(161)},{produtoId:pid,restaurantId:rid}])test('reject malformed option lookup '+JSON.stringify(args).slice(0,75),async()=>{await assert.rejects(lookup(args),/invalid_tool_arguments/);});

test('stale worker cannot overwrite a newer draft revision',async()=>{const f=fixture({draft:cart(),guard:true}),stale=f.context(),before=structuredClone(f.state.aiDraft);f.state.aiStateRevision=1;await assert.rejects(f.svc.save(stale,{items:[]}),{name:'AiTurnSupersededError'});assert.deepEqual(f.state.aiDraft,before);assert.equal(f.state.aiStateRevision,1);});
test('successive saves by one owner advance the persistent revision',async()=>{const f=fixture({draft:cart(),guard:true}),context=f.context();await f.svc.save(context,{...cart(),items:[{productId:pid,quantity:2,addons:[]}]});await f.svc.save(context,{...cart(),items:[{productId:pid,quantity:3,addons:[]}]});assert.equal(f.state.aiStateRevision,2);assert.equal(context.aiStateRevision,2);assert.equal(f.state.aiDraft.items[0].quantity,3);});
test('returning worker cannot write after a human mode round trip',async()=>{const f=fixture({draft:cart(),guard:true}),stale=f.context(),before=structuredClone(f.state.aiDraft);f.state.automationRevision=2;await assert.rejects(f.svc.save(stale,{items:[]}),{name:'AiTurnSupersededError'});assert.deepEqual(f.state.aiDraft,before);});
test('expired owner cannot clear a draft or claim a confirmation',async()=>{const f=fixture({draft:cart(),guard:true}),context=f.context();f.state.aiTurnExpiresAt=new Date(Date.now()-1);await assert.rejects(f.svc.save(context,null),{name:'AiTurnSupersededError'});assert.ok(f.state.aiDraft);assert.equal(f.writes.length,0);});
test('lost ownership while model is running prevents tool lookup and draft effects',async()=>{let active=true,searches=0;await assert.rejects(runAgent('{}',{...optionContext,assertActive:async()=>{if(!active)throw Object.assign(new Error(),{name:'AiTurnSupersededError'});},search:async()=>{searches++;return [];}},async()=>{active=false;return step({status:'completed',output:[{type:'function_call',name:'consultar_cardapio',arguments:'{"busca":"suco"}',call_id:'search_1'}]});}),{name:'AiTurnSupersededError'});assert.equal(searches,0);});
test('guarded checkout still completes after consecutive state revisions',async()=>{const f=fixture({draft:cart(),guard:true});await env(f,async()=>{const review=await f.respond('pix');assert.match(review.text,/Confere seu pedido/);assert.equal(f.state.aiDraft.stage,'confirm');const confirmation=await f.respond('sim');assert.match(confirmation.text,/FIXTURE/);assert.equal(f.creates,1);assert.equal(f.state.aiDraft,undefined);assert.ok(f.state.aiStateRevision>=3);});});
test('ownership lost during quote validation prevents order creation',async()=>{const f=fixture({draft:cart(),guard:true});await env(f,async()=>{await f.respond('pix');const quote=f.svc.checkout.quote;f.svc.checkout.quote=async(...args)=>{const result=await quote(...args);f.state.aiTurnOwner='replacement-owner';return result;};await assert.rejects(f.respond('sim'),{name:'AiTurnSupersededError'});assert.equal(f.creates,0);assert.equal(f.state.aiDraft.pendingKey,undefined);assert.ok(f.state.aiDraft.quote);});});
test('a draft CAS conflict reaches the worker and cannot become a conventional fallback',async()=>{const f=fixture({draft:cart(),guard:true});const update=f.svc.conversations.updateOne;f.svc.conversations.updateOne=async(q,u)=>{if(q.aiStateRevision)f.state.aiStateRevision++;return update(q,u);};await env(f,async()=>{await assert.rejects(f.respond('pix'),{name:'AiTurnSupersededError'});assert.equal(f.creates,0);assert.equal(f.state.aiDraft.paymentMethod,undefined);});});
for(const boundary of ['before_claim','after_submitting'])test('new inbound message '+boundary+' defers confirmation without creating or locking the draft',async()=>{const f=fixture({draft:cart(),guard:true});await env(f,async()=>{await f.respond('pix');const originalItems=structuredClone(f.state.aiDraft.items);let checks=0;f.setCheckoutCheck(async()=>{if(++checks===(boundary==='before_claim'?1:2))throw Object.assign(new Error('new inbound message'),{name:'AiTurnSupersededError'});});await assert.rejects(f.respond('sim'),{name:'AiTurnSupersededError'});assert.equal(f.creates,0);assert.deepEqual(f.state.aiDraft.items,originalItems);assert.equal(f.state.aiDraft.pendingKey,undefined);assert.equal(f.state.aiDraft.pendingPhase,undefined);assert.ok(f.state.aiDraft.quote);f.setCheckoutCheck(undefined);await f.respond('sim');assert.equal(f.creates,1);});});
for(const boundary of ['before_claim','after_submitting'])test('a failed latest-message check '+boundary+' does not authorize a purchase',async()=>{const f=fixture({draft:cart(),guard:true});await env(f,async()=>{await f.respond('pix');let checks=0;f.setCheckoutCheck(async()=>{if(++checks===(boundary==='before_claim'?1:2))throw new Error('database unavailable');});const response=await f.respond('sim');assert.equal(f.creates,0);assert.ok(f.state.aiDraft.items.length);assert.equal(f.state.aiDraft.pendingKey,undefined);assert.equal(f.state.aiDraft.pendingPhase,undefined);assert.doesNotMatch(response?.text||'',/Pedido #FIXTURE|enviado à loja/);});});
test('an ownership loss after create was invoked keeps the uncertain submission for reconciliation',async()=>{const f=fixture({draft:cart(),guard:true});await env(f,async()=>{await f.respond('pix');const create=f.svc.checkout.create;f.svc.checkout.create=async(...args)=>{const order=await create(...args);f.state.aiTurnOwner='replacement-owner';return order;};await assert.rejects(f.respond('sim'),{name:'AiTurnSupersededError'});assert.equal(f.creates,1);assert.ok(f.state.aiDraft.pendingKey);assert.equal(f.state.aiDraft.pendingPhase,'SUBMITTING');});});
for(const pending of [false,true])test('natural privacy revocation preserves '+(pending?'an uncertain submitted order':'the current cart')+' while clearing reuse permission',async()=>{const key=`wa-ai:${cid}:DEADBEEF`;const original={...cart(),...(pending?{stage:'confirm',pendingKey:key,pendingPhase:'SUBMITTING',pendingStartedAt:new Date(),quote:{code:'DEADBEEF',pricing:{totalCents:1200,developmentFeeCents:0},fingerprint:'fixture',expires:Date.now()+60000}}:{})};const f=fixture({draft:original,guard:true});f.state.memoryAllowedAt=new Date(Date.now()-1000);f.state.aiTurnMemory={privateFixture:true};f.state.activeOrderKeys=[key];let orderReads=0;f.svc.orders.findOne=()=>{orderReads++;return chain(null);};await env(f,async()=>{const reply=await f.respond('Esquece meus dados e não usa meus pedidos antigos pra me recomendar nada.');assert.match(reply.text,/Não vou reutilizar seus pedidos e preferências anteriores/);assert.ok(f.state.memoryForgotAt instanceof Date);assert.equal(f.state.memoryAllowedAt,undefined);assert.equal(f.state.aiTurnMemory,undefined);assert.deepEqual(f.state.aiDraft,original);assert.deepEqual(f.state.activeOrderKeys,[key]);assert.equal(orderReads,0);assert.equal(f.creates,0);assert.equal(f.requests.length,0);});});

for(const [name,category] of [['Açaí 500 ml','Açaís'],['Sorvete de cupuaçu','Sorvetes'],['Espetinho de carne','Espetinhos'],['Pão artesanal','Padaria'],['Copo do chefe','Gelados']])test('budget consultation uses actual merchant catalogue: '+category,async()=>{
 const product={...plainProduct,name,category};assert.equal(commercialOptions([product],{kind:'budget',budgetCents:2000},[]).length,1);
 const f=fixture({products:[product],sales:true});await env(f,async()=>{const answer=await f.respond('o que tem até 20 reais?');assert.ok(answer.text.includes(name));assert.equal(f.requests.length,0);assert.equal(f.queries.length,1);assert.equal(f.creates,0);assert.equal(f.state.aiDraft,undefined);});
});
test('commercial catalogue retains excluded products and existing restricted-goods safeguards',()=>{const drink={...plainProduct,name:'Combo cerveja'};assert.equal(commercialOptions([drink],{kind:'budget',budgetCents:5000},[]).length,0);assert.equal(commercialOptions([plainProduct],{kind:'budget',budgetCents:5000},[pid]).length,0);});
