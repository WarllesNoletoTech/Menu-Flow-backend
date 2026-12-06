const test = require('node:test');
const assert = require('node:assert/strict');
const { verifySignupToken, verifySignupAssets, activateSignup, SignupError } = require('../dist/whatsapp/whatsapp.signup');
const input = {code:'code-from-meta',wabaId:'123456',phoneNumberId:'654321',pin:'123456'};
const mock = (fn) => { const calls=[];return {calls, graph: async (path,token,body)=>{calls.push({path,token,body});return fn(path,body);}};};
const scopes=['whatsapp_business_management','whatsapp_business_messaging'];
test('token must belong to this app, be valid and grant both WhatsApp scopes',()=>{
 const valid={app_id:'12345',is_valid:true,scopes};assert.doesNotThrow(()=>verifySignupToken(valid,'12345'));
 for(const data of [null,{...valid,is_valid:false},{...valid,app_id:'98765'},{...valid,scopes:[scopes[0]]}])assert.throws(()=>verifySignupToken(data,'12345'),SignupError);
});
test('verify exact membership and coexistence from Graph, not browser flags',async()=>{
 const m=mock(path=>path.includes('/phone_numbers')?{data:[{id:input.phoneNumberId}]}:{id:input.phoneNumberId,display_phone_number:'+5511999999999',is_on_biz_app:true,platform_type:'CLOUD_API'});
 assert.deepEqual(await verifySignupAssets(input,'token',m.graph),{displayPhone:'+5511999999999',coexistence:true});assert.equal(m.calls.length,2);
});
test('reject phone from another account before fetching phone details',async()=>{
 const m=mock(()=>({data:[{id:'999999'}]}));await assert.rejects(verifySignupAssets(input,'token',m.graph),SignupError);assert.equal(m.calls.length,1);
});
test('pagination uses only the cursor, never a remote URL',async()=>{
 const m=mock(path=>path.includes('after=')?{data:[{id:input.phoneNumberId}]}:path.includes('/phone_numbers')?{data:[],paging:{next:'https://malicious.invalid/',cursors:{after:'a&b'}}}:{id:input.phoneNumberId,display_phone_number:'123',is_on_biz_app:false});
 assert.equal((await verifySignupAssets(input,'token',m.graph)).coexistence,false);assert.match(m.calls[1].path,/after=a%26b$/);
});
test('reject unconfirmed coexistence, missing flags and mismatched phone IDs',async()=>{
 for(const phone of [{id:input.phoneNumberId,display_phone_number:'123',is_on_biz_app:true,platform_type:'ON_PREMISE'},{id:input.phoneNumberId,display_phone_number:'123'},{id:'987654',display_phone_number:'123',is_on_biz_app:false}]){
 const m=mock(path=>path.includes('/phone_numbers')?{data:[{id:input.phoneNumberId}]}:phone);await assert.rejects(verifySignupAssets(input,'token',m.graph),SignupError);}
});
test('standard onboarding registers exactly once and subscribes WABA',async()=>{
 const m=mock(()=>({success:true}));await activateSignup(input,'token',m.graph,false);assert.deepEqual(m.calls,[{path:'654321/register',token:'token',body:{messaging_product:'whatsapp',pin:'123456'}},{path:'123456/subscribed_apps',token:'token',body:{}}]);
});
test('coexistence never calls register and does not need a PIN',async()=>{
 const m=mock(()=>({success:true}));await activateSignup({...input,pin:undefined},'token',m.graph,true);assert.deepEqual(m.calls.map(c=>c.path),['123456/subscribed_apps']);
});
test('existing verified connection renews subscription without resetting PIN',async()=>{
 const m=mock(()=>({success:true}));await activateSignup({...input,pin:undefined},'token',m.graph,false,true);assert.deepEqual(m.calls.map(c=>c.path),['123456/subscribed_apps']);
});
test('missing PIN and failed registration do not subscribe',async()=>{
 const m=mock(()=>({success:false}));await assert.rejects(activateSignup({...input,pin:undefined},'token',m.graph,false),SignupError);assert.equal(m.calls.length,0);await assert.rejects(activateSignup(input,'token',m.graph,false),SignupError);assert.equal(m.calls.length,1);
});
test('failed subscription cannot mark onboarding as successful',async()=>{
 const m=mock(()=>({success:false}));await assert.rejects(activateSignup(input,'token',m.graph,true),SignupError);
});
