const test = require('node:test');
const assert = require('node:assert/strict');
const { NotFoundException } = require('@nestjs/common');
const { Types } = require('mongoose');
const { Role } = require('../dist/common/roles');
const { RappidexIntegrationService } = require('../dist/integrations/rappidex.service');
const { buildOrderWhatsAppMessage } = require('../dist/orders/order-whatsapp');
const { PrinterService } = require('../dist/printer/printer.service');

function deliveryOrder() {
  return {
    _id: new Types.ObjectId(),
    restaurantId: new Types.ObjectId(),
    orderNumber: 'MF-123',
    customerName: 'Cliente Teste',
    phone: '5594999999999',
    fulfillment: 'DELIVERY',
    paymentMethod: 'CASH',
    needsChange: true,
    changeForCents: 5000,
    expectedChangeCents: 725,
    subtotalCents: 4000,
    deliveryFeeCents: 500,
    customerServiceFeeCents: 50,
    developmentFeeCents: 125,
    discountCents: 400,
    totalCents: 4275,
    items: [{ quantity: 2, productName: 'X-salada', addons: [{ name: 'Queijo' }] }],
  };
}

test('WhatsApp exibe a taxa registrada no pedido e o total sem alegar pagamento confirmado', () => {
  const order = deliveryOrder();
  const message = buildOrderWhatsAppMessage(order, {});
  assert.match(message, /Taxa de entrega: R\$ 5,00/);
  assert.match(message, /Taxa de serviço Menu Flow: R\$ 0,50/);
  assert.match(message, /Taxa de desenvolvimento: R\$ 1,25/);
  assert.match(message, /Desconto: -R\$ 4,00/);
  assert.match(message, /Total do pedido: R\$ 42,75/);
  assert.doesNotMatch(message, /Total pago/);
  assert.doesNotMatch(buildOrderWhatsAppMessage({ ...order, developmentFeeCents: undefined }, {}), /Taxa de desenvolvimento/);
});

function printerHarness(order, { enabled = true, found = true } = {}) {
  const actor = { role: Role.RESTAURANT_ADMIN, restaurantId: order.restaurantId.toString() };
  const captured = { orderQueries: [], jobs: [] };
  const jobs = { async create(job) { captured.jobs.push(job); return { _id: new Types.ObjectId() }; } };
  const settings = { findOne: () => ({ lean: async () => ({ printerEnabled: enabled, printerPaperWidth: 58 }) }) };
  const restaurants = { findById: () => ({ select: () => ({ lean: async () => ({ name: 'Loja Teste' }) }) }) };
  const orders = { findOne(filter) { captured.orderQueries.push(filter); return { lean: async () => found ? order : null }; } };
  return { service: new PrinterService(jobs, settings, restaurants, orders, {}, {}, {}), actor, captured };
}

test('comprovante digital é enfileirado no caixa e discrimina valores, troco e cancelamento em 58 mm', async () => {
  const order = { ...deliveryOrder(), status: 'CANCELLED' };
  const { service, actor, captured } = printerHarness(order);
  const result = await service.queueDigitalReceiptForActor(actor, order._id.toString());
  assert.equal(result.queued, true);
  assert.deepEqual(captured.orderQueries, [{ _id: order._id, restaurantId: order.restaurantId, fulfillment: { $in: ['DELIVERY', 'PICKUP'] } }]);
  assert.equal(captured.jobs.length, 1);
  const [job] = captured.jobs;
  assert.equal(job.printerRole, 'CASHIER');
  assert.equal(job.type, 'ORDER_RECEIPT');
  assert.match(job.content, /Pedido cancelado/);
  assert.match(job.content, /Taxa de entrega +R\$ 5,00/);
  assert.match(job.content, /Desconto +-R\$ 4,00/);
  assert.match(job.content, /Taxa de serviço Menu\nFlow +R\$ 0,50/);
  assert.match(job.content, /Taxa de\ndesenvolvimento +R\$ 1,25/);
  assert.match(job.content, /Total do pedido +R\$ 42,75/);
  assert.match(job.content, /Troco para +R\$ 50,00\nTroco +R\$ 7,25/);
  assert.ok(job.content.split('\n').every((line) => line.length <= 30));
});

test('comprovante usa centavos derivados do total legado e retorna os estados que habilitam o fallback', async () => {
  const order = { ...deliveryOrder(), total: 41.5, totalCents: undefined, developmentFeeCents: undefined };
  const receipt = printerHarness(order);
  await receipt.service.queueDigitalReceiptForActor(receipt.actor, order._id.toString());
  assert.match(receipt.captured.jobs[0].content, /Total do pedido +R\$ 41,50/);
  assert.doesNotMatch(receipt.captured.jobs[0].content, /desenvolvimento/);

  const disabled = printerHarness(order, { enabled: false });
  assert.deepEqual(await disabled.service.queueDigitalReceiptForActor(disabled.actor, order._id.toString()), { queued: false, reason: 'PRINTER_DISABLED' });
  assert.equal(disabled.captured.jobs.length, 0);

  const missing = printerHarness(order, { found: false });
  await assert.rejects(missing.service.queueDigitalReceiptForActor(missing.actor, order._id.toString()), NotFoundException);
  assert.equal(missing.captured.jobs.length, 0);
});

test('Rappidex recebe valor a coletar e troco corretos com taxa de entrega separada e sem campo de taxa de desenvolvimento', async () => {
  const order = { ...deliveryOrder(), status: 'ACCEPTED', rappidexSyncRequested: true };
  const orders = { findById: () => ({ lean: async () => order }), updateOne: async () => ({ matchedCount: 1 }) };
  const restaurants = { findById: () => ({ lean: async () => ({ name: 'Loja Teste' }) }) };
  const integration = new RappidexIntegrationService(orders, restaurants, {}, { publishOrderUpdated() {} });
  let sent;
  integration.request = async (path, { body }) => {
    assert.equal(path, '/integrations/menuflow/deliveries');
    sent = JSON.parse(body);
    return { delivery: { id: 'test-delivery' } };
  };
  await integration.syncOrder(order._id.toString());
  assert.deepEqual({
    total: sent.totalCents,
    deliveryFee: sent.deliveryFeeCents,
    serviceFee: sent.customerServiceFeeCents,
    changeFor: sent.changeForCents,
    expectedChange: sent.expectedChangeCents,
  }, { total: 4275, deliveryFee: 500, serviceFee: 50, changeFor: 5000, expectedChange: 725 });
  assert.equal(Object.hasOwn(sent, 'developmentFeeCents'), false);
  assert.equal(Object.hasOwn(sent, 'motoboyDeliveryFee'), false);
});
