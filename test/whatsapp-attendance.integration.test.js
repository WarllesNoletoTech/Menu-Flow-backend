const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');
const { ConfigModule } = require('@nestjs/config');
const { MongooseModule, getModelToken } = require('@nestjs/mongoose');
const { WhatsappModule } = require('../dist/whatsapp/whatsapp.module');
const { WhatsappService } = require('../dist/whatsapp/whatsapp.service');
const { OrdersService } = require('../dist/orders/orders.service');
const { WhatsappAiService } = require('../dist/whatsapp/whatsapp-ai.service');
const { WhatsappConnection, WhatsappConversation, WhatsappMessage } = require('../dist/whatsapp/whatsapp.schemas');
const { Category, Product, Payment, Order, Restaurant, RestaurantSettings } = require('../dist/common/schemas');
const { RestaurantDevelopmentSettings } = require('../dist/restaurants/restaurant-development-settings.schema');

const uri = process.env.WHATSAPP_TEST_MONGODB_URI;

test('atendimento pelo WhatsApp com fila, checkout e MongoDB', { skip: !uri }, async (t) => {
  Object.assign(process.env, {
    JWT_SECRET: 'local-attendance-test', WHATSAPP_APP_SECRET: 'local-attendance-test',
    WHATSAPP_VERIFY_TOKEN: 'local-attendance-test', WHATSAPP_ENCRYPTION_KEY: '01'.repeat(32),
    WHATSAPP_GRAPH_VERSION: 'v25.0', WHATSAPP_PUBLIC_MENU_URL: 'https://menu.example.test', FRONTEND_URL: 'https://menu.example.test',
    WHATSAPP_AI_ORDER_PILOT: 'true', WHATSAPP_AI_FIRST: 'true', WHATSAPP_AI_UNIFIED: 'true',
    WHATSAPP_AI_OPERATIONAL_CORE: 'true', WHATSAPP_AI_DIALOGUE_CONTEXT: 'true',
    WHATSAPP_AI_BURST_MS: '0',
  });
  class TestModule {}
  Module({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      MongooseModule.forRoot(uri, { dbName: 'whatsapp_attendance_' + randomUUID().replaceAll('-', '') }),
      WhatsappModule,
    ],
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  const service = app.get(WhatsappService);
  // Pause automatic scheduling while exercising tick explicitly. Destroy now drains/stops workers.
  clearInterval(service.timer); service.timer=undefined;
  const ai = app.get(WhatsappAiService);
  const model = (type) => app.get(getModelToken(type.name));
  const orders = model(Order);
  const messages = model(WhatsappMessage);
  const conversations = model(WhatsappConversation);
  const nativeFetch = global.fetch;
  const sent = [];
  const phoneNumberId = '1234567';
  global.fetch = async (url, request) => {
    assert.equal(new URL(url).hostname, 'graph.facebook.com');
    if (request.method === 'GET') return Response.json({ id: phoneNumberId, display_phone_number: '+55 11 0000-0000' });
    sent.push(JSON.parse(request.body));
    return Response.json({ messages: [{ id: 'fake-' + sent.length }] });
  };
  try {
    const shop = await model(Restaurant).create({ name: 'Loja teste', slug: 'loja-teste' });
    const restaurantId = shop._id;
    const category = await model(Category).create({ restaurantId, name: 'Lanches' });
    const product = await model(Product).create({ restaurantId, categoryId: category._id, name: 'Lanche', price: 20 });
    const openingHours = Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek, isOpen: true, periods: [{ openTime: '00:00', closeTime: '23:00' }, { openTime: '23:00', closeTime: '00:00' }],
    }));
    await model(RestaurantSettings).create({ restaurantId, pickupEnabled: true, openingHours });
    await model(RestaurantDevelopmentSettings).create({ _id: restaurantId, aiEnabled: true });
    await model(Payment).create({ restaurantId, name: 'Pix', method: 'PIX' });
    await service.connect(String(restaurantId), { phoneNumberId, accessToken: 'synthetic-test-token-1234567' });
    await service.updateSettings(String(restaurantId), { enabled: true });
    const draftFor = (items) => ({ items, fulfillment: 'PICKUP', paymentMethod: 'PIX' });
    const baseItem = { productId: String(product._id), quantity: 1, addons: [] };
    const makeConversation = async (phone, draft) => conversations.create({
      restaurantId, phoneNumberId, customerPhone: phone, customerName: 'Pessoa Teste',
      lastIncomingAt: new Date(Date.now() - 30000), lastProcessedIncomingAt: new Date(Date.now() - 30000),
      sessionStartedAt: new Date(Date.now() - 60000), aiDraft: draft,
    });
    const ingest = async (c, id, text) => service.receive({
      object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: phoneNumberId },
        messages: [{ from: c.customerPhone, id, type: 'text', text: { body: text }, timestamp: String(Math.floor(Date.now() / 1000)) }],
      } }] }],
    });
    const drain = async () => {
      for (let i = 0; i < 12 && await messages.exists({ status: 'pending' }); i++) await service.tick();
    };
    const send = async (c, id, text) => { await ingest(c, id, text); await drain(); };
    const current = (c) => conversations.findById(c._id).select('+aiDraft +aiCheckoutRetryKey').lean();
    const buyerOrders = (c) => orders.find({ restaurantId, phone: c.customerPhone }).lean();
    const prepare = async (c, draft, key, status, sentAt) => {
      const text = await ai.prepare({ ...c.toObject(), aiMessageKey: key }, draft, shop);
      assert.match(text, /Posso enviar o pedido/);
      await messages.create({ restaurantId, conversationId: c._id, direction: 'OUT', key: 'bot:' + key, text, status, sentAt });
      return text;
    };

    await t.test('limitação do provedor é preservada no Mongo para outro transporte e outra instância',async()=>{
      const {WhatsappProviderPause}=require('../dist/whatsapp/whatsapp-ai.schema');
      const {controlledResponsesRequest,providerBucket}=require('../dist/whatsapp/whatsapp-provider-control');
      const state=model(WhatsappProviderPause);
      const other=new WhatsappAiService(undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined,state);
      const key='teste-sintetico',modelName='teste', bucket=providerBucket(key,modelName);
      const first=await controlledResponsesRequest(modelName,key,{},async()=>Response.json({},{status:429,headers:{'retry-after':'25'}}),5000,{pauses:ai.pauses});
      assert.equal(first.response.status,429);assert.equal(await other.providerPaused(key,modelName),true);
      assert.equal(await other.providerPaused('conta-diferente',modelName),false);
      let attempts=0;const transport=async()=>{attempts++;return Response.json({});};
      await assert.rejects(controlledResponsesRequest(modelName,key,{},transport,5000,{pauses:other.pauses}),{code:'provider_cooldown'});
      assert.equal(attempts,0);
      const deadline=await other.pauses.blockedUntil(bucket);
      await ai.pauses.extend(bucket,Date.now()+100);assert.equal(await other.pauses.blockedUntil(bucket),deadline);
      await state.updateOne({_id:bucket},{$set:{until:new Date(0)}});
      await controlledResponsesRequest(modelName,key,{},transport,5000,{pauses:other.pauses});assert.equal(attempts,1);
    });
    await t.test('consulta de preço preserva o resumo e uma confirmação basta', async () => {
      const draft = draftFor([baseItem]);
      const c = await makeConversation('5594000000001', draft);
      await prepare(c, draft, 'resumo-preco', 'sent', new Date(Date.now() - 10000));
      await send(c, 'consulta-preco', 'Quanto fica tudo?');
      assert.match(sent.at(-1).text.body, /Total:/);
      assert.equal((await current(c)).aiDraft.quote.promptKey, 'bot:resumo-preco');
      await send(c, 'confirma-preco', 'sim, pode enviar!');
      assert.match(sent.at(-1).text.body, /Pedido #.* enviado à loja/);
      await send(c, 'confirma-preco', 'sim, pode enviar!');
      assert.equal((await buyerOrders(c)).length, 1);
    });

    await t.test('resumo longo bloqueia confirmação antecipada até enviar a última parte', async () => {
      const configurable = await model(Product).create({
        restaurantId, categoryId: category._id, name: 'Lanche artesanal especial da casa com finalização na chapa', price: 20,
        addonGroups: Array.from({ length: 4 }, (_, i) => ({
          name: 'Complemento ' + i, min: 1, max: 1,
          addons: [{ name: 'Complemento artesanal da casa com ingredientes selecionados e preparo especial', price: 0 }],
        })),
      });
      const addons = configurable.addonGroups.map(group => ({ groupId: String(group._id), addonId: String(group.addons[0]._id) }));
      const draft = draftFor(Array.from({ length: 15 }, (_, i) => ({
        productId: String(configurable._id), quantity: 1, addons,
        observation: 'Separar os opcionais e identificar a embalagem individual com o número ' + i,
      })));
      const c = await makeConversation('5594000000002', draft);
      const complete = await prepare(c, draft, 'resumo-longo', 'pending');
      const firstIndex = sent.length;
      const connection = await model(WhatsappConnection).findOne({ restaurantId }).select('+encryptedToken').lean();
      await service.processConversation(connection, c._id);
      const afterFirst = await messages.findOne({ key: 'bot:resumo-longo' }).select('+acceptedTextParts').lean();
      assert.equal(afterFirst.status, 'pending');
      assert.equal(afterFirst.sentAt, undefined);
      assert.equal(afterFirst.acceptedTextParts.length, 1);
      await ingest(c, 'resumo-longo-antes', 'sim, pode enviar!');
      await drain();
      const parts = sent.slice(firstIndex, -1).map(part => part.text.body);
      assert.ok(parts.length >= 2);
      assert.ok(parts.every(part => part.length <= 4096));
      assert.equal(parts.join(''), complete);
      assert.match(sent.at(-1).text.body, /antes de enviar a revisão/);
      assert.equal((await buyerOrders(c)).length, 0);

      await send(c, 'resumo-longo-pedir', 'resumo');
      assert.match(sent.at(-1).text.body, /Posso enviar o pedido/);
      await send(c, 'resumo-longo-confirmar', 'sim, pode enviar!');
      assert.equal((await buyerOrders(c)).length, 1);
    });

    await t.test('uma interrupção anterior ao checkout libera o carrinho para revisão', async () => {
      const code = '001122AA';
      const draft = { ...draftFor([baseItem]), stage: 'confirm', quote: { code, expires: Date.now() + 600000 } };
      const c = await makeConversation('5594000000003', draft);
      await conversations.updateOne({ _id: c._id }, { $set: {
        'aiDraft.pendingKey': 'wa-ai:' + c._id + ':' + code,
        'aiDraft.pendingPhase': 'CLAIMED', 'aiDraft.pendingStartedAt': new Date(),
      } });
      await send(c, 'recuperar-claim', 'novo pedido');
      const recovered = await current(c);
      assert.equal(recovered.aiDraft, undefined);
      assert.equal(recovered.aiCheckoutRetryKey, undefined);
      assert.match(sent.at(-1).text.body, /Vamos começar um novo pedido/);
      assert.equal((await buyerOrders(c)).length, 0);
    });

    await t.test('confirmação legada incerta reutiliza a chave original após nova revisão', async () => {
      const code = '001133BB';
      const draft = { ...draftFor([baseItem]), stage: 'confirm', quote: { code, expires: Date.now() - 600000 }, updatedAt: Date.now() - 7200000 };
      const c = await makeConversation('5594000000004', draft);
      const pendingKey = 'wa-ai:' + c._id + ':' + code;
      await conversations.updateOne({ _id: c._id }, { $set: { 'aiDraft.pendingKey': pendingKey } });
      await send(c, 'recuperar-legado', 'Conseguiu verificar?');
      const recovered = await current(c);
      assert.equal(recovered.aiDraft.pendingKey, undefined);
      assert.equal(recovered.aiCheckoutRetryKey, pendingKey);
      assert.match(sent.at(-1).text.body, /Seus itens estão mantidos/);
      await send(c, 'revisar-legado', 'resumo');
      assert.notEqual((await current(c)).aiDraft.quote.code, code);
      await send(c, 'confirmar-legado', 'sim, pode enviar!');
      const stored = await buyerOrders(c);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].idempotencyKey, pendingKey);
      assert.equal((await current(c)).aiCheckoutRetryKey, undefined);
    });

    await t.test('pedido que aparece após a conferência é reconhecido sem duplicação', async () => {
      const code = '001144CC';
      const draft = { ...draftFor([baseItem]), stage: 'confirm', quote: { code, expires: Date.now() - 600000 }, updatedAt: Date.now() - 7200000 };
      const c = await makeConversation('5594000000006', draft);
      const pendingKey = 'wa-ai:' + c._id + ':' + code;
      await conversations.updateOne({ _id: c._id }, { $set: { 'aiDraft.pendingKey': pendingKey } });
      await send(c, 'recuperar-antes-do-commit', 'Conseguiu verificar?');
      await send(c, 'revisar-antes-do-commit', 'resumo');

      const checkout = app.get(OrdersService);
      const input = { ...draftFor([baseItem]), phone: c.customerPhone, customerName: c.customerName };
      const quote = await checkout.quote(String(restaurantId), input, 'AI');
      const original = await checkout.create(String(restaurantId), { ...input, confirmedPricing: quote }, undefined, pendingKey, 'AI');
      await send(c, 'confirmar-apos-commit', 'sim, pode enviar!');

      const stored = await buyerOrders(c);
      assert.deepEqual(stored.map(order => order.orderNumber), [original.orderNumber]);
      assert.ok(sent.at(-1).text.body.includes(original.orderNumber));
      assert.equal((await current(c)).aiCheckoutRetryKey, undefined);
    });

    await t.test('opções além da posição 30 e o 11º grupo chegam ao pedido', async () => {
      const configurable = await model(Product).create({
        restaurantId, categoryId: category._id, name: 'Lanche personalizado', price: 20,
        addonGroups: Array.from({ length: 11 }, (_, i) => ({
          name: 'Grupo ' + (i + 1), required: true, min: 1, max: 1,
          addons: Array.from({ length: i === 0 ? 45 : 1 }, (_, j) => ({ name: 'Sabor teste ' + (j + 1), price: 0 })),
        })),
      });
      const draft = draftFor([]);
      draft.choicePurpose = 'purchase';
      draft.pendingLine = { productId: String(configurable._id), quantity: 1, addons: [], doneGroups: [] };
      const c = await makeConversation('5594000000005', draft);
      const [live] = await ai.catalog(restaurantId, '', [], [String(configurable._id)]);
      const initial = await ai.advanceLine(c.toObject(), draft, live, shop, 'https://menu.example.test/loja-teste');
      assert.match(initial.text, /Há mais opções/);
      await send(c, 'opcoes-pagina-3', 'página 3');
      assert.match(sent.at(-1).text.body, /5\. Sabor teste 45/);
      assert.match(sent.at(-1).text.body, /Página 3 de 3/);
      await send(c, 'opcoes-escolhe-45', '5');
      assert.equal((await current(c)).aiDraft.pendingLine.addons[0].addonId, String(configurable.addonGroups[0].addons[44]._id));
      for (let i = 2; i <= 11; i++) await send(c, 'grupo-' + i, 'Sabor teste 1');
      assert.match(sent.at(-1).text.body, /Posso enviar o pedido/);
      await send(c, 'confirmar-11-grupos', 'sim, pode enviar!');
      const stored = await buyerOrders(c);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].items[0].addons.length, 11);
    });
    if(process.env.MF_CHECKOUT_BENCH==='1'){
      await t.test('carga de confirmações com pedidos reais no Mongo descartável',async()=>{
        const {measure}=require('./support/medir-checkout.cjs');
        await measure({service,orders,messages,draft:draftFor([baseItem]),makeConversation,prepare,ingest,checkout:app.get(OrdersService)});
      });
    }
  } finally {
    global.fetch = nativeFetch;
    await orders.db.dropDatabase();
    await app.close();
  }
});
