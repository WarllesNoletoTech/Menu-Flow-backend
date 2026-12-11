const test = require('node:test');
const assert = require('node:assert/strict');
const { affirmative } = require('../dist/whatsapp/whatsapp-ai.logic');
const { choiceNumbers, exactAddonChoices } = require('../dist/whatsapp/whatsapp-choice');
const { exactCartEdit } = require('../dist/whatsapp/whatsapp-cart-edit');
const { privacyCommand, acceptOffer, repeatRequest } = require('../dist/whatsapp/whatsapp-personalization');
const { historyReference } = require('../dist/whatsapp/whatsapp-history');
const { burstText, selectBurst, joinBurst } = require('../dist/whatsapp/whatsapp-turn-context');

const id = n => n.toString(16).padStart(24, '0');
const addon = { id: id(3), name: 'Calabresa', priceCents: 0 };
const group = { id: id(2), name: 'Sabores', min: 1, max: 2, mode: 'MAX', addons: [addon] };
const product = { id: id(1), name: 'Coca-Cola 1 Litro', priceCents: 1000, groups: [] };

test('an interrogative acknowledgement never authorizes an existing proposal', () => {
  for (const raw of ['sim?', 'pode confirmar?', 'isso mesmo?', 'ok?', 'sim？', 'sim, mas tira a borda', 'não pode mandar', 'se tiver desconto pode mandar']) assert.equal(affirmative(raw), false, raw);
  for (const raw of ['sim', 'pode confirmar!', 'isso mesmo', 'ok.', 'blz!']) assert.equal(affirmative(raw), true, raw);
});

test('a question about a numbered option or flavor is not a selection', () => {
  for (const raw of ['1?', 'opção dois?', 'pode ser a 2?', '1 e 2?', '1？']) assert.equal(choiceNumbers(raw), null, raw);
  for (const raw of ['Calabresa?', 'quero calabresa?', 'Calabresa？']) assert.equal(exactAddonChoices(raw, group), null, raw);
  assert.deepEqual(choiceNumbers('opção dois.'), [2]);
  assert.deepEqual(exactAddonChoices('quero calabresa!', group), [addon]);
});

test('destructive exact cart edits treat both supported question marks consistently', () => {
  const items = [{ productId: product.id, quantity: 1, addons: [] }];
  for (const raw of ['tira Coca-Cola 1 Litro?', 'tira Coca-Cola 1 Litro？', 'não quero mais Coca-Cola 1 Litro?']) assert.equal(exactCartEdit(raw, items, [product]), null, raw);
  assert.deepEqual(exactCartEdit('tira Coca-Cola 1 Litro!', items, [product]), { index: 0, replacement: null });
});

test('questions cannot grant or revoke history permission', () => {
  for (const raw of ['ativar memória?', 'pode lembrar meus pedidos?', 'aceito a memória?', 'ativar memória？', 'esqueça meus dados?']) assert.equal(privacyCommand(raw), null, raw);
  assert.equal(privacyCommand('pode lembrar meus pedidos!'), 'ALLOW');
  assert.equal(privacyCommand('esqueça meus dados!'), 'FORGET');
});

test('questions cannot accept an offer or silently repeat a historical purchase', () => {
  for (const raw of ['sim?', 'pode incluir?', '1?', 'sim？']) assert.equal(acceptOffer(raw), false, raw);
  for (const raw of ['repete meu último pedido?', 'quero repetir o mesmo pedido?', 'repete o de sempre?', 'penúltimo?']) {
    assert.equal(repeatRequest(raw), false, raw);
    assert.equal(historyReference(raw, 'America/Belem'), undefined, raw);
  }
  assert.equal(acceptOffer('pode incluir!'), true);
  assert.equal(repeatRequest('repete meu último pedido!'), true);
  assert.equal(historyReference('repete o de sempre!', 'America/Belem').kind, 'FAVORITE');
});

test('a short question is a burst barrier and never absorbs the next independent choice', () => {
  const now = Date.now();
  const row = (key, text, offset) => ({ key, text, direction: 'IN', incomingKind: 'text', status: 'pending', createdAt: new Date(now + offset), sentAt: new Date(now + offset) });
  for (const text of ['Calabresa?', 'Calabresa？', 'sim？']) {
    const first = row('first', 'quero pizza', 0), question = row('question', text, 100), choice = row('choice', 'quero frango', 200);
    assert.equal(burstText(question), false, text);
    const preceding = selectBurst([first, question, choice], 1800, now + 300);
    assert.deepEqual(preceding.rows.map(value => value.key), ['first'], text);
    assert.equal(preceding.wait, false, text);
    const current = selectBurst([question, choice], 1800, now + 300);
    assert.deepEqual(current.rows.map(value => value.key), ['question'], text);
    assert.equal(current.wait, false, 'a question must not wait for the burst window');
    assert.equal(joinBurst(current.rows), text);
    const following = selectBurst([choice], 1800, now + 2200);
    assert.deepEqual(following.rows.map(value => value.key), ['choice']);
    assert.equal(joinBurst(following.rows), 'quero frango');
  }
});
