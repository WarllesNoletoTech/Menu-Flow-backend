const test=require('node:test');const assert=require('node:assert/strict');
const {botReply,wantsHuman}=require('../dist/whatsapp/whatsapp.logic');
const data={name:'Loja A',menuUrl:'https://menu.example/loja-a',customerName:'João Silva',openingHours:[],open:true,deliveryEnabled:true,pickupEnabled:true};
test('default greeting is short, personalized and links to the correct menu only once',()=>{const r=botReply('Oi',data);assert.match(r.text,/João/);assert.match(r.text,/Loja A/);assert.equal(r.text.split(data.menuUrl).length-1,1);assert.ok(r.text.length<340);});
test('custom greeting is preserved without a duplicated menu link',()=>{const r=botReply('Olá',{...data,greeting:'Oi, veja '+data.menuUrl});assert.equal(r.text.split(data.menuUrl).length-1,1);});
test('unrecognized question gives a short answer and canonical menu without repeating greeting',()=>{const r=botReply('O que vocês vendem?',data);assert.doesNotMatch(r.text,/João/);assert.equal(r.text.split(data.menuUrl).length-1,1);});
test('natural requests for a human are recognized without matching unrelated sentences',()=>{for(const text of ['4','Quero falar com um atendente!','Me chama um atendente','Quero atendimento humano','Gostaria de conversar com uma pessoa']){assert.equal(wantsHuman(text),true);assert.equal(botReply(text,data).human,true);}assert.equal(wantsHuman('Quero uma pizza'),false);assert.equal(botReply('SAIR',data).optedOut,true);});
test('delivery and pickup replies respect actual settings',()=>{const r=botReply('3',{...data,deliveryEnabled:false,pickupEnabled:false});assert.match(r.text,/Entrega não está habilitada/);assert.match(r.text,/Retirada indisponível/);assert.equal(r.text.split(data.menuUrl).length-1,1);});

test('legacy templates are replaced automatically without retaining obsolete URLs',()=>{const {messageTemplates,publicMenuBase,greetingReply}=require('../dist/whatsapp/whatsapp.logic');const defaults=messageTemplates({greeting:'Antigo https://menuflowexpress.vercel.app/loja',handoffText:'Antigo'});assert.doesNotMatch(defaults.greeting,/Antigo/);assert.equal(publicMenuBase('https://menuflowexpress.vercel.app'), 'https://www.menuflowapps.com');assert.equal(publicMenuBase('https://menuflowapps.com/'), 'https://www.menuflowapps.com');const r=greetingReply({...data,...defaults},true,true);assert.match(r,/IA de atendimento/);assert.match(r,/atendente/);assert.equal(r.split(data.menuUrl).length-1,1);assert.ok(r.length<250);});
test('new short templates are editable but cannot inject a stale URL',()=>{const {messageTemplates}=require('../dist/whatsapp/whatsapp.logic');const m=messageTemplates({messageStyleVersion:2,greeting:'Olá! https://velho.example/loja',deliveryText:'a'.repeat(500),handoffText:'Já vou chamar alguém.'});assert.equal(m.greeting,'Olá!');assert.equal(m.handoffText,'Já vou chamar alguém.');assert.ok(m.deliveryText.length<160);});
test('natural menu requests work for every merchant without AI',()=>{for(const text of ['Quero ver o cardápio','Pode me mandar o cardápio?','Me envia o cardápio']){const r=botReply(text,data);assert.match(r.text,/cardápio/);assert.equal(r.text.split(data.menuUrl).length-1,1);assert.ok(r.text.length<220);}});

test('pedido explícito de ajuda com saudação, motivo, frustração e abreviações',()=>{
 const handoffText='A equipe da loja vai continuar por aqui.';
 for(const text of ['Oi, quero falar com uma pessoa de verdade!','me passa pra alguém da loja pfv',
   'Prefiro falar com uma pessoa','me transfere pro atendente','pode chamar alguém aí da loja?',
   'Tô esperando faz tempo, quero falar com uma pessoa','Quero falar com atendente sobre meu pedido',
   'Preciso de ajuda humana','Não quero falar com o robô, me passa pra uma pessoa',
   'Boa noite! Pode me passar para o gerente, por favor?','Oi! Qro falar com o responsável pfvr 🙏',
   'Gostaria de um atendente','quero falar com alguém do atendimento','Preciso falar com um ser humano',
   'oi, quero atendimento com uma pessoa','atendente humano','tem alguém aí pra me atender?', 'não quero mais falar com o bot','atendimento humano por favor']){
   assert.equal(wantsHuman(text),true,text);
   assert.deepEqual(botReply(text,{...data,handoffText}),{human:true,text:handoffText},text);
 }
});

test('menções ao atendente, recusas e quantidades não param a automação',()=>{
 for(const text of ['não quero atendente','não quero falar com atendente','a atendente já me ajudou',
   'qual o nome da atendente?', 'não me transfere pro atendente', 'quero uma pizza para 4 pessoas',
   'quero falar sobre o pedido', 'me passa o cardápio', 'quero 4 pizzas', 'pode chamar o entregador?',
   'não, me passa pra um atendente não','me passa pra retirar na loja','o gerente fez meu pedido'])
  assert.equal(wantsHuman(text),false,text);
});

test('atendimento convencional responde à intenção sem reenviar o cardápio a cada interação',()=>{
 for(const text of ['obg pela ajuda 🙏','Muito obrigada pelo atendimento!','valeu 😊']){
  const reply=botReply(text,data);
  assert.match(reply.text,/Por nada/);
  assert.doesNotMatch(reply.text,/https|cardápio/);
 }
 assert.match(botReply('só um minuto',data).text,/quando precisar/);
 assert.doesNotMatch(botReply('valeu, quero duas pizzas',data).text,/Por nada/);
 assert.match(botReply('Oi, vocês entregam?',{...data,deliveryEnabled:false}).text,/Entrega não está habilitada/);
 assert.match(botReply('Que horas vocês abrem?',data).text,/Horários ainda não informados/);
 const closed=require('../dist/whatsapp/whatsapp.logic').greetingReply({...data,open:false},true,true);
 assert.match(closed,/sem receber pedidos/);
 assert.doesNotMatch(closed,/gostaria de pedir/);
});

test('pós-venda acolhe um problema na entrega sem prometer compensação nem confundir revisão de carrinho',()=>{
 for(const text of ['Boa noite, meu pedido veio errado!', 'O meu pedido chegou incompleto', 'Recebi o pedido trocado', 'Meu pedido veio faltando a batata']){
  const reply=botReply(text,data);
  assert.equal(reply.human,true,text);
  assert.match(reply.text,/Sinto muito.*equipe/);
  assert.doesNotMatch(reply.text,/estorno|reembolso|minutos|reenvio|cardápio/i);
 }
 for(const text of ['Meu pedido tá errado','Não foi isso que pedi','Meu pedido veio errado?', 'Meu pedido veio errado mas já resolvi','Se o pedido chegar errado, como faço?'])
  assert.equal(wantsHuman(text),false,text);
 assert.equal(botReply('Meu pedido veio errado',{...data,handoffText:'A equipe vai conferir.'}).text,'A equipe vai conferir.');
});

test('erros de digitação mantêm o formato do cardápio sem desviar outras perguntas', () => {
  const {requestedMenuKind}=require('../dist/whatsapp/whatsapp.logic');
  assert.equal(requestedMenuKind('Oi, manda o cardapoi em PDF pfv'), 'files');
  assert.equal(requestedMenuKind('me envia o link do cardpio?'), 'digital');
  assert.equal(requestedMenuKind('cardapiooo'), 'all');
  assert.equal(requestedMenuKind('o cardpio está com preço errado'), undefined);
});

test('transferências coloquiais não capturam recusa nem pedidos de produtos', () => {
  for (const text of ['me bota pra falar com uma pessoa de verdade', 'me coloca para conversar com um atendente pfv', 'tem como me passar pra um atendente?']) {
    assert.equal(wantsHuman(text), true, text);
  }
  for (const text of ['não me bota pra falar com um atendente', 'me coloca mais duas pizzas', 'me põe pra falar com o entregador']) {
    assert.equal(wantsHuman(text), false, text);
  }
});
