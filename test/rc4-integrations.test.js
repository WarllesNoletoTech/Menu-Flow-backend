const test=require('node:test');const assert=require('node:assert/strict');
const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
const {NotificationsService}=require('../dist/notifications/notifications.service');
test('WhatsApp skips malformed elements without dropping the next valid status',async()=>{
 const updates=[];const svc=new WhatsappService({findOne:()=>({lean:async()=>({verifiedAt:new Date(),restaurantId:'A',wabaId:'waba'})})},{},{updateOne:async(...args)=>updates.push(args)},{},{},{});
 await svc.receive({object:'whatsapp_business_account',entry:[null,{id:'waba',changes:[null,{field:'messages',value:{metadata:{phone_number_id:'12345'},statuses:[null,{id:'valid',status:'delivered'}],messages:[null]}}]}]});
 assert.equal(updates.length,1);assert.equal(updates[0][0].restaurantId,'A');assert.equal(updates[0][0].metaId,'valid');
});
test('OneSignal applies deadline and rejects redirects without exposing response contents',async t=>{
 const saved=global.fetch;t.after(()=>{global.fetch=saved});
 const svc=new NotificationsService({},{},{},{},{});
 global.fetch=async(url,init)=>{assert.equal(url,'https://api.onesignal.com/notifications?c=push');assert.ok(init.signal instanceof AbortSignal);assert.equal(init.redirect,'error');return new Response(JSON.stringify({errors:['sensitive test detail']}),{status:503});};
 await assert.rejects(svc.sendOneSignalToSubscriptions(['sub'],{title:'t',body:'b',url:'/',tag:'t'}),{message:'OneSignal respondeu HTTP 503.'});
 await assert.rejects(svc.sendOneSignalToAliases(['alias'],{title:'t',body:'b',url:'/',tag:'t'}),{message:'OneSignal respondeu HTTP 503.'});
});
