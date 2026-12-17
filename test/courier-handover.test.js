const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const {
  handoverBlock,
  checkHandover,
  logisticsDriver,
  replacementRate,
  deliverySummary,
} = require('../dist/couriers/handover');
const { cancellationReasons } = require('../dist/restaurants/ifood-actions');
const { schedule } = require('../dist/ifood-management/merchant.controller');
const { OrdersGateway } = require('../dist/orders/orders.gateway');

const driver = new ObjectId();
const active = {
  _id: new ObjectId(),
  driver,
  driverName: 'José',
  stage: 'ASSIGNED',
  version: 2,
  source: 'IFOOD',
  logistics: { mode: 'TEST', step: 1 },
};
test('troca bloqueada em transição, conflito de eventos, encerramento e verificação de código', () => {
  for (const stage of ['WAITING', 'FREE', 'TRANSFERRED', 'CANCELLED', 'DONE', 'VERIFYING'])
    assert.ok(handoverBlock({ ...active, stage }));
  assert.ok(handoverBlock({ ...active, closed: new Date() }));
  assert.ok(handoverBlock({ ...active, logistics: { step: 3, pending: { action: 'dispatch' } } }));
  assert.ok(handoverBlock({ ...active, logistics: { step: 4 } }));
  assert.ok(handoverBlock({ ...active, stage: 'ARRIVED', logistics: { step: 5, verified: true } }));
  for (const code of ['CANCELLED', 'CONCLUDED', 'GOING_TO_ORIGIN', 'DISPATCHED', 'ARRIVED_AT_DESTINATION'])
    assert.throws(
      () => checkHandover(active, [{ code }], true),
      (e) => e.status === 409,
    );
  assert.throws(
    () => checkHandover(active, [], false),
    (e) => e.status === 400,
  );
  for (const [stage, step] of [
    ['ASSIGNED', 0],
    ['ASSIGNED', 1],
    ['ASSIGNED', 2],
    ['ASSIGNED', 3],
    ['OUT', 4],
    ['ARRIVED', 5],
  ])
    assert.doesNotThrow(() =>
      checkHandover({ ...active, stage, logistics: { step } }, step ? [{ code: 'ASSIGN_DRIVER' }] : [], true),
    );
});
test('identidade do entregador continua distinta mesmo com nomes iguais', () => {
  const j = { ...active, ifoodDriverName: 'José', ifoodDriverId: driver };
  assert.equal(deliverySummary(j, true).reassignedLocally, false);
  assert.equal(deliverySummary({ ...j, driver: new ObjectId() }, true).reassignedLocally, true);
  assert.equal(deliverySummary(j, false).ifoodDriver, undefined);
  assert.ok(logisticsDriver({ name: 'José', courier: { whatsapp: '999' } }).error);
  assert.ok(logisticsDriver({ name: 'José', phone: '11999999999', courier: { vehicle: 'carro' } }).error);
  assert.equal(
    logisticsDriver({ name: 'José', phone: '(11) 99999-9999', courier: { vehicle: 'Moto' } }).payload
      .workerPhone,
    '11999999999',
  );
});
test('repasse manual antigo nunca migra para o substituto, teste não gera repasse', () => {
  const job = { ...active, manual: 200, fee: 600, neighborhood: 'Centro' };
  assert.equal(replacementRate(job, { pay: 'MANUAL' }), undefined);
  assert.equal(replacementRate(job, { pay: 'MANUAL' }, 810), 810);
  assert.equal(replacementRate(job, { pay: 'DISTRICT', districts: [] }), undefined);
  assert.equal(replacementRate({ ...job, test: true }, { pay: 'MANUAL' }, 810), 0);
});
test('o aviso de atualização não publica relatos ou nomes nos sockets', () => {
  const events = [];
  const gateway = new OrdersGateway({}, {});
  gateway.server = { to: (room) => ({ emit: (event, payload) => events.push([room, event, payload]) }) };
  gateway.courierChanged('loja', ['entregador']);
  assert.deepEqual(
    events,
    ['merchant:loja', 'orders:loja', 'user:entregador'].map((room) => [room, 'courier.updated', {}]),
  );
});
test('motivos de cancelamento válidos nos dois formatos, sem duplicar códigos', () => {
  const wanted = [{ code: '501', description: 'Loja fechada' }];
  assert.deepEqual(
    cancellationReasons({
      reasons: [
        { code: 501, description: ' Loja fechada ' },
        { code: '501', description: 'Duplicado' },
        { code: 'ABC', description: 'Inválido' },
      ],
    }),
    wanted,
  );
  assert.deepEqual(cancellationReasons([{ cancelCodeId: 501, description: 'Loja fechada' }]), wanted);
  assert.throws(() => cancellationReasons({}));
});
test('versão da agenda independe da ordem dos turnos e muda quando uma duração muda', () => {
  const a = { dayOfWeek: 'SUNDAY', start: '09:00', duration: 180 };
  const b = { dayOfWeek: 'SATURDAY', start: '10:00:00', duration: 540 };
  const version = schedule([{ shifts: [a, b] }]).version;
  assert.equal(version, schedule({ shifts: [b, a] }).version);
  assert.notEqual(version, schedule([{ ...b, duration: 510 }, a]).version);
});
