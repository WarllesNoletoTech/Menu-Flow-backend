'use strict';

// Tests the actual environment validation functions without starting NestJS,
// opening sockets, connecting MongoDB, or contacting external integrations.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../..');
const ts = require(path.join(root, 'node_modules/typescript'));

function loadFunctions(relative, selected) {
  const source = fs.readFileSync(path.join(root, relative), 'utf8');
  const ast = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const nodes = ast.statements.filter(node => ts.isFunctionDeclaration(node) && selected.includes(node.name?.text));
  assert.equal(nodes.length, selected.length, 'Expected actual function declarations must exist');
  return nodes.map(node => node.getText(ast)).join('\n');
}

const source = [
  loadFunctions('Menu-Flow-backend/src/common/mongo-uri-security.ts', ['assertSafeMongoUri']),
  loadFunctions('Menu-Flow-backend/src/app.module.ts', ['validateEnvironment']),
  loadFunctions('Menu-Flow-backend/src/common/cors.ts', ['corsOptions']),
  'module.exports = { assertSafeMongoUri, validateEnvironment, corsOptions };',
].join('\n');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const sandbox = { module: { exports: {} }, exports: {}, process: { env: {} } };
vm.runInNewContext(compiled, sandbox, { filename: 'actual-config-functions.js' });
const { assertSafeMongoUri, validateEnvironment, corsOptions } = sandbox.module.exports;
const environment = () => ({
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/menu_flow_phase1?replicaSet=rs0',
  JWT_SECRET: 'only-for-local-isolated-validation-no-live-account',
  FRONTEND_URL: 'https://menu-flow-phase1.example',
});

test('config: accepts explicit-host URI and complete production settings', () => {
  const input = environment();
  assert.equal(validateEnvironment(input), input);
});

test('config: strips URI edge whitespace before the connection factory reads it', () => {
  const input = environment();
  const expected = input.MONGODB_URI;
  input.MONGODB_URI = `  ${expected}  `;
  assert.equal(validateEnvironment(input).MONGODB_URI, expected);
});

test('config: rejects missing, empty and non-string MONGODB_URI', () => {
  for (const value of [undefined, '', '  ', null, 42]) {
    assert.throws(() => validateEnvironment({ ...environment(), MONGODB_URI: value }), /MONGODB_URI must be configured/);
  }
});

test('config: rejects missing, empty and non-string JWT_SECRET', () => {
  for (const value of [undefined, '', '  ', null, 42]) {
    assert.throws(() => validateEnvironment({ ...environment(), JWT_SECRET: value }), /JWT_SECRET must be configured/);
  }
});

test('config: rejects SRV discovery before any database connection', () => {
  assert.throws(() => validateEnvironment({ ...environment(), MONGODB_URI: 'mongodb+srv://cluster.example/menu_flow_phase1' }), /deve usar mongodb:\/\//);
});

test('config: enforces production FRONTEND_URL', () => {
  for (const value of [undefined, '', '  ', null]) {
    assert.throws(() => validateEnvironment({ ...environment(), FRONTEND_URL: value }), /FRONTEND_URL must be configured in production/);
  }
});

test('config: permits development without a deployed frontend origin', () => {
  const input = { ...environment(), NODE_ENV: 'development', FRONTEND_URL: undefined };
  assert.equal(validateEnvironment(input), input);
});

test('URI helper: rejects SRV, unsupported schemes and an empty value', () => {
  for (const value of ['mongodb+srv://cluster.example/test', 'https://example.com', undefined, '']) {
    assert.throws(() => assertSafeMongoUri(value));
  }
});

test('CORS: keeps only the configured origins for production', () => {
  const result = corsOptions(' https://one.example, https://two.example ', 'production');
  assert.equal(JSON.stringify(result.origin), JSON.stringify(['https://one.example', 'https://two.example']));
  assert.equal(result.credentials, true);
});

test('CORS: closes access without origins in production and uses localhost in development', () => {
  assert.equal(corsOptions(undefined, 'production').origin, false);
  assert.equal(JSON.stringify(corsOptions(undefined, 'development').origin), JSON.stringify(['http://localhost:3000']));
});

test('MongoDB recusa OIDC inclusive em parâmetros codificados sem expor credenciais', () => {
  for (const option of ['authMechanism=MONGODB-OIDC', 'tls=true&AUTH%4Dechanism=MONGODB%2DOIDC']) {
    assert.throws(() => assertSafeMongoUri('mongodb://127.0.0.1/db?' + option), /OIDC indisponível/);
  }
  const local = 'mongodb://127.0.0.1/db?authMechanism=SCRAM-SHA-256';
  assert.equal(assertSafeMongoUri(local), local);
});
