import { casualGreeting, casualHuman, casualThanks, declinesHuman, deliveredOrderProblem } from './whatsapp-language';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { casualWait, conversationalReply, operationalQuestion } from './whatsapp-conversation';
import { openingStatus } from '../restaurants/business-hours';
import type { BusinessDay } from '../common/schemas';

export function validSignature(body: Buffer | undefined, signature: string | undefined, secret: string) {
  if (!body || !secret || !/^sha256=[a-f0-9]{64}$/.test(signature || '')) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(expected, Buffer.from(signature!.slice(7), 'hex'));
}
export function encryptToken(token: string, key: string) {
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('Configure WHATSAPP_ENCRYPTION_KEY com 64 caracteres hexadecimais.');
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(value => value.toString('base64')).join('.');
}
export function decryptToken(value: string, key: string) {
  const [iv, tag, data] = value.split('.').map(part => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv);
  decipher.setAuthTag(tag); return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
export function withinWindow(date: Date | undefined, now = Date.now()) {
  return Boolean(date && date.getTime() <= now + 300000 && now - date.getTime() < 24 * 60 * 60 * 1000);
}
export function normalize(text: string) { return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase(); }
export const MESSAGE_STYLE_VERSION = 2;
export const DEFAULT_MESSAGES = {
  greeting: 'Oi! 👋 Que bom ter você por aqui!',
  deliveryText: 'Você pode consultar a taxa para seu endereço no cardápio digital.',
  handoffText: 'Claro! 😊 Já avisei a equipe. Assim que alguém estiver disponível, vai continuar por aqui.',
};
// Legacy text may contain a stale URL or a long menu. Preserve it in storage until the merchant saves new text.
export function shortMessage(value: unknown, fallback = '', limit = 160) {
  const text = typeof value === 'string' ? value.replace(/https?:\/\/[^\s]+/gi, '').replace(/\s+/g, ' ').trim() : '';
  return text && text.length <= limit ? text : fallback;
}
export function messageTemplates(c: {messageStyleVersion?: number; greeting?:string; deliveryText?:string; handoffText?:string} | null | undefined) {
  if(c?.messageStyleVersion !== MESSAGE_STYLE_VERSION) return {...DEFAULT_MESSAGES};
  return { greeting:shortMessage(c.greeting, DEFAULT_MESSAGES.greeting), deliveryText:shortMessage(c.deliveryText,DEFAULT_MESSAGES.deliveryText), handoffText:shortMessage(c.handoffText, DEFAULT_MESSAGES.handoffText) };
}
export function publicMenuBase(value=process.env.WHATSAPP_PUBLIC_MENU_URL) {
  try {const url=new URL(value||'https://www.menuflowapps.com');
    if(!['https:', ...(process.env.NODE_ENV==='production'?[]:['http:'])].includes(url.protocol)||url.username||url.password)throw Error();
    if(['menuflowapps.com','www.menuflowapps.com','menuflowexpress.vercel.app'].includes(url.hostname))return 'https://www.menuflowapps.com';
    return url.origin;
  }catch{return 'https://www.menuflowapps.com';}
}
export function publicMenuUrl(slug:string){return `${publicMenuBase()}/${encodeURIComponent(slug)}`;}
export function menuHint(url:string){return url?`\nCardápio digital: ${url}`:'';}
export function wantsHuman(text: string) {
  return /^4[!?.,]*$/.test(text.trim()) || casualHuman(text) || deliveredOrderProblem(text);
}
/** A standalone request for the actual menu files/link, not an order or a numeric checkout answer. */
export function requestedMenuKind(text:string):'all'|'files'|'digital'|undefined {
  let v=normalize(text).replace(/[!?.,;:]+/g,' ').replace(/\s+/g,' ').trim();
  v=v.replace(/^(?:oi|ola|opa|bom dia|boa tarde|boa noite) /,'').replace(/(?: por favor| pfv| pfvr| pff| de novo| novamente)+$/,'').trim();
  v=v.replace(/^(?:eu )?(?:(?:quero|qro|kero|queria|gostaria de|posso|pode|podem|poderia) )?(?:(?:me )?(?:ver|receber|manda|mandar|mande|envia|enviar|envie|mostrar|mostra|mostre|passa|passar|passe) )?(?:(?:so|somente|apenas) )?(?:(?:o|a|os|as|seu|seus|sua|um|uma) )?/,'').trim();
  v=v.replace(/\b(?:cardapoi|carpdapio|cardapioo+|cardpio)\b/g,'cardapio');
  if(/^(?:cardapio|cardapo|menu)$/.test(v))return 'all';
  if(/^(?:cardapio|cardapo|menu) (?:digital|online|on-line|em link)$/.test(v)||/^(?:link|site) (?:do |de )?(?:cardapio|menu)(?: digital)?$/.test(v))return 'digital';
  if(/^(?:cardapio|cardapo|menu) (?:fisico|em (?:foto|fotos|imagem|imagens|pdf|arquivo|arquivos)|pdf|foto|imagem|impresso)$/.test(v)||/^(?:foto|fotos|imagem|imagens|pdf|arquivo|arquivos) (?:do |de )?(?:cardapio|menu)$/.test(v))return 'files';
  return undefined;
}
export function isMenuRequest(text:string){if(requestedMenuKind(text)&&normalize(text).replace(/[!?.,]+$/g,'')!=='menu')return true;const v=normalize(text).replace(/[!?.,]+$/g,'');return ['1','cardapio','cardapo','menu digital','cardapio digital','ver cardapio','pedido','pedir','fazer pedido','quero fazer um pedido'].includes(v)||/^(?:(?:eu )?(?:quero|gostaria de|posso|pode|poderia) )?(?:ver|receber|mandar|enviar|me mandar|me enviar|mostrar|me mostrar) (?:o |seu |meu )?(?:cardapio|menu)(?: digital)?(?: por favor)?$/.test(v);}
export function isGreeting(text:string){return casualGreeting(text)||/^(?:oi|ola|opa|oie|bom dia|boa tarde|boa noite|oi tudo bem|ola tudo bem|menu|inicio)[!?., ]*$/.test(normalize(text));}
export function isFixedBotCommand(text: string) {
  const value = normalize(text).replace(/[!?.,]+$/g, '').trim();
  return wantsHuman(text)||isMenuRequest(text)||isGreeting(text)||['2','3','5','horario','horarios','endereco','que horas abre','esta aberto','estao abertos','localizacao','entrega','retirada','taxa','taxa de entrega','delivery','faz entrega','sair','parar','stop'].includes(value);
}
export type BotData = {
  name: string; menuUrl: string; customerName?: string; greeting?: string; handoffText?: string; deliveryText?: string;
  address?: string; mapUrl?: string; openingHours: BusinessDay[]; timezone?: string;
  open: boolean; deliveryEnabled: boolean; pickupEnabled: boolean;
};
export function greetingReply(data:BotData, ai=false, pilot=false){
  const name=data.customerName?.trim().split(/\s+/)[0]?.slice(0,30); const custom=shortMessage(data.greeting);
  const intro=custom && custom!==DEFAULT_MESSAGES.greeting?custom:`Oi${name&&/\p{L}{2}/u.test(name)?`, ${name}`:''}! 👋 Que bom ter você por aqui!`;
  const state=openingStatus(data.openingHours,data.timezone||'America/Belem');
  const closed=!data.open||state.isOpen===false?'\nEstamos sem receber pedidos no momento.':'';
  return `${intro} Sou ${ai?'a IA de atendimento':'o assistente virtual'} da ${data.name}. ${pilot&&!closed?'O que você gostaria de pedir?':'Como posso ajudar?'}${closed}${menuHint(data.menuUrl)}\nSe preferir, é só pedir um atendente.`;
}
export function botReply(text: string, data: BotData) {
  const value = normalize(text).replace(/[!?.,]+$/g, '').trim();
  if (['sair', 'parar', 'stop'].includes(value)) return { text: 'Tudo bem! Pausei o atendimento automático. Quando quiser voltar, é só mandar MENU.', optedOut: true };
  if (wantsHuman(text)) {
    const handoff = shortMessage(data.handoffText,DEFAULT_MESSAGES.handoffText);
    const problem = handoff === DEFAULT_MESSAGES.handoffText && deliveredOrderProblem(text);
    return { text: problem ? 'Sinto muito pelo problema com o pedido. Encaminhei sua mensagem para a equipe da loja conferir por aqui.' : handoff, human: true };
  }
  if (declinesHuman(text)) return { text: 'Tudo bem, seguimos por aqui. Como posso ajudar?' };
  if (casualThanks(text)) return { text: conversationalReply('THANKS', {})! };
  if (casualWait(text)) return { text: conversationalReply('WAIT', {})! };
  const question = operationalQuestion(text);
  if (question === 'HOURS' || ['2', 'horario', 'horarios', 'endereco', 'que horas abre', 'esta aberto', 'estao abertos', 'localizacao'].includes(value)) {
    const days = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
    const status = openingStatus(data.openingHours, data.timezone || 'America/Belem');
    const hours = [...data.openingHours].sort((a,b) => a.dayOfWeek-b.dayOfWeek).map(day => `${days[day.dayOfWeek]}: ${day.isOpen ? day.periods.map(p => `${p.openTime}–${p.closeTime}`).join(' / ') : 'fechado'}`).join('\n');
    return { text: `${!data.open ? 'Estamos com os pedidos pausados.' : status.isOpen === null ? 'Confira nossos horários.' : status.isOpen ? 'Estamos abertos! 😊' : 'Estamos fechados no momento.'}\n${hours || 'Horários ainda não informados.'}\n📍 ${data.address || 'Endereço ainda não informado.'}${data.mapUrl ? `\n${data.mapUrl}` : ''}${menuHint(data.menuUrl)}` };
  }
  if (question === 'DELIVERY' || ['3', 'entrega', 'retirada', 'taxa', 'taxa de entrega', 'delivery', 'faz entrega'].includes(value)) return { text: `${data.deliveryEnabled ? '🛵 Fazemos entregas!' : 'Entrega não está habilitada.'} ${data.pickupEnabled ? 'Você pode retirar na loja.' : 'Retirada indisponível.'}${data.deliveryEnabled&&shortMessage(data.deliveryText)?`\n${shortMessage(data.deliveryText)}`:''}${menuHint(data.menuUrl)}` };
  if (isMenuRequest(text)) return { text: `Confira o cardápio digital e escolha o que mais gosta! 😋${menuHint(data.menuUrl)}\nSe quiser ajuda, é só pedir um atendente.` };
  if (isGreeting(text)) return {text:greetingReply(data)};
  return {text:`Posso ajudar com o cardápio, horários, entrega ou acompanhar um pedido. 😊${menuHint(data.menuUrl)}\nSe quiser falar com alguém, é só pedir um atendente.`};
}
