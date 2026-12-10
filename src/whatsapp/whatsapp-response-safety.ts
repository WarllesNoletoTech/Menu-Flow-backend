/** RC10.4: only neutral, fact-free language may cross the free-text boundary. */
const normalize=(text:string)=>text.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/ +/g,' ').trim();
function neutralText(value:unknown,max:number):string|undefined{
 if(typeof value!=='string')return;
 const text=value.trim();
 if(text.length<3||text.length>max||! /^[\p{L} ,.!?😊🙂👋]+$/u.test(text))return;
 return text;
}
const questions=new Set([
 'qual tipo de produto voce procura?', 'voce prefere algo doce ou salgado?',
 'pode me dizer qual das opcoes anteriores voce prefere?', 'qual opcao voce prefere?',
 'qual dessas opcoes voce prefere?', 'qual produto voce procura?', 'qual produto voce prefere?',
 'o que voce gostaria de pedir?', 'o que voce gostaria de alterar?', 'o que deseja alterar?',
 'o que deseja corrigir no pedido?', 'qual item voce deseja alterar?', 'qual item voce deseja remover?',
 'qual tamanho voce prefere?', 'qual sabor voce prefere?', 'qual quantidade voce deseja?',
 'qual das opcoes voce prefere?', 'pode me explicar melhor?', 'pode me contar um pouco mais?',
 'como posso ajudar?', 'como posso te ajudar?', 'qual forma prefere?',
]);
export function neutralQuestion(value:unknown):string|undefined{
 const q=neutralText(value,160);return q&&questions.has(normalize(q))?q:undefined;
}
export function neutralSocial(intent:string,value:unknown):string|undefined{
 const text=neutralText(value,130);if(!text)return;
 const s=normalize(text).replace(/(?: [😊🙂👋])+$/u,'').trim();
 const pattern=intent==='GREETING'?/^(?:oi+e*|ola|opa|fala|salve|e ai|bom dia|boa tarde|boa noite)[!.]?(?:(?:,|[!.])? (?:como posso (?:te )?ajudar(?: hoje)?\?|tudo bem\?|que bom ter voce por aqui[!.]?))?$/:
 intent==='THANKS'?/^(?:por nada|de nada|imagina|eu que agradeco|obrigad[oa]|valeu|disponha)[!.]?(?:(?:,|[!.])? (?:se precisar, estou por aqui|estou por aqui)[!.]?)?$/:
 intent==='WAIT'?/^(?:claro|combinado|tranquilo|tudo bem|sem pressa|beleza|sem problema|pode ficar a vontade)[!.]?(?:(?:,|[!.])? (?:sem pressa|estou por aqui|quando voltar, podemos continuar)[!.]?)?$/:undefined;
 return pattern?.test(s)?text:undefined;
}
