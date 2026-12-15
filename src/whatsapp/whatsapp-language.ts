/** Search/intent normalization only. Keep the original message, address, name and observation intact. */
export function foldLanguage(text:string):string {
 return text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim().replace(/\s+/g,' ');
}
const shorthand:Record<string,string>={qro:'quero',kero:'quero',keria:'queria',vcs:'voces',vc:'voce',ceis:'voces',qnt:'quanto',qto:'quanto',qnts:'quantos',qtos:'quantos',qnto:'quanto',pfv:'por favor',pfvr:'por favor',pff:'por favor',tbm:'tambem',tb:'tambem',agr:'agora',nn:'nao',n:'nao',s:'sim',obg:'obrigado',vlw:'valeu',refri:'refrigerante',refris:'refrigerantes'};
export function commerceLanguage(text:string):string {
 // Single-letter size/number/address tokens must not be rewritten globally.
 return foldLanguage(text).replace(/\b(?:qro|kero|keria|vcs|vc|ceis|qnt|qto|qnts|qtos|qnto|pfv|pfvr|pff|tbm|tb|agr|nn|obg|vlw)\b/g,w=>shorthand[w])
 .replace(/^(?:n|nn)\s+(?=quero\b)/,'nao ').replace(/\b(?:me ve|me arruma|me manda|me traz|manda ai|bota ai|coloca ai|separa ai)\b/g,'quero')
 .replace(/\b(?:pra|pro)\b/g,w=>w==='pra'?'para':'para o')
 .replace(/\b(?:aq|msm|ksa)\b/g,w=>w==='aq'?'aqui':w==='msm'?'mesmo':'casa');
}
/** Exact transactional shorthand only; never globally expand ambiguous one-letter inputs. */
export function checkoutLanguage(text:string):string {
 const v=foldLanguage(text).replace(/[!?.,]+$/g,'').trim();
 const exact:Record<string,string>={'nn':'nao','n':'nao','pra entregar':'entrega','pra entrega':'entrega','para entregar':'entrega','quero pra entregar':'entrega','qro pra entrega':'entrega','qro entrega':'entrega','manda entregar':'entrega','manda aqui em casa':'entrega','pode entregar aqui':'entrega','vou buscar':'retirada','vou pegar':'retirada','vou retirar':'retirada','vou passar ai':'retirada','pego ai':'retirada','busco ai':'retirada','pra retirar':'retirada','pra retirada':'retirada','pra buscar':'retirada','qro retirar':'retirada','pago no pix':'pix','pago via pix':'pix','pago em pix':'pix','pix na entrega':'pix','no debito':'debito','no credito':'credito','pago no debito':'debito','pago no credito':'credito','pago em dinheiro':'dinheiro','no dinheiro':'dinheiro','n precisa de troco':'sem troco','nn precisa de troco':'sem troco','sem troco pfv':'sem troco'};
 if(Object.hasOwn(exact,v))return exact[v];
 // Only unambiguous edits; preserve all other original lexical information.
 return v.replace(/^(?:qro|kero)\b/,'quero').replace(/^troca\b/,'trocar').replace(/^tira\b/,'tirar').replace(/^remove\b/,'remover').replace(/^muda\b/,'mudar');
}
// Recognize entire social-only messages, including combined greetings. Do not swallow a request.
const greetingWord = /^(?:oi+|oi+e+|ola+|opa+|e ai|eae|eai|fala|salve|bom dia|boa tarde|boa noite)(?= |$)/;
const socialWord = /^(?:td bem|tudo bem|blz|beleza|tudo certo|como vai|como voce esta|como voces estao)(?= |$)/;
export function casualGreeting(text:string):boolean {
 let rest=foldLanguage(text).replace(/[👋😊🙂😁😄😀☺\uFE0F]/gu,' ').replace(/[!?.,;:]+/g,' ').replace(/\s+/g,' ').trim();
 if(!rest||rest.length>160)return false;
 let greeted=false;
 while(rest){
  const match=greetingWord.exec(rest)||(greeted?socialWord.exec(rest):null);
  if(!match)return false;
  if(greetingWord.test(rest))greeted=true;
  rest=rest.slice(match[0].length).trim();
 }
 return greeted;
}
export function casualThanks(text:string):boolean {
 const s=foldLanguage(text).replace(/[🙏😊🙂🙌❤️👍\uFE0F]+/gu,' ').trim();
 return /^(?:(?:muito|mto) )?(?:vlw|valeu|obg|obrigado|obrigada|brigado|brigada|agradecido|agradecida)(?:[, ]+(?:pela ajuda|pela atencao|pelo atendimento|viu))?[!?., ]*$/.test(s);
}

// Only reported receipt of an incorrect/incomplete order is unambiguous.
// A complaint about the current summary belongs to cart review.
export function deliveredOrderProblem(text:string):boolean {
 if(/[?？]/u.test(text))return false;
 const s=foldLanguage(text).replace(/[!.,;:]+/g,' ').replace(/\s+/g,' ').trim()
  .replace(/^(?:(?:oi+e*|ola+|opa|bom dia|boa tarde|boa noite) )+/,'');
 return /^(?:(?:o |o meu |meu )?pedido (?:chegou|veio) (?:errado|incompleto|trocado|faltando(?: .+)?)|(?:eu )?recebi (?:um |o |meu |o meu )?pedido (?:errado|incompleto|trocado))$/.test(s)
  && !/\b(?:nao|mas|porem|ja resolvi)\b/.test(s);
}

// Require a request directed to a person. Mentioning an employee, ordering for
// four people or declining help must not interrupt an order.
const person = /^(?:um |uma |o |a )?(?:atendente|humano|ser humano|pessoa|gerente|responsavel|loja|equipe|suporte|alguem|atendimento humano)(?: (?:real|de verdade|human[ao]|do atendimento|(?:ai )?da (?:loja|equipe)))?$/;
const askToTalk = /^(?:(?:eu )?(?:quero|queria|gostaria de|preciso|prefiro|posso|consigo|pode|podem|poderia|tem como|da pra|da para) )?(?:falar|conversar) (?:com|c\/) /;
const askToConnect = /^(?:(?:voce |voces )?(?:pode|podem|poderia|consegue|tem como) )?(?:me )?(?:cham(?:a|e|ar)|pass(?:a|e|ar)|transf(?:ere|ira|erir)|encaminh(?:a|e|ar)) (?:me )?(?:(?:para|pra|pro|com) )?/;
export function declinesHuman(text:string):boolean {
 const s=foldLanguage(text).replace(/[!?.,]+/g,' ').replace(/\s+/g,' ').trim();
 return /^(?:eu )?nao (?:quero|preciso de|precisa (?:me )?(?:chamar|passar|transferir)|me (?:passe|passa|transfira|transfere)) (?:falar com |pra |para |pro )?(?:um |uma |o |a )?(?:atendente(?: humano)?|atendimento humano|humano|pessoa|alguem)(?: por favor)?$/.test(s);
}
export function casualHuman(text:string):boolean {
 const raw=foldLanguage(text).replace(/[🙏👋😊🙂\uFE0F]/gu,' ').replace(/\b(?:qro|kero|keria|vc|vcs|pfv|pfvr|pff|nn)\b/g,w=>shorthand[w]);
 // A separate explicit request can follow a problem description.
 const clause=/[,.!?:;]\s*(?=(?:eu )?(?:quero|queria|preciso|prefiro) (?:falar|conversar) com |me (?:passa|transfere|encaminha|chama) )/.exec(raw);
 const start=clause && !/\b(?:nao|nunca)\s*$/.test(raw.slice(0,clause.index)) ? clause.index+1 : 0;
 let s=raw.slice(start).replace(/[!?.,;:]+/g,' ').replace(/\s+/g,' ').trim()
  .replace(/^(?:(?:oi+e*|ola+|opa|bom dia|boa tarde|boa noite|tudo bem|por favor) )+/,'')
  .replace(/(?: por favor| ai| agora)+$/,'');
 if(/^(?:eu )?nao quero (?:mais )?(?:(?:falar|conversar) com )?(?:o |a |um |uma )?(?:robo|bot|ia|assistente virtual|atendimento automatico)$/.test(s))return true;
 s=s.replace(/ (?:sobre|a respeito d[eo]|por causa d[eo]) (?:o |a |meu |minha |o meu |a minha )?(?:pedido|entrega|compra|pagamento|reembolso)\b.*$/,'');
 if(/^(?:atendente(?: humano)?|humano|atendimento humano|suporte|atendimento com (?:uma )?pessoa|pessoa real|(?:preciso de |quero )?ajuda humana|tem (?:algum |um )?atendente(?: disponivel)?|tem alguem(?: ai)? (?:pra|para) me atender)$/.test(s))return true;
 if(/^(?:eu )?(?:quero|queria|prefiro|preciso de|gostaria de) (?:um |uma )?(?:atendente(?: humano)?|atendimento humano|atendimento com (?:uma )?pessoa|humano|ser humano|pessoa real|pessoa de verdade)(?: de verdade)?$/.test(s))return true;
 const request=askToTalk.exec(s)||askToConnect.exec(s)||/^(?:me )?(?:bota|coloca|poe) (?:pra|para) (?:falar|conversar) com /.exec(s);
 return !!request && person.test(s.slice(request[0].length));
}
// Product aliases are spelling/usage hints, not authorization to substitute products.
export function foodSpellings(text:string):string {return text.replace(/\b(?:mucarela|mussarela|mozarela|mozzarella)\b/g,'mussarela').replace(/\b(?:catupiri|catupiry)\b/g,'catupiry').replace(/\b(?:calabreza|calabresa)\b/g,'calabresa').replace(/\b(?:esfirra|esfiha|esfirras|esfihas)\b/g,'esfiha').replace(/\b(?:hot dog|hotdog|cachorro[- ]quente)\b/g,'cachorro quente').replace(/\b(?:milkshake|milk shake|milk-shake)\b/g,'milk shake');}
