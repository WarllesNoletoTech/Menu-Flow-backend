const test = require('node:test');
const assert = require('node:assert/strict');
const {monitorSocketSession} = require('../dist/orders/socket-session');
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
test('conexão expirada é recusada imediatamente',()=>{
 let disconnected=0; monitorSocketSession(Date.now()-1,async()=>assert.fail(),()=>disconnected++); assert.equal(disconnected,1);
});
test('expiração encerra conexão mesmo com validação de banco pendente',async()=>{
 let disconnected=0; let release; const blocked = new Promise(resolve=>{release=resolve});
 const stop=monitorSocketSession(Date.now()+30,()=>blocked,()=>disconnected++,{intervalMs:5});
 await delay(70); release(); await delay(10); stop(); assert.equal(disconnected,1);
});
test('falha ao revalidar vínculo encerra conexão',async()=>{
 let disconnected=0; const stop=monitorSocketSession(Date.now()+1000,async()=>{throw Error('blocked')},()=>disconnected++,{intervalMs:5});
 await delay(40); stop(); assert.equal(disconnected,1);
});
test('cleanup impede validação posterior',async()=>{
 let validations=0; let disconnected=0; const stop=monitorSocketSession(Date.now()+20,async()=>{validations++},()=>disconnected++,{intervalMs:5});
 stop(); await delay(40); assert.equal(validations,0); assert.equal(disconnected,0);
});
test('não sobrepõe revalidações',async()=>{
 let validations=0,release; const blocked=new Promise(resolve=>{release=resolve});
 const stop=monitorSocketSession(Date.now()+1000,async()=>{validations++;await blocked},()=>assert.fail(),{intervalMs:5});
 await delay(35); assert.equal(validations,1); stop(); release(); await delay(10); assert.equal(validations,1);
});
