import { affirmative } from './whatsapp-ai.logic';
import { commerceLanguage } from './whatsapp-language';
import { finalizeRequest, shortYes } from './whatsapp-cart-edit';

export const QUALITY_LESSONS = {
 CLARIFICATION: 'Se não entendeu, faça uma pergunta específica sobre a última escolha. Não repita a lista ou a saudação.',
 CART_COMPLAINT: 'Quando o cliente disser que o pedido está errado, acolha e pergunte o que corrigir; não avance ao pagamento.',
 CART_EDIT: 'Trocar significa substituir, não adicionar. Remover um adicional não remove o produto nem os outros adicionais.',
 CONFIRMATION_REVIEW: 'Só interprete confirmação no contexto da revisão atual. Preserve o resumo quando a resposta for ambígua.',
 FALLBACK: 'Não reinicie o pedido ao falhar. Preserve o contexto e peça apenas a informação indispensável.',
 UNVERIFIED_LANGUAGE: 'Use somente linguagem social neutra e perguntas genéricas; fatos comerciais são apresentados pelo backend.',
 PROVIDER_FAILURE: 'Preserve o estado do atendimento em caso de falha técnica e retome a informação pendente.',
 ADDON_CLARIFICATION: 'Consulte o grupo de opções pendente. Se o nome for inequívoco, não peça que o cliente confirme a mesma escolha novamente.',
} as const;
export type QualityCode=keyof typeof QUALITY_LESSONS;
export const qualityCodes=Object.keys(QUALITY_LESSONS) as QualityCode[];
export function qualityLessons(rows:readonly unknown[]):string[]{
 const codes=new Set<QualityCode>();
 for(const row of rows.slice(0,40)){if(!row||typeof row!=='object')continue;const events=(row as {aiQualityEvents?:unknown}).aiQualityEvents;if(!Array.isArray(events))continue;for(const e of events){if(typeof e==='string'&&Object.hasOwn(QUALITY_LESSONS,e))codes.add(e as QualityCode);}}
 return [...codes].slice(0,6).map(code=>QUALITY_LESSONS[code]);
}
export function orderAuthorization(text:string):boolean{
 // Questions, negatives and mixed requests never authorize an irreversible operation.
 if(/[?？]/u.test(text))return false;
 const s=commerceLanguage(text).replace(/[.!]+$/g,'').replace(/[,;]+/g,' ').replace(/\s+/g,' ').trim();
 return affirmative(text)||shortYes(text)||finalizeRequest(text)||/^(?:pd mandar|pd enviar|pd fechar|pd confirmar|isso mesmo|isso msm|isso ai|fechou|fechou sim|sim sim|ss|sim pode sim|pode mandar ai|pode enviar ai|manda bala|tudo certinho|tudo certinho pode mandar)(?: por favor)?$/.test(s)||/^(?:sim )?(?:pode (?:enviar|mandar|fechar|confirmar|finalizar|fazer|prosseguir)|manda|envia|fecha|confirma|finaliza)(?: (?:o |meu |o meu )?pedido)?(?: (?:ai|sim|por favor))?$/.test(s)||/^(?:tudo certo|ta certo|esta certo|sim|isso mesmo)(?: pode (?:enviar|mandar|fechar|confirmar|finalizar)(?: o pedido)?)$/.test(s);
}
export function noMoreItems(text:string):boolean{return /^(?:nada|nada mais|so isso|somente isso|e so|so isso mesmo|nao quero mais nada|nao preciso de mais nada|por enquanto so isso|nao obrigado|nao obrigada)[.! ]*$/.test(commerceLanguage(text).replace(/[,;]+/g,' ').replace(/\s+/g,' '));}
export function audioPolicy(previousKey:unknown,currentKey:string){const handoff=typeof previousKey==='string'&&previousKey.length>0&&previousKey!==currentKey;return {human:handoff,text:handoff?'Vou encaminhar seu atendimento para nossa equipe. Se puder, descreva o que precisa por texto.':'Pode me mandar sua mensagem por texto, por favor? 😊 Não consigo ouvir áudios por aqui.'};}
