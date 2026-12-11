const assert = require('node:assert/strict');
const { test } = require('node:test');
const { WhatsappAiService } = require('../dist/whatsapp/whatsapp-ai.service');
const { AI_MODELS } = require('../dist/whatsapp/whatsapp-ai-routing');

const final = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text',
  text: JSON.stringify({ intent: 'CLARIFY', productIds: [], items: [], question: '', social: '' }) }] }],
  usage: { input_tokens: 10, output_tokens: 10 } };
const tool = { status: 'completed', output: [{ type: 'function_call', name: 'consultar_carrinho',
  arguments: '{}', call_id: 'local-call-1', id: 'local-function-1' }], usage: { input_tokens: 10, output_tokens: 10 } };

async function scenario(onFirstResponse, betweenTurns) {
  const env = { OPENAI_API_KEY: 'synthetic-only', WHATSAPP_AI_MODEL: 'configured-model', WHATSAPP_AI_FIRST: 'true',
    WHATSAPP_AI_ORDER_PILOT: 'true', WHATSAPP_AI_AGENT_ENABLED: 'true', WHATSAPP_AI_OPERATIONAL_AGENT: 'true' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const oldFetch = global.fetch;
  Object.assign(process.env, env);
  const stored = { aiEnabled: true, aiModelMode: 'CONFIGURED', aiBudget: { daily: 100, monthly: 100, conversation: 20 } };
  const reads = [], usages = [], models = [];
  let guardChecks = 0;
  const service = new WhatsappAiService({ findById: () => ({ select(fields) { reads.push(fields); return this; },
    lean: async () => structuredClone(stored) }) }, {}, {}, {}, {}, {}, {}, {}, {
    countDocuments: async () => usages.length,
    create: async value => { usages.push(value); }, updateOne: async () => ({}),
  }, {});
  service.lessons = async () => [];
  const context = { _id: 'b'.repeat(24), restaurantId: 'a'.repeat(24),
    aiAssertActive: async () => { guardChecks++; } };
  global.fetch = async (_, options) => {
    models.push(JSON.parse(options.body).model);
    if (models.length === 1 && onFirstResponse) {
      onFirstResponse(stored);
      return new Response(JSON.stringify(tool), { status: 200 });
    }
    return new Response(JSON.stringify(final), { status: 200 });
  };
  try {
    const result = await service.infer(context, { key: 'message-1', text: 'Pode explicar as opções?' }, [], [], { items: [] });
    let secondResult;
    if (betweenTurns) {
      betweenTurns(stored);
      secondResult = await service.infer(context, { key: 'message-2', text: 'Pode explicar outra opção?' }, [], [], { items: [] });
    }
    return { result, secondResult, reads, usages, models, guardChecks };
  } finally {
    global.fetch = oldFetch;
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
}

test('one fresh settings query replaces three reads without changing the configured model or turn checks', async () => {
  const result = await scenario();
  assert.equal(result.result.intent, 'CLARIFY');
  assert.deepEqual(result.reads, ['aiEnabled aiBudget aiModelMode']);
  assert.deepEqual(result.models, ['configured-model']);
  assert.equal(result.usages.length, 1);
  assert.ok(result.guardChecks >= 2);
});

test('a tool continuation sees an administrative disablement before another provider call', async () => {
  const result = await scenario(stored => { stored.aiEnabled = false; });
  assert.deepEqual(result.reads, ['aiEnabled aiBudget aiModelMode', 'aiEnabled aiBudget aiModelMode']);
  assert.equal(result.models.length, 1);
  assert.equal(result.usages.length, 1);
  assert.equal(result.result, null);
});

test('a tool continuation applies a reduced conversation budget from its fresh snapshot', async () => {
  const result = await scenario(stored => { stored.aiBudget.conversation = 1; });
  assert.deepEqual(result.reads, ['aiEnabled aiBudget aiModelMode', 'aiEnabled aiBudget aiModelMode']);
  assert.equal(result.models.length, 1);
  assert.equal(result.usages.length, 1);
  assert.equal(result.result, null);
});

test('a new turn on the same service honors the current model preference without a settings cache', async () => {
  const result = await scenario(undefined, stored => { stored.aiModelMode = 'PREMIUM'; });
  assert.equal(result.result.intent, 'CLARIFY');
  assert.equal(result.secondResult.intent, 'CLARIFY');
  assert.deepEqual(result.reads, ['aiEnabled aiBudget aiModelMode', 'aiEnabled aiBudget aiModelMode']);
  assert.deepEqual(result.models, ['configured-model', AI_MODELS.astra]);
  assert.equal(result.usages.length, 2);
});
