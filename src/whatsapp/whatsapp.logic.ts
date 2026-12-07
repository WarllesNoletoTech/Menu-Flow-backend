import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'crypto';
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
export function wantsHuman(text: string) {
  const value = normalize(text).replace(/[!?.,]+$/g, '').trim();
  return ['4','atendente','humano','falar com a loja','falar com atendente','falar com um atendente','atendimento humano','suporte'].includes(value)
    || /^(?:(?:eu )?(?:quero|gostaria de|preciso|posso|pode|podem) (?:falar|conversar) com (?:um |uma |o |a )?(?:atendente|humano|pessoa|loja|responsavel)|(?:me )?chama(?:r)? (?:um |uma |o |a )?(?:atendente|humano|pessoa)|quero (?:um |uma )?(?:atendente|atendimento humano))(?: por favor)?$/.test(value);
}
export function isFixedBotCommand(text: string) {
  const value = normalize(text).replace(/[!?.,]+$/g, "").trim();
  return wantsHuman(text) || ["1", "2", "3", "4", "5", "oi", "ola", "opa", "oie", "bom dia", "boa tarde", "boa noite", "menu", "inicio", "oi tudo bem", "ola tudo bem", "cardapio", "cardapo", "menu digital", "cardapio digital", "ver cardapio", "pedido", "pedir", "fazer pedido", "quero fazer um pedido", "horario", "horarios", "endereco", "que horas abre", "esta aberto", "estao abertos", "localizacao", "entrega", "retirada", "taxa", "taxa de entrega", "delivery", "faz entrega", "sair", "parar", "stop", "atendente", "humano", "falar com a loja", "falar com atendente", "falar com um atendente", "atendimento humano", "suporte"].includes(value);
}
export function botReply(text: string, data: {
  name: string; menuUrl: string; customerName?: string; greeting?: string; handoffText?: string; deliveryText?: string;
  address?: string; mapUrl?: string; openingHours: BusinessDay[]; timezone?: string;
  open: boolean; deliveryEnabled: boolean; pickupEnabled: boolean;
}) {
  const value = normalize(text).replace(/[!?.,]+$/g, '').trim();
  if (['sair', 'parar', 'stop'].includes(value)) return { text: 'Tudo bem! Atendimento automático pausado. Se quiser voltar, envie MENU.', optedOut: true };
  if (wantsHuman(text)) return { text: data.handoffText?.trim() || 'Claro! Vou chamar alguém da nossa equipe. 😊 Assim que estiver disponível, a pessoa continua o atendimento por aqui.', human: true };
  if (['2', 'horario', 'horarios', 'endereco', 'que horas abre', 'esta aberto', 'estao abertos', 'localizacao'].includes(value)) {
    const days = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
    const status = openingStatus(data.openingHours, data.timezone || 'America/Sao_Paulo');
    const hours = [...data.openingHours].sort((a,b) => a.dayOfWeek-b.dayOfWeek).map(day => `${days[day.dayOfWeek]}: ${day.isOpen ? day.periods.map(p => `${p.openTime} às ${p.closeTime}`).join(' / ') : 'fechado'}`).join('\n');
    return { text: `${!data.open ? 'Estamos com os pedidos pausados no momento.' : status.isOpen === null ? 'Confira nossos horários e disponibilidade.' : status.isOpen ? 'Estamos abertos! 😊' : 'Estamos fechados no momento.'}\n\n${hours || 'Horários ainda não informados.'}\n\n📍 ${data.address || 'Endereço ainda não informado.'}${data.mapUrl ? `\n${data.mapUrl}` : ''}` };
  }
  if (['3', 'entrega', 'retirada', 'taxa', 'taxa de entrega', 'delivery', 'faz entrega'].includes(value)) return { text: `${data.deliveryEnabled ? '🛵 Fazemos entregas! Confira a taxa para seu endereço no cardápio.' : 'Entrega não está habilitada.'}\n${data.pickupEnabled ? '📦 Você também pode retirar na loja.' : 'Retirada indisponível no momento.'}${data.deliveryText?.trim() ? `\n${data.deliveryText.trim()}` : ''}${data.deliveryEnabled && data.menuUrl && !data.deliveryText?.includes(data.menuUrl) ? `\n${data.menuUrl}` : ''}` };
  if (['1', 'cardapio', 'pedido', 'pedir', 'menu digital', 'cardapio digital', 'ver cardapio', 'fazer pedido', 'quero fazer um pedido', 'cardapo'].includes(value)) return { text: `Confira o cardápio e escolha o que mais gosta! 😋\n${data.menuUrl}\n\nSe precisar de ajuda, envie 4.` };
  const name = data.customerName?.trim().split(/\s+/)[0]?.slice(0,30);
  const greeting = ['oi','ola','opa','oie','bom dia','boa tarde','boa noite','menu','inicio','oi tudo bem','ola tudo bem'].includes(value);
  const state = openingStatus(data.openingHours,data.timezone||'America/Belem');
  const closed = !data.open || state.isOpen===false ? '\nEstamos fora do horário de pedidos ou com os pedidos pausados.' : '';
  // The options stay available, but unknown questions do not repeat the greeting or link.
  const options = '1 — Cardápio\n2 — Horários e endereço\n3 — Entrega e retirada\n4 — Falar com a loja\n5 — Acompanhar pedido';
  if (!greeting) return { text: `Posso te ajudar com estas opções 😊\n${options}` };
  const custom = data.greeting?.trim();
  const intro = custom || `Oi${name?`, ${name}`:''}! 👋 Que bom ter você por aqui na ${data.name}!`;
  // Do not append another menu URL when the merchant already included one.
  const hasLink = /https?:\/\//i.test(intro);
  return { text: `${intro}${closed}${!hasLink && data.menuUrl ? `\n🍽️ ${data.menuUrl}` : ''}\n\nComo posso te ajudar? Digite uma opção:\n${options}` };
}
