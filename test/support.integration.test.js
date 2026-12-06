const test=require('node:test');const assert=require('node:assert/strict');const crypto=require('node:crypto');
// Integration requires a disposable MongoDB. Never point at production.
test('support: tenant isolation, validation, replies and admin-only status', {skip:!process.env.SUPPORT_TEST_MONGODB_URI},async()=>{
 const {Module,ValidationPipe}=require('@nestjs/common'),{NestFactory}=require('@nestjs/core'),{ConfigModule}=require('@nestjs/config'),{MongooseModule,getModelToken,getConnectionToken}=require('@nestjs/mongoose'),{JwtService}=require('@nestjs/jwt');
 const {SupportModule}=require('../dist/support/support.module');const {Restaurant,User}=require('../dist/common/schemas');
 process.env.JWT_SECRET='support-integration-test-only';class TestModule{};Module({imports:[ConfigModule.forRoot({isGlobal:true,ignoreEnvFile:true}),MongooseModule.forRoot(process.env.SUPPORT_TEST_MONGODB_URI,{dbName:'support_test_'+crypto.randomBytes(8).toString('hex')}),SupportModule]})(TestModule);
 const app=await NestFactory.create(TestModule,{logger:false});app.useGlobalPipes(new ValidationPipe({whitelist:true,forbidNonWhitelisted:true,transform:true}));await app.listen(0,'127.0.0.1');
 try{const base=(await app.getUrl())+'/support/tickets';const restaurants=app.get(getModelToken(Restaurant.name));const users=app.get(getModelToken(User.name));const a=await restaurants.create({name:'Teste A',slug:'teste-a'}),b=await restaurants.create({name:'Teste B',slug:'teste-b'});const actor=async(role,restaurantId)=>{const u=await users.create({email:crypto.randomUUID()+'@test.invalid',passwordHash:'not-used',name:'Test',role,...(restaurantId?{restaurantId}:{})});return app.get(JwtService).sign({sub:u.id,role,...(restaurantId?{restaurantId:String(restaurantId)}:{})});};const owner=await actor('RESTAURANT_ADMIN',a._id),other=await actor('RESTAURANT_ADMIN',b._id),admin=await actor('SUPER_ADMIN'),customer=await actor('CUSTOMER');
 const call=async(path,token,method='GET',body)=>{const res=await fetch(base+path,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});return{status:res.status,data:await res.json()};};
 const payload={subject:'Ajuda no WhatsApp',description:'Preciso de suporte para responder mensagens.',category:'WHATSAPP'};
 assert.equal((await call('',null)).status,401);assert.equal((await call('',customer)).status,403);assert.equal((await call('',owner,'POST',{...payload,restaurantId:String(b._id)})).status,400);
 const created=await call('',owner,'POST',payload);assert.equal(created.status,201);const id=created.data._id;
 assert.equal((await call('/'+id,other)).status,404);assert.equal((await call('',other)).data.total,0);assert.equal((await call('',admin)).data.total,1);
 assert.equal((await call('/'+id+'/status',owner,'PATCH',{status:'RESOLVED'})).status,403);assert.equal((await call('/'+id+'/replies',admin,'POST',{text:'Vamos ajudar.'})).status,201);assert.equal((await call('/'+id,owner)).data.replies.length,1);
 assert.equal((await call('/'+id+'/status',admin,'PATCH',{status:'RESOLVED'})).status,200);assert.equal((await call('/'+id+'/replies',owner,'POST',{text:'Novo texto'})).status,404);
 }finally{await app.get(getConnectionToken()).dropDatabase();await app.close();}
});
