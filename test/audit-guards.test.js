const test=require('node:test');const assert=require('node:assert/strict');
const {JwtGuard}=require('../dist/auth/jwt.guard');const {OptionalJwtGuard}=require('../dist/auth/optional-jwt.guard');
const {Role}=require('../dist/common/roles');const {RappidexIntegrationService}=require('../dist/integrations/rappidex.service');const {WeeklyFeeService}=require('../dist/development-fee/weekly-fee.service');const {Types}=require('mongoose');
const rid=new Types.ObjectId(),uid=new Types.ObjectId();
function request(){const req={headers:{authorization:'Bearer test'}};return {req,ctx:{switchToHttp:()=>({getRequest:()=>req})}};}
test('JWT antigo não permite acesso a loja bloqueada e continua funcionando quando desbloqueada',async()=>{
 const payload={sub:String(uid),role:Role.RESTAURANT_ADMIN,restaurantId:String(rid)};
 let blocked=true;const guard=new JwtGuard({verifyAsync:async()=>payload},{findOne:()=>({select:()=>({lean:async()=>({restaurantId:rid})})})},{exists:async filter=>{assert.equal(filter.blocked,false);return !blocked;}});
 const {ctx,req}=request();await assert.rejects(guard.canActivate(ctx),{status:401});blocked=false;assert.equal(await guard.canActivate(ctx),true);assert.equal(req.user.restaurantId,String(rid));
});
test('JWT opcional de cliente excluído é recusado',async()=>{
 const guard=new OptionalJwtGuard({verifyAsync:async()=>({sub:String(uid),role:Role.CUSTOMER})},{exists:async filter=>{assert.equal(filter.deletedAt,null);return null;}});
 await assert.rejects(guard.canActivate(request().ctx),{status:401});
});
test('Rappidex não pode concluir pedido pendente sem vínculo nem persistir status desconhecido',async()=>{
 const order={_id:new Types.ObjectId(),restaurantId:rid,fulfillment:'DELIVERY',status:'PENDING',save:async()=>assert.fail('não deve persistir')};
 const service=new RappidexIntegrationService({findById:async()=>order},{},{},{});
 await assert.rejects(service.applyStatusUpdate({orderId:String(order._id),deliveryId:'delivery-1',status:'FINALIZADO'}),{status:409});
 order.status='ACCEPTED';await assert.rejects(service.applyStatusUpdate({orderId:String(order._id),deliveryId:'delivery-1',status:'INVALIDO'}),{status:409});
});
test('crédito de repasse exige referência e valor inteiro',async()=>{
 const service=new WeeklyFeeService({}, {}, {}, {}, {});
 await assert.rejects(service.settle(String(uid),String(uid),'',-100),{status:400});
 await assert.rejects(service.settle(String(uid),String(uid),'teste',1.5),{status:400});
});
test('Printer de loja bloqueada não pode reservar trabalhos',async()=>{
 const {PrinterService}=require('../dist/printer/printer.service');
 const service=new PrinterService({}, {findOne:()=>({lean:async()=>({restaurantId:rid})})}, {exists:async()=>false}, {}, {}, {}, {});
 await assert.rejects(service.claim('mfpr_test',{deviceId:'printer-1'}),{status:401});
});
test('retorno tardio de falha não reabre trabalho já impresso',async()=>{
 const {PrinterService}=require('../dist/printer/printer.service');
 const service=new PrinterService({findOne:async()=>({claimedBy:'printer-1',status:'PRINTED',attempts:1}),findOneAndUpdate:()=>assert.fail('não deve atualizar')}, {findOne:()=>({lean:async()=>({restaurantId:rid})})}, {exists:async()=>true}, {}, {}, {}, {});
 assert.deepEqual(await service.acknowledge('mfpr_test',String(uid),{deviceId:'printer-1',success:false}),{ok:true,status:'PRINTED'});
});

test('falha temporária de banco não invalida a sessão como credenciais inválidas',async()=>{
 const payload={sub:String(uid),role:Role.RESTAURANT_ADMIN,restaurantId:String(rid)};
 const guard=new JwtGuard({verifyAsync:async()=>payload},{findOne:()=>({select:()=>({lean:async()=>{throw Error('database unavailable')}})})},{exists:async()=>true});
 await assert.rejects(guard.canActivate(request().ctx),{status:503});
 const optional=new OptionalJwtGuard({verifyAsync:async()=>({sub:String(uid),role:Role.CUSTOMER})},{exists:async()=>{throw Error('database unavailable')}});
 await assert.rejects(optional.canActivate(request().ctx),{status:503});
});
test('guard consulta usuário e estabelecimento em paralelo sem cache de autorização',async()=>{
 const payload={sub:String(uid),role:Role.RESTAURANT_ADMIN,restaurantId:String(rid)};
 let release;let allowed=true;let reads=0;
 const wait=new Promise(resolve=>{release=resolve});
 const guard=new JwtGuard({verifyAsync:async()=>payload},{findOne:()=>({select:()=>({lean:async()=>{await wait;return {restaurantId:rid}}})})},{exists:async()=>{reads++;release();return allowed}});
 assert.equal(await guard.canActivate(request().ctx),true);
 allowed=false;await assert.rejects(guard.canActivate(request().ctx),{status:401});assert.equal(reads,2);
});
