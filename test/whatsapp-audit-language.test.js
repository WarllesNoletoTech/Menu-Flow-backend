const {test} = require('node:test');
const assert = require('node:assert/strict');
const {casualWait} = require('../dist/whatsapp/whatsapp-conversation');
const {isCartEdit, exactCartEdit} = require('../dist/whatsapp/whatsapp-cart-edit');
const {WhatsappAiService} = require('../dist/whatsapp/whatsapp-ai.service');

for(const text of ['Calma, ainda tô escolhendo.', 'Peraí, tô vendo ainda', 'ainda estou decidindo', 'só tô olhando por enquanto']) {
  test('pausa explícita no atendimento — '+text,()=>assert.equal(casualWait(text),true));
}
for(const text of ['calma, troca a grande pela pequena','ainda tô escolhendo mas quero retirar a água','calma, quanto custa?','estou escolhendo o recheio de frango']) {
  test('pausa não engole outra intenção — '+text,()=>assert.equal(casualWait(text),false));
}
const product={id:'a'.repeat(24),name:'Suco de uva',groups:[],price:5};
const items=[{productId:product.id,quantity:1,addons:[]}];
for(const text of ['N quero mais o suco de uva não','nn quero mais o suco de uva','não quero mais o suco de uva não']) {
  test('retirada de item explicitamente nomeado — '+text,()=>{
    assert.equal(isCartEdit(text),true);
    assert.deepEqual(exactCartEdit(text,items,[product]),{index:0,replacement:null});
  });
}
test('duas linhas iguais exigem desambiguação',()=>{
  assert.equal(exactCartEdit('n quero mais o suco de uva não',[...items,...items],[product]),null);
});
test('pausa durante proposta mantém o estado e dispensa outra confirmação',async()=>{
  const draft={items:[],stage:'confirm',operationProposal:{id:'demo'},updatedAt:Date.now()};
  const service=new WhatsappAiService();
  service.config=async()=>({enabled:true,p:{retentionDays:7}});
  service.conversations={findOne:()=>({select:()=>({lean:async()=>({aiDraft:structuredClone(draft)})})})};
  service.ready=()=>true;
  service.orderPilot=()=>true;
  const reply=await service.respondCore({restaurantId:'store'}, {text:'Calma, ainda tô escolhendo.'},{},{});
  assert.equal(reply.source,'RULE');
  assert.doesNotMatch(reply.text,/\?|confirm|enviar/i);
  assert.match(reply.text,/pressa|precisar|voltar/);
});

