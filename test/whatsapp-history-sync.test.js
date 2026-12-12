const test=require('node:test');const assert=require('node:assert/strict');
const {whatsappHistoryCursor,whatsappHistorySince}=require('../dist/whatsapp/whatsapp-history-sync');
test('history cursor overlaps writes and invalid dates get a full snapshot',()=>{
 const now=Date.parse('2026-12-12T17:00:00.000Z');
 assert.equal(whatsappHistoryCursor(now),'2026-12-12T16:59:58.000Z');
 assert.equal(whatsappHistorySince(whatsappHistoryCursor(now),now).toISOString(),'2026-12-12T16:59:58.000Z');
 for(const cursor of ['wrong','2026-99-99T00:00:00.000Z','2026-12-12T17:00:02.000Z','2026-12-12T16:57:00.000Z'])
  assert.equal(whatsappHistorySince(cursor,now),undefined);
});
const {Types}=require('mongoose');
const {WhatsappService}=require('../dist/whatsapp/whatsapp.service');
test('history returns status deltas without losing the ability to load a complete snapshot',async()=>{
 const rid='a'.repeat(24),cid='b'.repeat(24),conversation={_id:new Types.ObjectId(cid),restaurantId:new Types.ObjectId(rid),human:false,optedOut:false,lastIncomingAt:new Date()};
 const rows=[{_id:new Types.ObjectId('c'.repeat(24)),createdAt:new Date(Date.now()-10000),updatedAt:new Date(Date.now()-10000),status:'received',text:'Oi'},
             {_id:new Types.ObjectId('d'.repeat(24)),createdAt:new Date(Date.now()-500),updatedAt:new Date(Date.now()-500),status:'sent',text:'Ola'}];
 const queries=[];
 const messages={find(q){queries.push(q);let order={},limit=100;return {sort(value){order=value;return this;},limit(value){limit=value;return this;},async lean(){const subset=q.updatedAt?rows.filter(x=>x.updatedAt>=q.updatedAt.$gte):rows;const key=Object.keys(order)[0];return subset.slice().sort((a,b)=>+b[key]-+a[key]).slice(0,limit);}}}};
 const conversations={findOne:()=>({select:()=>({lean:async()=>conversation})})};
 const svc=new WhatsappService({},conversations,messages,{},{},{});
 const full=await svc.history(rid,cid);assert.equal(full.incremental,false);assert.equal(full.messages.length,2);
 const delta=await svc.history(rid,cid,undefined,full.cursor);
 assert.equal(delta.incremental,true);assert.equal(delta.messages.length,1);assert.equal(delta.messages[0].text,'Ola');
 assert.ok(queries.some(q=>q.updatedAt && q.updatedAt.$gte instanceof Date));
 const stale=await svc.history(rid,cid,undefined,'2020-01-01T00:00:00.000Z');
 assert.equal(stale.incremental,false);assert.equal(stale.messages.length,2);
});
