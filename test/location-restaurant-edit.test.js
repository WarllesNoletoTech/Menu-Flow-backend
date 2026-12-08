const test = require('node:test');
const assert = require('node:assert/strict');
const { RestaurantsService } = require('../dist/restaurants/restaurants.service');
const { LocationsService } = require('../dist/locations/locations.service');
const { Role } = require('../dist/common/roles');
const rid='a'.repeat(24),uid='b'.repeat(24);
function fixture(locations=new LocationsService()){
 let stored={_id:rid,name:'Loja',slug:'loja',state:'PA',city:'Redenção',orderWhatsapp:'5594999999999',establishmentType:'RESTAURANT'};
 let owner={_id:uid,name:'Lojista',role:Role.RESTAURANT_ADMIN,restaurantId:rid,active:true,email:'lojista@example.test'};
 const writes=[],ownerWrites=[];
 const chain=value=>({select(){return this},lean:async()=>({...value})});
 const restaurants={exists:async()=>true,findById:()=>chain(stored),findByIdAndUpdate:async(id,changes)=>{
   assert.equal(String(id),rid);writes.push(structuredClone(changes));Object.assign(stored,changes.$set||{});for(const key of Object.keys(changes.$unset||{}))delete stored[key];return {...stored,toObject:()=>({...stored})};
 },replaceOne:async()=>assert.fail('Unexpected rollback')};
 const users={findOne:async()=>owner,exists:async()=>false,findOneAndUpdate:(filter,changes)=>{
   assert.equal(String(filter.restaurantId),rid);ownerWrites.push(structuredClone(changes));Object.assign(owner,changes.$set);return chain(owner);
 }};
 const service=new RestaurantsService(restaurants,{},users,{},{},{},{},locations);
 return {service,writes,ownerWrites,get stored(){return stored},get owner(){return owner}};
}
test('merchant edits company data with no external lookup and keeps city',async()=>{
 const f=fixture({cities:async()=>assert.fail('Unchanged location should not be fetched')});
 await f.service.update(rid,{state:'PA',city:'Redenção',description:'Nova descrição'},Role.RESTAURANT_ADMIN);
 assert.equal(f.stored.city,'Redenção');assert.deepEqual(f.writes,[{$set:{description:'Nova descrição'}}]);
});
test('admin edits establishment and linked owner while city remains unchanged',async()=>{
 const f=fixture({cities:async()=>assert.fail('Unchanged location should not be fetched')});
 await f.service.updateWithOwner(rid,{state:'PA',city:'Redenção',description:'Atualizado'},{userId:uid,name:'Novo nome'});
 assert.equal(f.stored.city,'Redenção');assert.equal(f.owner.name,'Novo nome');assert.equal(f.ownerWrites.length,1);
 assert.deepEqual(f.writes,[{$set:{description:'Atualizado'}}]);
});
test('merchant and admin cannot save city outside selected UF',async()=>{
 const f=fixture();
 await assert.rejects(f.service.update(rid,{city:'São Paulo'},Role.RESTAURANT_ADMIN),/não pertence/);
 await assert.rejects(f.service.updateWithOwner(rid,{state:'PA',city:'São Paulo'}),/não pertence/);
 assert.equal(f.writes.length,0);
});
test('city change uses local validated spelling, and explicitly clearing order WhatsApp unsets it',async()=>{
 const f=fixture();
 await f.service.updateWithOwner(rid,{state:'PA',city:'conceicao do araguaia',orderWhatsapp:''});
 assert.equal(f.stored.city,'Conceição do Araguaia');assert.equal(f.stored.orderWhatsapp,undefined);
 assert.deepEqual(f.writes[0],{$set:{state:'PA',city:'Conceição do Araguaia'},$unset:{orderWhatsapp:1}});
});
test('omitting the order WhatsApp field does not erase it',async()=>{
 const f=fixture();await f.service.update(rid,{description:'Nova'},Role.RESTAURANT_ADMIN);assert.equal(f.stored.orderWhatsapp,'5594999999999');
});
