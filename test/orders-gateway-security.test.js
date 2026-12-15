const test=require('node:test');const assert=require('node:assert/strict');
const {OrdersGateway}=require('../dist/orders/orders.gateway');
const {Role}=require('../dist/common/roles');
const uid='0123456789abcdef01234567',rid='abcdef0123456789abcdef01';
function client(){const rooms=[];const hooks={};return {rooms,handshake:{auth:{token:'token'},headers:{}},connected:true,once(e,cb){hooks[e]=cb},async join(room){rooms.push(room)},disconnect(){this.connected=false;hooks.disconnect?.()}};}
test('gateway não admite JWT sem expiração ou vínculo divergente',async()=>{
 const auth={profile:async()=>({id:uid,role:Role.RESTAURANT_ADMIN,restaurantId:rid})};
 for(const claim of [{sub:uid,role:Role.RESTAURANT_ADMIN,restaurantId:rid},{sub:uid,role:Role.RESTAURANT_ADMIN,restaurantId:uid,exp:Date.now()/1000+60}]){
  const c=client();await new OrdersGateway({verifyAsync:async()=>claim},auth).handleConnection(c);assert.equal(c.connected,false);assert.deepEqual(c.rooms,[]);
 }
});
test('gateway envia evento mínimo ao cliente e mantém conteúdo operacional',()=>{
 const events=[];const gateway=new OrdersGateway({},{});gateway.server={to:room=>({emit:(event,payload)=>events.push({room,event,payload})})};
 const order={_id:uid,status:'COMPLETED',internalFee:100};gateway.publishOrderUpdated(rid,uid,order);
 assert.deepEqual(events.map(e=>e.payload),[{},order,order,{}]);
 assert.deepEqual(events.map(e=>e.room),['orders:'+rid,'restaurant:'+rid,'role:SUPER_ADMIN','user:'+uid]);
});
test('gateway admite vínculo válido e remove monitor ao desconectar',async()=>{
 const c=client();const claim={sub:uid,role:Role.RESTAURANT_ADMIN,restaurantId:rid,exp:Date.now()/1000+60};
 const gateway=new OrdersGateway({verifyAsync:async()=>claim},{profile:async()=>({id:uid,role:claim.role,restaurantId:rid})});
 await gateway.handleConnection(c);assert.equal(c.connected,true);assert.deepEqual(c.rooms,[`user:${uid}`,`merchant:${rid}`,`restaurant:${rid}`]);c.disconnect();
});

test('iFood avisa apenas o lojista vinculado e o superadmin sem enviar o pedido por socket', async () => {
 const c = client(), events = [];
 const claim = { sub: uid, role: Role.EMPLOYEE, restaurantId: rid, exp: Date.now()/1000 + 60 };
 const gateway = new OrdersGateway({ verifyAsync: async () => claim },
   { profile: async () => ({ id: uid, role: claim.role, restaurantId: rid, permissions:["ORDERS_VIEW"] }) });
 await gateway.handleConnection(c);
 assert.deepEqual(c.rooms, [`user:${uid}`, `orders:${rid}`]);
 c.disconnect();
 gateway.server = { to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) };
 gateway.notifyIfoodChange(rid);
 assert.deepEqual(events, [
   { room: `merchant:${rid}`, event: 'order.updated', payload: {} },
   { room: 'role:SUPER_ADMIN', event: 'order.updated', payload: {} },
 ]);
});
