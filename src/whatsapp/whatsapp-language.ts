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
export function casualThanks(text:string):boolean {return /^(?:vlw|valeu|obg|obrigado|obrigada|brigado|brigada|agradecido|agradecida)(?:[, ]+(?:pela ajuda|pela atencao|viu))?[!?., ]*$/.test(foldLanguage(text));}
export function casualHuman(text:string):boolean {return /^(?:chama|chame|me chama|me passa|passa|quero falar com|qro falar com|preciso falar com) (?:um |uma |o |a )?(?:atendente|responsavel|gerente|pessoa|humano|alguem da loja)(?: (?:pfv|pfvr|por favor))?[!?., ]*$/.test(foldLanguage(text));}
// Product aliases are spelling/usage hints, not authorization to substitute products.
export function foodSpellings(text:string):string {return text.replace(/\b(?:mucarela|mussarela|mozarela|mozzarella)\b/g,'mussarela').replace(/\b(?:catupiri|catupiry)\b/g,'catupiry').replace(/\b(?:calabreza|calabresa)\b/g,'calabresa').replace(/\b(?:esfirra|esfiha|esfirras|esfihas)\b/g,'esfiha').replace(/\b(?:hot dog|hotdog|cachorro[- ]quente)\b/g,'cachorro quente').replace(/\b(?:milkshake|milk shake|milk-shake)\b/g,'milk shake');}
