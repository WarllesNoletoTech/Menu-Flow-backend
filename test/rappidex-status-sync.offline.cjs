// Offline tests: actual transpiled integration class, database/gateway mocked.
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),ts=require('typescript');
const deco=()=>()=>{};class HttpError extends Error{};
const common={Injectable:deco,Logger:class{log(){}warn(){}},ConflictException:HttpError,NotFoundException:HttpError};
const file=path.resolve(__dirname,'../src/integrations/rappidex.service.ts');
const retryExports={};vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(path.dirname(file),'rappidex-retry.ts'),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText,{exports:retryExports,Date});
const exports2={};vm.runInNewContext(ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,experimentalDecorators:true}}).outputText,{exports:exports2,require:id=>({'./rappidex-retry':retryExports,'@nestjs/common':common,'@nestjs/mongoose':{InjectModel:deco},mongoose:{Types:{ObjectId:{isValid:x=>/^[a-f0-9]{24}$/.test(x)}}},'../common/schemas':{Order:class{},Restaurant:class{}}}[id]||{}),Date,console,Error,Promise});
const {RappidexIntegrationService}=exports2; const id='a'.repeat(24);
function fixture(fields={}){const events=[];const order={_id:id,restaurantId:'store',customerId:'customer',orderNumber:'Menu-0001',status:'READY',fulfillment:'DELIVERY',rappidexDeliveryId:'delivery',rappidexStatus:'AGUARDANDO_LIBERACAO',statusHistory:[],async save(){},toJSON(){return {...this}},...fields};const repo={findById:()=>Object.assign(Promise.resolve(order),{lean:async()=>({...order})}),updateOne:async(f,u)=>{const status=f.rappidexStatus;if(status&&(typeof status==='string'?status!==order.rappidexStatus:status.$nin?.includes(order.rappidexStatus)))return {matchedCount:0};Object.assign(order,u.$set);for(const [field, value] of Object.entries(u.$inc??{}))order[field]=(order[field]??0)+value;for(const field of Object.keys(u.$unset??{}))delete order[field];return {matchedCount:1}}};const svc=new RappidexIntegrationService(repo,{}, {}, {publishOrderUpdated:(...a)=>events.push(a)});const send=(status,t=0,extra={})=>svc.applyStatusUpdate({orderId:id,deliveryId:'delivery',status,eventId:`${status}-${t}`,updatedAt:new Date(1800000000000+t).toISOString(),...extra});return {order,svc,events,send};}
test('all delivery steps update the same order and publish to staff/customer scope',async()=>{const f=fixture();for(const [i,s] of ['PENDENTE','ACAMINHO','CHEGOU_ESTABELECIMENTO','COLETADO','CHEGOU_DESTINO','AGUARDANDO_CODIGO','FINALIZADO'].entries()){await f.send(s,i);assert.equal(f.order.rappidexStatus,s);assert.equal(f.events.at(-1)[0],'store');assert.equal(f.events.at(-1)[1],'customer');assert.equal(f.events.at(-1)[2].rappidexStatus,s);assert.equal(f.order.status,i===0?'READY':i===6?'COMPLETED':'OUT_FOR_DELIVERY');}assert.equal(f.order.statusHistory.filter(x=>x.status==='COMPLETED').length,1);assert.ok(f.order.completedAt);});
test('cancel is reflected in the order and clears release/cancel queue flags',async()=>{const f=fixture({rappidexReleaseRequested:true,rappidexCancelRequested:true});await f.send('CANCELADO',1);assert.equal(f.order.status,'CANCELLED');assert.equal(f.order.rappidexSyncStatus,'CANCELLED');assert.equal(f.order.rappidexReleaseRequested,false);assert.equal(f.order.rappidexCancelRequested,false);assert.equal(f.events.length,1);});
test('duplicates and out-of-order statuses do not undo completion',async()=>{const f=fixture();await f.send('COLETADO',1);assert.equal((await f.send('COLETADO',1)).duplicate,true);assert.equal((await f.send('ACAMINHO',0)).stale,true);await f.send('FINALIZADO',3);assert.equal((await f.send('CHEGOU_DESTINO',4)).stale,true);assert.equal(f.events.length,2);});
test('delivery identity and pickup are protected',async()=>{const f=fixture();await assert.rejects(f.send('ACAMINHO',1,{deliveryId:'other'}),/não corresponde/);const p=fixture({fulfillment:'PICKUP'});await assert.rejects(p.send('ACAMINHO'),/retirada/);});
test('release response cannot overwrite a newer callback',async()=>{const f=fixture();f.svc.requestDeliveryAction=async()=>{await f.send('COLETADO',10);return {found:true,delivery:{status:'PENDENTE'}}};await f.svc.requestRelease(id);assert.equal(f.order.rappidexStatus,'COLETADO');assert.equal(f.order.status,'OUT_FOR_DELIVERY');});
test('release response for a free delivery publishes updated status',async()=>{const f=fixture();f.svc.requestDeliveryAction=async()=>({found:true,delivery:{status:'PENDENTE'}});await f.svc.requestRelease(id);assert.equal(f.order.rappidexStatus,'PENDENTE');assert.equal(f.events.at(-1)[2].rappidexStatus,'PENDENTE');});
test('missing release is not falsely marked successful',async()=>{const f=fixture();f.svc.requestDeliveryAction=async()=>({found:false});await assert.rejects(f.svc.requestRelease(id),/não encontrada/);assert.equal(f.order.rappidexReleaseRequested,true);});

test('a cancelled order reconciles a delivery whose create request is still in flight', async () => {
  const { order, svc } = fixture({
    status: 'ACCEPTED', rappidexSyncRequested: true, rappidexSyncStatus: 'PENDING',
    rappidexDeliveryId: undefined, rappidexStatus: undefined,
  });
  svc.restaurants = { findById: () => ({ lean: async () => ({ name: 'Loja de teste' }) }) };
  const started = Promise.withResolvers();
  const creation = Promise.withResolvers();
  let calls = [];
  svc.request = async path => {
    calls.push(path);
    if (path.endsWith('/deliveries')) {
      started.resolve();
      return creation.promise;
    }
    if (path.endsWith(`/${id}/cancel`)) return { found: false };
    if (path.endsWith('/late-delivery/cancel')) return { cancelled: true, status: 'CANCELADO' };
    assert.fail(`Unexpected Rappidex call: ${path}`);
  };
  const syncing = svc.syncOrder(id);
  await started.promise;
  try {
    order.status = 'CANCELLED';
    await assert.rejects(svc.requestCancellation(id), /não foi encontrada/);
    assert.equal(order.rappidexCancelRequested, true);
    assert.equal(order.rappidexSyncStatus, 'CANCEL_PENDING');
  } finally {
    creation.resolve({ accepted: true, delivery: { id: 'late-delivery', status: 'AGUARDANDO_LIBERACAO' } });
    await syncing;
  }
  assert.equal(order.rappidexDeliveryId, 'late-delivery');
  assert.equal(order.rappidexSyncStatus, 'CANCELLED');
  assert.equal(order.rappidexCancelRequested, false);
  assert.deepEqual(calls.map(path => path.replace('/integrations/menuflow/deliveries', '')),
    ['', `/${id}/cancel`, '/late-delivery/cancel']);
});

test('cancel queue can find a delivery by order ID after the create response was lost', async () => {
  const { order, svc } = fixture({
    status: 'CANCELLED', rappidexDeliveryId: undefined, rappidexStatus: undefined,
    rappidexSyncStatus: 'FAILED', rappidexLastAttemptAt: new Date(),
  });
  svc.request = async path => {
    assert.ok(path.endsWith(`/${id}/cancel`));
    return { cancelled: true, status: 'CANCELADO' };
  };
  await svc.requestCancellation(id);
  assert.equal(order.rappidexSyncStatus, 'CANCELLED');
  assert.equal(order.rappidexCancelRequested, false);
});
