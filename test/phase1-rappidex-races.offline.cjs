const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
// Real TypeScript services with deterministic in-memory Mongo predicates.
// Database concurrency is also covered by phase1-rappidex.integration.test.js.
const root = path.resolve(__dirname, '../..');
const ts = require(path.join(root, 'node_modules/typescript'));
const noop=()=>()=>{};
class ConflictException extends Error {}
class ObjectId {constructor(value){this.value=String(value)} toString(){return this.value} toHexString(){return this.value} static isValid(v){return /^[a-f\d]{24}$/i.test(String(v))}}
const common=new Proxy({Injectable:noop,Logger:class{log(){}warn(){}},ConflictException,BadRequestException:class extends Error{},ForbiddenException:class extends Error{},NotFoundException:class extends Error{}},{get:(value,key)=>value[key]??noop});
const schemas=new Proxy({}, {get:(value,key)=>value[key]??(value[key]=class{})});
function moduleFile(relative, extra={}) {
 const exports={};const file=path.join(root,'Menu-Flow-backend/src',relative);
 const output=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,experimentalDecorators:true}}).outputText;
 vm.runInThisContext(`(function(exports,require){${output}\n})`,{filename:file})(exports,id=>({'@nestjs/common':common,'@nestjs/mongoose':{InjectModel:noop},mongoose:{Types:{ObjectId}},'../common/schemas':schemas,...extra}[id]||{}));
 return exports;
}
const retry=moduleFile('integrations/rappidex-retry.ts');
const { RappidexIntegrationService }=moduleFile('integrations/rappidex.service.ts',{'./rappidex-retry':retry});
const id='a'.repeat(24);
function eq(a,b){return a==null&&b==null||a instanceof Date&&b instanceof Date&&+a===+b||a!=null&&b!=null&&String(a)===String(b)}
function match(row,filter){return Object.entries(filter).every(([k,v])=>{
 if(k==='$or')return v.some(f=>match(row,f));if(k==='$and')return v.every(f=>match(row,f));
 const actual=row[k]; if(v&&typeof v==='object'&&!(v instanceof Date)&&!(v instanceof ObjectId))return Object.entries(v).every(([op,x])=>op==='$in'?x.some(b=>eq(actual,b)):op==='$nin'?!x.some(b=>eq(actual,b)):op==='$ne'?!eq(actual,x):op==='$exists'?(actual!==undefined)===x:op==='$lte'?actual!=null&&actual<=x:op==='$lt'?actual!=null&&actual<x:false);
 return eq(actual,v);
});}
function fixture(extra={}){
 const state={_id:id,restaurantId:'b'.repeat(24),customerId:'c'.repeat(24),status:'READY',fulfillment:'DELIVERY',rappidexDeliveryId:'remote-1',rappidexStatus:'AGUARDANDO_LIBERACAO',rappidexSyncStatus:'SYNCED',rappidexSyncRequested:false,statusHistory:[],__v:0,...extra};
 function snapshot(){return {...state,statusHistory:[...state.statusHistory]}}
 const repo={
  findById:()=>{const document=snapshot(); document.save=async()=>{Object.assign(state,document);delete state.save;delete state.toJSON;};document.toJSON=()=>snapshot();return Object.assign(Promise.resolve(document),{lean:async()=>snapshot()})},
  updateOne:async(f,u)=>{if(!match(state,f))return {matchedCount:0};Object.assign(state,u.$set);for(const[k,v]of Object.entries(u.$inc||{}))state[k]=(state[k]||0)+v;for(const k of Object.keys(u.$unset||{}))delete state[k];return{matchedCount:1}},
 };
 const published=[]; const svc=new RappidexIntegrationService(repo,{findById:()=>({lean:async()=>({name:'Test'})})},{},{publishOrderUpdated:(...args)=>published.push(args)});
 return {state,svc,published};
}
function deferred(){let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}}

const { OrdersService } = moduleFile('orders/orders.service.ts');

test('late locked cancellation cannot regress a completed webhook, including duplicate delivery', async () => {
  const { svc, state } = fixture();
  const event = { orderId: id, deliveryId: 'remote-1', status: 'FINALIZADO', eventId: 'finished-1', updatedAt: new Date().toISOString() };
  svc.requestDeliveryAction = async () => {
    await svc.applyStatusUpdate(event);
    return { locked: true, status: 'ACAMINHO' };
  };
  await assert.rejects(svc.requestCancellation(id, false), ConflictException);
  assert.equal(state.status, 'COMPLETED');
  assert.equal(state.rappidexStatus, 'FINALIZADO');
  assert.equal(state.rappidexCancelRequested, false);
  assert.equal((await svc.applyStatusUpdate(event)).duplicate, true);
  assert.equal(state.rappidexStatus, 'FINALIZADO');
});

test('late locked cancellation cannot regress a collected webhook', async () => {
  const { svc, state } = fixture();
  svc.requestDeliveryAction = async () => {
    await svc.applyStatusUpdate({ orderId: id, deliveryId: 'remote-1', status: 'COLETADO', eventId: 'collected-1', updatedAt: new Date().toISOString() });
    return { locked: true, status: 'ACAMINHO' };
  };
  await assert.rejects(svc.requestCancellation(id, false), ConflictException);
  assert.equal(state.status, 'OUT_FOR_DELIVERY');
  assert.equal(state.rappidexStatus, 'COLETADO');
  assert.equal(state.rappidexCancelRequested, false);
});

test('direct concurrent cancellation calls remote once and refuses premature local success', async () => {
  const { svc, state } = fixture();
  const completed = deferred();
  let calls = 0;
  svc.requestDeliveryAction = async () => { calls++; await completed.promise; return { cancelled: true, status: 'CANCELADO' }; };
  const pending = Promise.allSettled([svc.requestCancellation(id, false), svc.requestCancellation(id, false)]);
  await new Promise(resolve => setImmediate(resolve));
  completed.resolve();
  const results = await pending;
  assert.equal(calls, 1);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected' && result.reason instanceof ConflictException).length, 1);
  assert.equal(state.rappidexSyncStatus, 'CANCELLED');
});

test('background cancellation respects a direct caller lease and preserves retry after failure', async () => {
  const { svc, state } = fixture();
  const completed = deferred();
  let calls = 0;
  svc.requestDeliveryAction = async () => { calls++; await completed.promise; throw new Error('network timeout'); };
  const direct = svc.requestCancellation(id);
  const result = assert.rejects(direct, /network timeout/);
  await new Promise(resolve => setImmediate(resolve));
  await svc.requestCancellation(id, true, new Date());
  completed.resolve();
  await result;
  assert.equal(calls, 1);
  assert.equal(state.rappidexCancelRequested, true);
  assert.equal(state.rappidexSyncStatus, 'CANCEL_PENDING');
  assert.ok(state.rappidexCancelNextAttemptAt > new Date());
});

test('an old cancellation response cannot consume a newer attempt lease', async () => {
  const { svc, state } = fixture();
  const anotherLease = new Date(Date.now() + 120000);
  svc.requestDeliveryAction = async () => {
    state.rappidexCancelNextAttemptAt = anotherLease;
    return { locked: true, status: 'ACAMINHO' };
  };
  await assert.rejects(svc.requestCancellation(id, false), ConflictException);
  assert.equal(state.rappidexCancelRequested, true);
  assert.equal(state.rappidexStatus, 'AGUARDANDO_LIBERACAO');
  assert.equal(state.rappidexCancelNextAttemptAt, anotherLease);
});

test('a stale cancellation success cannot overwrite a completed webhook', async () => {
  const { svc, state } = fixture();
  svc.requestDeliveryAction = async () => {
    await svc.applyStatusUpdate({ orderId: id, deliveryId: 'remote-1', status: 'FINALIZADO', eventId: 'finished-2', updatedAt: new Date().toISOString() });
    return { cancelled: true, status: 'CANCELADO' };
  };
  await svc.requestCancellation(id);
  assert.equal(state.status, 'COMPLETED');
  assert.equal(state.rappidexStatus, 'FINALIZADO');
});

test('the creation worker cannot start deliveries after manual dispatch or completion', async () => {
  for (const status of ['OUT_FOR_DELIVERY', 'COMPLETED']) {
    const { svc } = fixture({ status, rappidexDeliveryId: undefined, rappidexStatus: undefined, rappidexSyncRequested: true, rappidexSyncStatus: 'FAILED', rappidexLastAttemptAt: new Date(Date.now() - 120000), rappidexSyncAttempts: 1 });
    let calls = 0;
    svc.request = async () => { calls++; return { accepted: true, delivery: { id: 'late-remote', status: 'AGUARDANDO_LIBERACAO' } }; };
    await svc.syncOrder(id);
    assert.equal(calls, 0);
  }
});

function orderService(state, beforeSave) {
  const service = Object.create(OrdersService.prototype);
  service.orders = { findOne: async () => {
    const document = { ...state, _id: new ObjectId(id), restaurantId: new ObjectId(state.restaurantId), statusHistory: [...state.statusHistory] };
    document.save = async () => {
      if (beforeSave) await beforeSave(document);
      if (document.__v !== state.__v) { const error = new Error('concurrent write'); error.name = 'VersionError'; throw error; }
      Object.assign(state, document); delete state.save; state.__v++;
    };
    return document;
  } };
  service.announceStatusChange = async () => {};
  return service;
}

test('status endpoint enforces existing UI rule for uncertain remote creation before deliveryId exists', async () => {
  for (const syncStatus of ['PENDING', 'FAILED', 'SYNCED', 'RELEASE_PENDING', 'CANCEL_PENDING']) {
    for (const [current, next] of [['READY', 'OUT_FOR_DELIVERY'], ['OUT_FOR_DELIVERY', 'COMPLETED']]) {
      const { state } = fixture({ status: current, rappidexDeliveryId: undefined, rappidexStatus: undefined, rappidexSyncStatus: syncStatus });
      await assert.rejects(orderService(state).updateStatus(state.restaurantId, id, next, 'c'.repeat(24)), ConflictException);
      assert.equal(state.status, current);
    }
  }
  const { state } = fixture({ rappidexDeliveryId: undefined, rappidexStatus: undefined, rappidexSyncStatus: undefined, rappidexSyncRequested: true });
  await assert.rejects(orderService(state).updateStatus(state.restaurantId, id, 'OUT_FOR_DELIVERY', 'c'.repeat(24)), ConflictException);
});

test('explicit remote refusal preserves normal manual delivery and completion', async () => {
  const { state } = fixture({ rappidexDeliveryId: undefined, rappidexStatus: undefined, rappidexSyncStatus: 'NOT_LINKED' });
  const service = orderService(state);
  await service.updateStatus(state.restaurantId, id, 'OUT_FOR_DELIVERY', 'c'.repeat(24));
  await service.updateStatus(state.restaurantId, id, 'COMPLETED', 'c'.repeat(24));
  assert.equal(state.status, 'COMPLETED');
});

test('a creation claim invalidates an older manual status write through order version', async () => {
  const { svc, state } = fixture({ rappidexDeliveryId: undefined, rappidexStatus: undefined, rappidexSyncStatus: 'WAITING_ACCEPTANCE' });
  const started = deferred();
  const response = deferred();
  let syncing;
  svc.request = async () => { started.resolve(); return response.promise; };
  svc.requestRelease = async () => {};
  const service = orderService(state, async () => {
    state.rappidexSyncRequested = true;
    state.rappidexSyncStatus = 'PENDING';
    syncing = svc.syncOrder(id);
    await started.promise;
  });
  try {
    await assert.rejects(service.updateStatus(state.restaurantId, id, 'OUT_FOR_DELIVERY', 'c'.repeat(24)), ConflictException);
    assert.equal(state.status, 'READY');
  } finally {
    response.resolve({ accepted: true, delivery: { id: 'remote-new', status: 'AGUARDANDO_LIBERACAO' } });
    if (syncing) await syncing;
  }
});

test('provisional HTTP cancellation metadata cannot hide a later-arriving authoritative webhook', async () => {
  for (const cancelled of [false, true]) {
    const before = new Date(Date.now() - 5000);
    const authoritativeAt = new Date(Date.now() - 2000);
    const { svc, state } = fixture({ rappidexLastUpdateAt: before });
    svc.requestDeliveryAction = async () => cancelled
      ? { cancelled: true, status: 'CANCELADO' }
      : { locked: true, status: 'ACAMINHO' };
    if (cancelled) await svc.requestCancellation(id);
    else await assert.rejects(svc.requestCancellation(id, false), ConflictException);
    const result = await svc.applyStatusUpdate({ orderId: id, deliveryId: 'remote-1', status: cancelled ? 'CANCELADO' : 'FINALIZADO', eventId: 'authoritative-' + cancelled, updatedAt: authoritativeAt.toISOString() });
    assert.notEqual(result.stale, true);
    assert.equal(state.status, cancelled ? 'CANCELLED' : 'COMPLETED');
    assert.equal(+state.rappidexLastUpdateAt, +authoritativeAt);
  }
});


test('stale success cannot authorize local cancellation after another worker acquired the lease', async () => {
  for (const retryOnFailure of [false, true]) {
    const { svc, state } = fixture();
    const newLease = new Date(Date.now() + 600000);
    svc.requestDeliveryAction = async () => {
      state.rappidexCancelNextAttemptAt = newLease;
      return { cancelled: true, status: 'CANCELADO' };
    };
    if (retryOnFailure) await svc.requestCancellation(id, true);
    else await assert.rejects(svc.requestCancellation(id, false), ConflictException);
    assert.equal(state.rappidexCancelRequested, true);
    assert.equal(state.rappidexCancelNextAttemptAt, newLease);
    assert.equal(state.rappidexSyncStatus, 'CANCEL_PENDING');
  }
});

test('stale success may acknowledge an authoritative cancellation webhook already committed', async () => {
  const { svc, state } = fixture();
  svc.requestDeliveryAction = async () => {
    await svc.applyStatusUpdate({ orderId: id, deliveryId: 'remote-1', status: 'CANCELADO', eventId: 'cancel-confirmed', updatedAt: new Date().toISOString() });
    return { cancelled: true, status: 'CANCELADO' };
  };
  await svc.requestCancellation(id, false);
  assert.equal(state.status, 'CANCELLED');
  assert.equal(state.rappidexSyncStatus, 'CANCELLED');
});
