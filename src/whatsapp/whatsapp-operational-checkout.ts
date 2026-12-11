import { checkoutFacts, orderWithCheckout, type CheckoutFacts } from './whatsapp-intelligence';
import { fulfillmentTypo } from './whatsapp-checkout-context';
import { checkoutCommand } from './whatsapp-ai.logic';
import { choiceNumbers } from './whatsapp-choice';
import { explicitAddressFragment } from './whatsapp-address';

export const checkoutAgentEnabled=()=>process.env.WHATSAPP_AI_FULL_AGENT!=='false';
const noArgs=(name:string,description:string)=>({type:'function',name,description,strict:true,parameters:{type:'object',additionalProperties:false,properties:{},required:[]}});
const enumArg=(name:string,description:string,key:string,values:string[])=>({type:'function',name,description,strict:true,parameters:{type:'object',additionalProperties:false,properties:{[key]:{type:'string',enum:values}},required:[key]}});
export const checkoutTools=[
 noArgs('consultar_checkout','Consulta o estado do checkout: dados presentes, campos faltantes, opções e resumo. Não retorna dados pessoais.'),
 enumArg('definir_entrega','Propõe modalidade solicitada pelo cliente. Só aceita escolha comprovada no texto atual. Não cria pedido.','modalidade',['DELIVERY','PICKUP']),
 enumArg('definir_pagamento','Propõe forma de pagamento solicitada pelo cliente. Não confirma recebimento de dinheiro.','metodo',['PIX','CASH','CREDIT_CARD','DEBIT_CARD']),
 noArgs('definir_endereco','Solicita que o backend use somente o endereço recebido na mensagem atual. Não envie nem invente endereço como argumento.'),
 noArgs('consultar_taxa_entrega','Calcula valores oficiais do checkout simulado, se modalidade e endereço exigido estiverem disponíveis. Use SHOW_QUOTE para informar valores sem alterar o carrinho.'),
 noArgs('consultar_historico','Consulta resumo dos pedidos anteriores autorizados deste cliente nesta loja. Não revela endereço, telefone ou tokens. Use SHOW_HISTORY para listar sem repetir.'),
 noArgs('consultar_pedido','Consulta status do pedido associado à conversa verificada. Não realiza alteração.'),
 noArgs('finalizar_pedido','Solicita revisão e cálculo oficial do pedido. Nunca cria o pedido nem autoriza confirmação. Retorne REVIEW_ORDER ou APPLY_DRAFT/APPLY_CHECKOUT se houver mudanças.'),
 noArgs('enviar_cardapio','Solicita envio do cardápio cadastrado. Retorne MENU. O backend envia os arquivos, não esta ferramenta.'),
 noArgs('transferir_atendimento','Solicita atendimento humano. Retorne HUMAN se o cliente solicitou ou existe necessidade real. Não altera a conversa.'),
 {type:'function',name:'consultar_produto',description:'Consulta um produto pelo ID já retornado pelo catálogo, incluindo preço e opções.',strict:true,parameters:{type:'object',additionalProperties:false,properties:{produtoId:{type:'string'}},required:['produtoId']}},
];
export const checkoutGuide=`CHECKOUT OPERACIONAL: consulte consultar_checkout para saber o que falta, sem obrigar uma sequência. Use definir_entrega, definir_pagamento e definir_endereco somente quando o cliente realmente informou esses dados. O backend usa a mensagem original, nunca dados privados inventados pelo modelo. Se uma escolha foi aceita pela ferramenta, retorne APPLY_CHECKOUT (sem productIds/items) para aplicar somente checkout, ou APPLY_DRAFT se também simulou mudanças no carrinho. Em caso de dados faltantes, use a pergunta contextual; não invente. consultar_taxa_entrega calcula valores oficiais apenas quando possível; retorne SHOW_QUOTE para consulta de valores sem alterar o pedido. consultar_historico permite verificar compras autorizadas; retorne SHOW_HISTORY para listar compras sem montar novo pedido; REPEAT_RECENT solicita recuperação, nunca adicione um pedido antigo pelo ID de um cliente. consultar_pedido para TRACK. finalizar_pedido solicita revisão oficial; REVIEW_ORDER apenas prepara o resumo. A autorização de criar pedido sempre depende da resposta REAL do cliente a um resumo válido, nunca da ferramenta. enviar_cardapio e transferir_atendimento apenas solicitam ações, use MENU/HUMAN. Não exponha resultados internos ou dados pessoais. Não use ferramentas desnecessárias se a intenção já for clara. `;
export type CheckoutProposal={facts?:CheckoutFacts;useAddress?:boolean};
export type CheckoutToolReply={intent:'SHOW_QUOTE'|'SHOW_HISTORY'|'TRACK';text:string};
export type CheckoutToolHandler=(name:string,args:Record<string,unknown>,items:unknown[],proposal:CheckoutProposal)=>Promise<{output:unknown;proposal?:CheckoutProposal;reply?:CheckoutToolReply}>;
export function validCheckoutArgs(name:string,args:Record<string,unknown>){const tool=checkoutTools.find(t=>t.name===name);if(!tool)return false;const keys=Object.keys(args);if(name==='definir_entrega')return keys.length===1&&typeof args.modalidade==='string'&&['DELIVERY','PICKUP'].includes(args.modalidade);if(name==='definir_pagamento')return keys.length===1&&typeof args.metodo==='string'&&['PIX','CASH','CREDIT_CARD','DEBIT_CARD'].includes(args.metodo);if(name==='consultar_produto')return keys.length===1&&typeof args.produtoId==='string'&&/^[a-f0-9]{24}$/i.test(args.produtoId);return keys.length===0;}
/** Ground a tool mutation in actual input, never in a model-generated address/payment. */
export function authorizedCheckoutFacts(raw:string,stage?:string,choices?:string[]):CheckoutFacts|null{
 const direct=checkoutFacts(raw)||orderWithCheckout(raw)?.facts;if(direct)return direct;
 const typo=fulfillmentTypo(raw,stage);if(typo)return {fulfillment:typo==='entrega'?'DELIVERY':'PICKUP'};
 if(/[?？]/u.test(raw))return null;
 const nums=choiceNumbers(raw);let command=checkoutCommand(raw);
 if(nums?.length===1&&choices&&['fulfillment','payment'].includes(stage||'')&&nums[0]>0&&nums[0]<=choices.length)command=choices[nums[0]-1];
 if(command==='entrega'||command==='retirada')return {fulfillment:command==='entrega'?'DELIVERY':'PICKUP'};
 const method=/^pagamento (PIX|CASH|CREDIT_CARD|DEBIT_CARD)$/i.exec(command)?.[1]?.toUpperCase() as CheckoutFacts['paymentMethod'];
 if(method)return {paymentMethod:method};return null;
}
export function checkoutProjection(d:{stage?:string;items?:readonly unknown[];fulfillment?:string;paymentMethod?:string;address?:unknown;locationAsked?:boolean;needsChange?:boolean;customerName?:string;pendingLine?:unknown;quote?:unknown;pendingKey?:string},hasName=false){return {etapa:d.stage||'conversation',itens:d.items?.length||0,modalidade:d.fulfillment||null,pagamento:d.paymentMethod||null,enderecoInformado:!!d.address,localizacaoRespondida:!!d.locationAsked,trocoDefinido:typeof d.needsChange==='boolean',nomeInformado:hasName||!!d.customerName,itemEmMontagem:!!d.pendingLine,resumoDisponivel:!!d.quote,confirmacaoEmProcessamento:!!d.pendingKey};}

/** Keep raw private address in the backend and strip only a recognized checkout suffix. */
export function localAddressInput(raw:string){const combined=orderWithCheckout(raw);return combined&&explicitAddressFragment(combined.order)?combined.order:raw;}
