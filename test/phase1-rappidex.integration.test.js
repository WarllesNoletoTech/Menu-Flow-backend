const assert = require('node:assert/strict');
const { before, after, describe, test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { createConnection, Types } = require('mongoose');
const { ConflictException } = require('@nestjs/common');
const { OrderSchema, RestaurantSchema } = require('../dist/common/schemas');
const { RappidexIntegrationService } = require('../dist/integrations/rappidex.service');
const { OrdersService } = require('../dist/orders/orders.service');

const uri = process.env.MERCHANT_OPERATIONS_TEST_MONGODB_URI;
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

describe('phase 1 Rappidex leases and status races on real MongoDB', { skip: !uri }, () => {
  let connection, Order, Restaurant;
  before(async () => {
    connection = createConnection(uri, { dbName: 'menuflow_phase1_rappidex_' + randomUUID().replaceAll('-', ''), serverSelectionTimeoutMS: 5000 });
    await connection.asPromise();
    Order = connection.model('Order', OrderSchema);
    Restaurant = connection.model('Restaurant', RestaurantSchema);
    await Promise.all([Order.init(), Restaurant.init()]);
  });
  after(async () => {
    if (!connection) return;
    try { if (connection.readyState === 1) await connection.dropDatabase(); }
    finally { await connection.close(); }
  });

  async function fixture(extra = {}) {
    const restaurantId = new Types.ObjectId();
    await Restaurant.collection.insertOne({ _id: restaurantId, name: 'Loja isolada', slug: randomUUID() });
    const order = {
      _id: new Types.ObjectId(), restaurantId, orderNumber: randomUUID(), customerName: 'Cliente de teste', phone: 'TEST',
      status: 'READY', fulfillment: 'DELIVERY', items: [], subtotal: 10, subtotalCents: 1000, total: 10, totalCents: 1000, paymentMethod: 'CASH',
      statusHistory: [], __v: 0, rappidexSyncRequested: false, rappidexSyncStatus: 'SYNCED',
      rappidexDeliveryId: 'remote-' + randomUUID(), rappidexStatus: 'AGUARDANDO_LIBERACAO', ...extra,
    };
    await Order.collection.insertOne(order);
    const service = new RappidexIntegrationService(Order, Restaurant, {}, { publishOrderUpdated() {} });
    const orders = Object.create(OrdersService.prototype);
    orders.orders = Order;
    orders.announceStatusChange = async () => {};
    return { service, orders, order, id: String(order._id), restaurantId: String(restaurantId), actorId: String(new Types.ObjectId()) };
  }

  for (const checkoutSource of ['WEB', 'AI']) {
    test('Rappidex updates delivery and order for ' + checkoutSource, async () => {
      const f = await fixture({ checkoutSource });
      let n = 0;
      for (const status of ['PENDENTE', 'ACAMINHO', 'CHEGOU_ESTABELECIMENTO', 'COLETADO', 'CHEGOU_DESTINO', 'AGUARDANDO_CODIGO', 'FINALIZADO']) {
        await f.service.applyStatusUpdate({ orderId: f.id, deliveryId: f.order.rappidexDeliveryId, status,
          eventId: randomUUID(), updatedAt: new Date(Date.now() + ++n * 1000).toISOString() });
        const row = await Order.findById(f.id).lean();
        assert.equal(row.rappidexStatus, status);
        assert.equal(row.checkoutSource, checkoutSource);
        if (status === 'FINALIZADO') assert.equal(row.status, 'COMPLETED');
      }
    });
  }

  test('two service instances share one cancellation lease; direct caller cannot assume confirmation', async () => {
    const f = await fixture();
    const worker2 = new RappidexIntegrationService(Order, Restaurant, {}, { publishOrderUpdated() {} });
    const started = deferred(), released = deferred();
    let calls = 0;
    const request = async () => { calls++; started.resolve(); await released.promise; return { cancelled: true, status: 'CANCELADO' }; };
    f.service.requestDeliveryAction = request;
    worker2.requestDeliveryAction = request;
    const first = f.service.requestCancellation(f.id, false);
    try {
      await started.promise;
      await assert.rejects(worker2.requestCancellation(f.id, false), ConflictException);
      await worker2.requestCancellation(f.id, true, new Date());
      assert.equal(calls, 1);
    } finally { released.resolve(); await first; }
    const row = await Order.findById(f.id).lean();
    assert.equal(row.rappidexSyncStatus, 'CANCELLED');
    assert.equal(row.rappidexCancelRequested, false);
    assert.equal(row.rappidexCancelAttempts, 1);
  });

  test('late HTTP locked response and duplicate callback preserve FINALIZADO', async () => {
    const f = await fixture();
    const event = { orderId: f.id, deliveryId: f.order.rappidexDeliveryId, status: 'FINALIZADO', eventId: randomUUID(), updatedAt: new Date().toISOString() };
    f.service.requestDeliveryAction = async () => {
      await f.service.applyStatusUpdate(event);
      return { locked: true, status: 'ACAMINHO' };
    };
    await assert.rejects(f.service.requestCancellation(f.id, false), ConflictException);
    assert.equal((await f.service.applyStatusUpdate(event)).duplicate, true);
    const row = await Order.findById(f.id).lean();
    assert.equal(row.status, 'COMPLETED');
    assert.equal(row.rappidexStatus, 'FINALIZADO');
    assert.equal(row.rappidexCancelRequested, false);
  });

  test('creation claim increments MongoDB version before HTTP and rejects an older manual dispatch', async () => {
    const f = await fixture({ rappidexDeliveryId: undefined, rappidexStatus: undefined, rappidexSyncStatus: 'WAITING_ACCEPTANCE' });
    const started = deferred(), released = deferred();
    let syncing;
    f.service.request = async () => { started.resolve(); return released.promise; };
    f.service.requestRelease = async () => {};
    f.orders.orders = { findOne: async filter => {
      const document = await Order.findOne(filter);
      const originalSave = document.save.bind(document);
      document.save = async (...args) => {
        // The status handler already read the pre-hotfix historical snapshot.
        // The queue now claims that same order before the handler can commit.
        await Order.updateOne({ _id: f.order._id }, { $set: { rappidexSyncRequested: true, rappidexSyncStatus: 'PENDING' } });
        syncing = f.service.syncOrder(f.id);
        await started.promise;
        return originalSave(...args);
      };
      return document;
    } };
    try {
      await assert.rejects(f.orders.updateStatus(f.restaurantId, f.id, 'OUT_FOR_DELIVERY', f.actorId), error => error instanceof ConflictException && /já foi atualizado/.test(error.message));
      const row = await Order.findById(f.id).lean();
      assert.equal(row.status, 'READY');
      assert.equal(row.__v, 1);
    } finally {
      released.resolve({ accepted: true, delivery: { id: 'new-remote', status: 'AGUARDANDO_LIBERACAO' } });
      if (syncing) await syncing;
    }
  });

  test('a manual commit before activation prevents creation on the real conditional write', async () => {
    const f = await fixture({ rappidexDeliveryId: undefined, rappidexStatus: undefined, rappidexSyncStatus: 'WAITING_ACCEPTANCE' });
    let calls = 0;
    f.service.request = async () => { calls++; throw new Error('must not call remote'); };
    f.service.orders = {
      findById: (...args) => Order.findById(...args),
      updateOne: async (...args) => {
        await f.orders.updateStatus(f.restaurantId, f.id, 'OUT_FOR_DELIVERY', f.actorId);
        return Order.updateOne(...args);
      },
    };
    await f.service.activateOrderSync(f.id);
    assert.equal(calls, 0);
    assert.equal((await Order.findById(f.id).lean()).status, 'OUT_FOR_DELIVERY');
  });

  test('cancel while creation is in flight remains durable and later cancels the linked remote ID', async () => {
    const f = await fixture({ status: 'ACCEPTED', rappidexDeliveryId: undefined, rappidexStatus: undefined, rappidexSyncRequested: true, rappidexSyncStatus: 'PENDING' });
    const started = deferred(), released = deferred();
    const actions = [];
    f.service.request = async requestPath => {
      if (requestPath.endsWith('/deliveries')) { started.resolve(); return released.promise; }
      actions.push(requestPath);
      if (requestPath.endsWith('/remote-late/cancel')) return { cancelled: true, status: 'CANCELADO' };
      return { found: false };
    };
    const syncing = f.service.syncOrder(f.id);
    try {
      await started.promise;
      await f.orders.updateStatus(f.restaurantId, f.id, 'CANCELLED', f.actorId, 'Teste isolado');
      await assert.rejects(f.service.requestCancellation(f.id), /não foi encontrada/);
    } finally {
      released.resolve({ accepted: true, delivery: { id: 'remote-late', status: 'AGUARDANDO_LIBERACAO' } });
      await syncing;
    }
    let row = await Order.findById(f.id).lean();
    assert.equal(row.status, 'CANCELLED');
    assert.equal(row.rappidexDeliveryId, 'remote-late');
    assert.equal(row.rappidexCancelRequested, true);
    // Advance only this test job's due date, leaving the application's clock alone.
    await Order.updateOne({ _id: f.order._id }, { $set: { rappidexCancelNextAttemptAt: new Date(0) } });
    await f.service.requestCancellation(f.id, true, new Date());
    row = await Order.findById(f.id).lean();
    assert.equal(row.rappidexSyncStatus, 'CANCELLED');
    assert.equal(row.rappidexCancelRequested, false);
    assert.deepEqual(actions.map(value => value.split('/').slice(-2).join('/')), [f.id + '/cancel', 'remote-late/cancel']);
  });

  test('stale successful cancellation cannot consume a different MongoDB lease', async () => {
    const f = await fixture();
    const anotherLease = new Date(Date.now() + 600000);
    f.service.requestDeliveryAction = async () => {
      await Order.updateOne({ _id: f.order._id }, { $set: { rappidexCancelNextAttemptAt: anotherLease } });
      return { cancelled: true, status: 'CANCELADO' };
    };
    await assert.rejects(f.service.requestCancellation(f.id, false), ConflictException);
    const row = await Order.findById(f.id).lean();
    assert.equal(row.rappidexCancelRequested, true);
    assert.equal(row.rappidexSyncStatus, 'CANCEL_PENDING');
    assert.equal(+row.rappidexCancelNextAttemptAt, +anotherLease);
  });

  test('HTTP receipt time cannot suppress the later-delivered authoritative webhook', async () => {
    for (const cancelled of [false, true]) {
      const before = new Date(Date.now() - 10000);
      const remoteEventAt = new Date(Date.now() - 5000);
      const f = await fixture({ rappidexLastUpdateAt: before });
      f.service.requestDeliveryAction = async () => cancelled ? { cancelled: true, status: 'CANCELADO' } : { locked: true, status: 'ACAMINHO' };
      if (cancelled) await f.service.requestCancellation(f.id);
      else await assert.rejects(f.service.requestCancellation(f.id, false), ConflictException);
      const event = { orderId: f.id, deliveryId: f.order.rappidexDeliveryId, status: cancelled ? 'CANCELADO' : 'FINALIZADO', eventId: randomUUID(), updatedAt: remoteEventAt.toISOString() };
      const result = await f.service.applyStatusUpdate(event);
      assert.notEqual(result.stale, true);
      const row = await Order.findById(f.id).lean();
      assert.equal(row.status, cancelled ? 'CANCELLED' : 'COMPLETED');
      assert.equal(+row.rappidexLastUpdateAt, +remoteEventAt);
    }
  });

});
