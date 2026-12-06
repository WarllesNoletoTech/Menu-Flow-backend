const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = p => fs.readFileSync(path.join(__dirname, p), 'utf8');

test('manual-only route contract removes self-service endpoints and restricts connection changes to SUPER_ADMIN', () => {
  const source = read('../src/whatsapp/whatsapp.controller.ts');
  assert.doesNotMatch(source, /embedded-signup|SignupDto|disconnectOwn/);
  assert.match(source, /@Post\('admin\/stores\/:id\/connection'\) @Roles\(Role\.SUPER_ADMIN\)/);
  assert.match(source, /@Delete\('admin\/stores\/:id\/connection'\) @Roles\(Role\.SUPER_ADMIN\)/);
  assert.match(source, /@Patch\('settings'\)/);
  assert.match(source, /@Post\('conversations\/:id\/messages'\)/);
});
test('old signup environment variables cannot enable self-service in the service', () => {
  const source = read('../src/whatsapp/whatsapp.service.ts');
  assert.doesNotMatch(source, /embeddedSignup|signupConfig|WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID|WHATSAPP_APP_ID/);
  assert.match(source, /async connect\(/);
  assert.match(source, /async disconnect\(/);
  assert.match(source, /encryptToken\(input\.accessToken/);
  assert.match(source, /sendWithTestRecipientFallback/);
});
test('merchant view requests admin connection and keeps automatic replies and conversation management', () => {
  const source = read('../../Menu-Flow-frontend/app/empresa/whatsapp/page.tsx');
  assert.doesNotMatch(source, /WhatsappSignup|embedded-signup|connectionSource|settings\?\.signup/);
  assert.match(source, /Solicite ao administrador a conexão/);
  assert.match(source, /Respostas automáticas/);
  assert.match(source, /Conversas/);
});
