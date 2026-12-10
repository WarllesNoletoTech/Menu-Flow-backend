const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WhatsappAiService } = require('../dist/whatsapp/whatsapp-ai.service');
const { splitWhatsappText } = require('../dist/whatsapp/whatsapp-text');
const { AI_MODELS } = require('../dist/whatsapp/whatsapp-ai-routing');

test('mensagem é dividida sem perder texto ou cortar emoji', () => {
  const text = 'a'.repeat(4095) + '🍕' + 'b'.repeat(200) + '\n' + 'c'.repeat(4080);
  const parts = splitWhatsappText(text);
  assert.ok(parts.every(part => part.length <= 4096));
  assert.ok(parts.every(part => !/[\uD800-\uDBFF]$/u.test(part)));
  assert.equal(parts.join(''), text);
  assert.deepEqual(splitWhatsappText('Oi!'), ['Oi!']);
});

test('híbrido escolhe um modelo com cota para concluir a ferramenta', async () => {
  const names = ['OPENAI_API_KEY','WHATSAPP_AI_MODEL','WHATSAPP_AI_AGENT_ENABLED','WHATSAPP_AI_ORDER_PILOT','WHATSAPP_AI_AGENT_MAX_STEPS','WHATSAPP_AI_FIRST'];
  const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, {
    OPENAI_API_KEY: 'synthetic-test-key', WHATSAPP_AI_MODEL: AI_MODELS.luna,
    WHATSAPP_AI_AGENT_ENABLED: 'true', WHATSAPP_AI_ORDER_PILOT: 'true',
    WHATSAPP_AI_AGENT_MAX_STEPS: '2', WHATSAPP_AI_FIRST: 'true',
  });
  const nativeFetch = global.fetch;
  const calls = [];
  const reservations = [];
  global.fetch = async (url, options) => {
    assert.equal(new URL(url).hostname, 'api.openai.com');
    calls.push(JSON.parse(options.body));
    const first = calls.length === 1;
    return Response.json({ status: 'completed', usage: { input_tokens: 100, output_tokens: 20 },
      output: first
        ? [{ type: 'function_call', name: 'consultar_carrinho', arguments: '{}', call_id: 'test-call' }]
        : [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ intent: 'CLARIFY', productIds: [], items: [] }) }] }],
    });
  };
  try {
    const settings = { findById: () => ({ select: () => ({ lean: async () => ({ aiEnabled: true, aiModelMode: 'HYBRID' }) }) }) };
    const usage = {
      countDocuments: async query => {
        if (query.model) return reservations.filter(entry => entry.model === query.model).length;
        return (query.kind ? 5 : 0) + reservations.length;
      },
      create: async entry => { reservations.push(entry); },
      updateOne: async () => undefined,
    };
    const ai = new WhatsappAiService(settings, {}, {}, {}, {}, {}, {}, {}, usage, {});
    const c = { _id: 'b'.repeat(24), restaurantId: 'a'.repeat(24) };
    const plan = await ai.infer(c, { text: 'Quero uma pizza meio de calabresa e meia de queijo', key: 'tool-turn' }, [], [], { items: [] });
    assert.equal(plan.intent, 'CLARIFY');
    assert.deepEqual(calls.map(call => call.model), [AI_MODELS.luna, AI_MODELS.luna]);
    assert.deepEqual(calls.map(call => call.tool_choice), ['auto', 'none']);
    assert.deepEqual(reservations.map(entry => entry.key), ['tool-turn', 'agent:1:tool-turn']);
    assert.equal(ai.turnCapacity.size, 0);
  } finally {
    global.fetch = nativeFetch;
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});
