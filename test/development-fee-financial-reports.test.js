const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const { Module } = require('@nestjs/common');
const { ConfigModule } = require('@nestjs/config');
const { NestFactory } = require('@nestjs/core');
const { getConnectionToken, getModelToken, MongooseModule } = require('@nestjs/mongoose');
const { Types } = require('mongoose');
const { BillingModule } = require('../dist/billing/billing.module');
const { BillingService } = require('../dist/billing/billing.service');
const { renderMerchantSalesReportPdf } = require('../dist/billing/billing-pdf');
const { BillingInvoice, Order, Restaurant, TableSession } = require('../dist/common/schemas');
const { OrderMetricsService } = require('../dist/orders/order-metrics.service');

const day = '2026-09-10';
const at = new Date(`${day}T15:00:00.000Z`);

test('o PDF de vendas separa a taxa de desenvolvimento da taxa de salão e do faturamento', () => {
  const report = {
    periodStart: at,
    periodEnd: at,
    timezone: 'America/Sao_Paulo',
    salesMetrics: {
      completedOrders: 1,
      grossRevenueCents: 5500,
      grossOrderVolumeCents: 5500,
      totalReceivedCents: 5600,
      developmentFeeTotalCents: 100,
      averageTicketCents: 5500,
      serviceFeeTotalCents: 0,
      cancelledOrders: 0,
    },
    details: {
      subtotalCents: 5000,
      deliveryFeesCents: 500,
      discountsCents: 0,
      products: [],
      paymentMethods: [],
      fulfillments: [],
      daily: [],
    },
  };
  const logo = readFileSync(join(__dirname, '../dist/billing/assets/menu-flow-pdf-wordmark.png'));
  const pdf = renderMerchantSalesReportPdf(report, logo).toString('latin1');
  assert.match(pdf, /\/Logo Do/);
  for (const [label, amount] of [
    ['Faturamento de vendas', '55,00'],
    ['Taxa de serviço do salão', '0,00'],
    ['Taxa de desenvolvimento', '1,00'],
    ['Total com taxas', '56,00'],
  ]) {
    const start = pdf.indexOf(`(${label})`);
    assert.ok(start >= 0, label);
    assert.ok(pdf.slice(start, start + 125).includes(`(R$ ${amount})`), `${label}: ${amount}`);
  }
});

const mongoUri = process.env.DEVELOPMENT_FEE_TEST_MONGODB_URI;

test('MongoDB separa a taxa em vendas concluídas, mensalidade, pagamentos e cancelamentos', {
  skip: !mongoUri && 'Set DEVELOPMENT_FEE_TEST_MONGODB_URI to a disposable MongoDB server',
}, async (t) => {
  class TestModule {}
  Module({ imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: true,
      skipProcessEnv: true,
      load: [() => ({ JWT_SECRET: 'development-fee-report-test', BILLING_AUTOMATION_ENABLED: 'false' })],
    }),
    MongooseModule.forRoot(mongoUri, {
      dbName: `development_fee_reports_${randomUUID().replaceAll('-', '')}`,
      retryAttempts: 0,
      serverSelectionTimeoutMS: 5000,
    }),
    BillingModule,
  ] })(TestModule);

  const app = await NestFactory.createApplicationContext(TestModule, { logger: false, abortOnError: false });
  t.after(async () => {
    try {
      await app.get(getConnectionToken()).dropDatabase();
    } finally {
      await app.close();
    }
  });

  const model = (schema) => app.get(getModelToken(schema.name));
  const { _id: restaurantId } = await model(Restaurant).create({
    name: 'Loja',
    slug: 'loja',
    timezone: 'America/Sao_Paulo',
    createdAt: new Date('2026-09-01T03:00:00.000Z'),
  });
  const tableSessionId = new Types.ObjectId();
  await model(TableSession).collection.insertOne({
    _id: tableSessionId, restaurantId, waiterId: new Types.ObjectId(),
    status: 'CLOSED', closedAt: at, subtotalCents: 400, serviceFeeCents: 40, totalCents: 440,
    payments: [{ method: 'CASH', amountCents: 440 }],
  });
  await model(Order).collection.insertMany([
    { restaurantId, orderNumber: 'DIGITAL', fulfillment: 'DELIVERY', paymentMethod: 'PIX', status: 'COMPLETED', completedAt: at,
      subtotalCents: 100000, discountCents: 1000, deliveryFeeCents: 500, developmentFeeCents: 100, totalCents: 99600 },
    { restaurantId, orderNumber: 'LEGACY', fulfillment: 'PICKUP', paymentMethod: 'CREDIT_CARD', status: 'COMPLETED', completedAt: at,
      subtotalCents: 600, customerServiceFeeCents: 125, totalCents: 725 },
    { restaurantId, tableSessionId, orderNumber: 'TABLE', fulfillment: 'TABLE', status: 'COMPLETED', completedAt: at,
      subtotalCents: 400, totalCents: 400 },
    { restaurantId, orderNumber: 'CANCELLED', fulfillment: 'PICKUP', paymentMethod: 'PIX', status: 'CANCELLED', createdAt: at, cancelledAt: at,
      subtotalCents: 1000, developmentFeeCents: 100, totalCents: 1100 },
    { restaurantId, orderNumber: 'PENDING', fulfillment: 'PICKUP', paymentMethod: 'PIX', status: 'PENDING', createdAt: at,
      subtotalCents: 1000, developmentFeeCents: 100, totalCents: 1100 },
  ]);

  const billing = app.get(BillingService);
  const report = await billing.merchantSalesReport(restaurantId.toHexString(), day, day);
  assert.equal(report.salesMetrics.developmentFeeTotalCents, 100);
  assert.equal(report.salesMetrics.legacyMenuFlowFeesCents, 125);
  assert.equal(report.salesMetrics.grossRevenueCents, 100540);
  assert.equal(report.salesMetrics.totalReceivedCents, 100765);
  assert.equal(report.details.waiters[0].serviceFeeCents, 40);
  assert.equal(report.details.waiters[0].salesCents, 440);
  assert.equal(report.details.cancellations.length, 1);
  assert.equal(report.details.cancellations[0].amountCents, 1000);
  assert.deepEqual(report.details.paymentMethods.find(({ method }) => method === 'PIX'), {
    method: 'PIX', transactions: 1, salesCents: 99500, developmentFeeCents: 100, totalReceivedCents: 99600,
  });

  const estimate = await billing.estimateRestaurant(restaurantId.toHexString(), '2026-09');
  assert.equal(estimate.revenueCents, 100000);
  assert.equal(estimate.amountCents, 4990);
  assert.equal(estimate.completedOrderCount, 3);
  assert.ok(estimate.availableTiers.some(({ minRevenueCents, maxRevenueCents, amountCents }) =>
    minRevenueCents === 0 && maxRevenueCents === 100000 && amountCents === 4990,
  ));

  const metrics = await app.get(OrderMetricsService).summarize(
    restaurantId, new Date(`${day}T03:00:00.000Z`), new Date('2026-09-11T02:59:59.999Z'),
  );
  assert.equal(metrics.developmentFeeTotalCents, 100);
  assert.equal(metrics.menuFlowServiceFeesCollectedCents, 125);
  assert.equal(metrics.grossOrderVolumeCents, 100725);
  assert.equal(metrics.grossSalesCents, 100500);
  assert.equal(metrics.cancelledOrders, 1);
  assert.equal(metrics.pendingOrders, 1);

  const futureDueDate = new Date(Date.now() + 86400000);
  await model(BillingInvoice).collection.insertMany([
    { restaurantId, period: '2026-09', amountCents: 4990, status: 'PAID' },
    { restaurantId: new Types.ObjectId(), period: '2026-09', amountCents: 6990, status: 'OPEN', dueDate: futureDueDate },
    { restaurantId, period: '2026-08', amountCents: 9990, status: 'PAID' },
  ]);
  const invoices = await billing.listInvoices(1, 1, 'PAID', '2026-09');
  assert.equal(invoices.pagination.total, 1);
  assert.equal(invoices.items[0].amountCents, 4990);
  assert.deepEqual(invoices.summary.sort((a, b) => a.status.localeCompare(b.status)), [
    { status: 'OPEN', count: 1, amountCents: 6990 },
    { status: 'PAID', count: 1, amountCents: 4990 },
  ]);
  // A paid most-recent competence must not hide a previous unpaid one.
  await model(BillingInvoice).collection.insertOne({ restaurantId, period: '2026-07', amountCents: 4990, status: 'OPEN', dueDate: new Date(Date.now() - 86400000) });
  const history = await billing.listInvoices(1, 20, undefined, undefined, String(restaurantId));
  assert.equal(history.pagination.total, 3);
  assert.equal(history.items.find(invoice => invoice.period === '2026-07').status, 'OVERDUE');
  assert.equal(history.summary.find(row => row.status === 'OVERDUE').amountCents, 4990);
  const balance = (await billing.monthlyBalances()).find(row => row.restaurantId === String(restaurantId));
  assert.deepEqual(balance,{restaurantId:String(restaurantId),pending:1,overdue:1,amountCents:4990,overdueCents:4990});
  const notice = await billing.overdueCharges(String(restaurantId));
  assert.ok(notice.charges.some(charge => charge.kind === 'monthly' && charge.period === '2026-07'));

});
