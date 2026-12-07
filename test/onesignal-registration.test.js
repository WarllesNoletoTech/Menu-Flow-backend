const test=require('node:test'), assert=require('node:assert/strict');
const {NotificationsService}=require('../dist/notifications/notifications.service');
const user='0123456789abcdef01234567';
test('rotação da inscrição libera o índice do aparelho antes de gravar o novo ID', async()=>{
 const calls=[];let oldDevice=true;
 const model={updateMany:async(filter,update)=>{calls.push('release');assert.equal(filter.deviceId,'device');assert.deepEqual(update.$unset,{deviceId:1});assert.equal(update.$set.active,false);oldDevice=false;return {modifiedCount:1};},updateOne:async(filter,update)=>{calls.push('save');assert.equal(oldDevice,false);assert.equal(filter.subscriptionId,'new');assert.equal(update.$set.deviceId,'device');return {matchedCount:1};},countDocuments:async()=>1};
 const svc=new NotificationsService({},model,{},{},{});const res=await svc.saveOneSignalSubscription(user,'new','device');assert.deepEqual(calls,['release','save']);assert.equal(res.deviceCount,1);
});
test('inscrição repetida não cria duplicata se o upsert concorrente colidir',async()=>{
 let writes=0;const model={updateMany:async()=>{},updateOne:async(filter,change,opts)=>{writes++;if(writes===1){const e=new Error('duplicate');e.code=11000;throw e;}assert.equal(opts.upsert,false);return {matchedCount:1};},countDocuments:async()=>1};
 const svc=new NotificationsService({},model,{},{},{});assert.equal((await svc.saveOneSignalSubscription(user,'new','device')).ok,true);assert.equal(writes,2);
});
