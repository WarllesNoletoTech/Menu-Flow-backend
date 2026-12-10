const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const dist=process.env.MENUFLOW_AUDIT_DIST||path.join(__dirname,'../dist');
const {privacyCommand}=require(path.join(dist,'whatsapp/whatsapp-personalization'));

test('direct memory revocation accepts the compound conversational request and courtesy',()=>{
 for(const text of ['Esquece meus dados e não usa meus pedidos antigos pra me recomendar nada.','Apague meus dados, por favor.','Por favor, remova minhas preferências.','Pode apagar minha memória.'])assert.equal(privacyCommand(text),'FORGET',text);
});
test('explicit objections to reuse revoke history without requiring an erasure keyword',()=>{
 for(const text of ['Não usa meus pedidos antigos','Não use mais meus pedidos anteriores.','Por favor, não utilize meu histórico de pedidos para fazer recomendações.'])assert.equal(privacyCommand(text),'FORGET',text);
});
test('negated erasure never becomes permission to forget or erase an order',()=>{
 for(const text of ['Não esquece meus dados.','Não apague meus dados','Não quero que esqueça minhas preferências','Não apague meu pedido','Apague meu pedido'])assert.equal(privacyCommand(text),null,text);
});
test('questions, hypothetical discussion and quoted commands do not revoke memory',()=>{
 for(const text of ['Se eu disser esqueça meus dados, o que acontece?','Esquecer meus dados é o comando certo?','Como apagar minha memória?','Esqueça meus dados?','"Esqueça meus dados" é só um exemplo.','Quando eu pedir para esquecer meus dados, vocês apagam os pedidos?'])assert.equal(privacyCommand(text),null,text);
});
test('a contradictory or explanatory clause prevents unintended revocation',()=>{
 for(const text of ['Apague meus dados, mas não agora.','Esqueça meus dados. Era só um exemplo.','Esquece meus dados e não apague meus dados.'])assert.equal(privacyCommand(text),null,text);
});
test('legacy privacy commands remain valid without broadening opt-in permission',()=>{
 for(const text of ['Esqueça meus dados!','esquecer meus dados','não lembre meus pedidos','desativar memória','apagar memória','esquecer minhas preferências'])assert.equal(privacyCommand(text),'FORGET',text);
 for(const text of ['pode lembrar meus pedidos','aceito a memória','ativar memória'])assert.equal(privacyCommand(text),'ALLOW',text);
 for(const text of ['não quero ativar memória','se eu ativar memória, o que acontece?','pode lembrar meus pedidos e usar dados de outra loja'])assert.equal(privacyCommand(text),null,text);
});
