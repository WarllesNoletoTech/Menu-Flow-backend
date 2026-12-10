const {test}=require('node:test');const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');
const uri=process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;
test('stock transaction, repeat, cancellation, tenant isolation and loyalty concurrent redemption', {skip:!uri}, async()=>{
 const mongoose=require('mongoose');const {Schema,Types}=mongoose;const {IngredientSchema,RecipeSchema,ExpenseSchema,CampaignSchema}=require('../dist/merchant-tools/merchant-tools.schemas');const {OperationsSettingsSchema,StockJournalSchema}=require('../dist/merchant-tools/merchant-operations.schemas');const {LoyaltyProgramSchema,LoyaltyAccountSchema}=require('../dist/merchant-tools/merchant-loyalty.schemas');const {MerchantOperationsService}=require('../dist/merchant-tools/merchant-operations.service');const {MerchantLoyaltyController}=require('../dist/merchant-tools/merchant-loyalty.controller');
 const db=await mongoose.createConnection(uri,{dbName:`menuflow_operations_test_${randomUUID().replaceAll('-','')}`,serverSelectionTimeoutMS:5000}).asPromise();
 try {
  const model=(name,schema)=>db.model(name,schema);
  const orders=model('Order',new Schema({restaurantId:Schema.Types.ObjectId,customerId:Schema.Types.ObjectId,customerName:String,status:String,completedAt:Date,orderNumber:String,items:Array,subtotalCents:Number,discountCents:Number}));
  const stores=model('Restaurant',new Schema({blocked:Boolean})),ingredients=model('Ingredient',IngredientSchema),recipes=model('Recipe',RecipeSchema),expenses=model('Expense',ExpenseSchema),settings=model('Settings',OperationsSettingsSchema),journals=model('Journal',StockJournalSchema),campaigns=model('Campaign',CampaignSchema),programs=model('Program',LoyaltyProgramSchema),accounts=model('Account',LoyaltyAccountSchema);
  await Promise.all(Object.values(db.models).map(m=>m.init()));
  const a=(await stores.create({blocked:false}))._id,b=(await stores.create({blocked:false}))._id,customerId=new Types.ObjectId(),productId=new Types.ObjectId();
  const req={user:{restaurantId:String(a),sub:String(new Types.ObjectId())}},other={user:{restaurantId:String(b),sub:String(new Types.ObjectId())}};
  const ingredient=await ingredients.create({restaurantId:a,name:'Farinha',unit:'g',quantity:100,minimum:10,packageQuantity:100,packageCostCents:200,movements:Array.from({length:10000},(_,i)=>({operationId:`legacy-stock-${i}`,delta:1,note:'Historico legado',actor:'SYSTEM',at:new Date(2026,0,1)}))});
  await recipes.create({restaurantId:a,productId,lines:[{ingredientId:ingredient._id,quantity:25}]});
  const svc=new MerchantOperationsService(db,orders,stores,ingredients,recipes,expenses,settings,journals,{notifyMerchantOperationalAlert:async()=>0},campaigns);
  const loyalty=new MerchantLoyaltyController(db,orders,programs,accounts);
  await svc.configure(a,{stockEnabled:true});await loyalty.create(req,{mode:'POINTS',rate:1,rewardDescription:'Recompensa de teste'});
  const order=await orders.create({restaurantId:a,customerId,customerName:'Teste',status:'COMPLETED',completedAt:new Date(),orderNumber:'TEST-1',items:[{productId,quantity:2}],subtotalCents:5000,discountCents:0});
  await svc.runStore(a);await svc.runStore(a);assert.equal((await ingredients.findById(ingredient._id)).quantity,50);assert.equal((await ingredients.findById(ingredient._id)).movements.length,10000);assert.equal(await db.model('MerchantStockMovement').countDocuments({restaurantId:a,ingredientId:ingredient._id}),1);assert.equal(await journals.countDocuments({restaurantId:a,state:'APPLIED'}),1);assert.equal((await svc.overview(b)).rows.length,0);
  const initial=await loyalty.list(req);assert.equal(initial.rows[0].balance,50);assert.equal((await loyalty.list(other)).rows.length,0);
  const results=await Promise.allSettled([loyalty.redeem(req,String(customerId),{amount:40,note:'resgate A',operationId:randomUUID()}),loyalty.redeem(req,String(customerId),{amount:40,note:'resgate B',operationId:randomUUID()})]);assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal((await loyalty.detail(req,String(customerId))).balance,10);
  await orders.updateOne({_id:order._id},{$set:{status:'CANCELLED'}});await svc.runStore(a);await svc.runStore(a);assert.equal((await ingredients.findById(ingredient._id)).quantity,100);assert.equal(await db.model('MerchantStockMovement').countDocuments({restaurantId:a,ingredientId:ingredient._id}),2);assert.equal(await journals.countDocuments({restaurantId:a,state:'REVERSED'}),1);assert.equal((await loyalty.detail(req,String(customerId))).balance,-40);
 }finally{await db.dropDatabase();await db.close();}
});
