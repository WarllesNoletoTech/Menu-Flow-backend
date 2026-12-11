import { createHash } from 'node:crypto';
import { QUALITY_LESSONS, QualityCode } from './whatsapp-quality';

export const LEARNING_RETENTION_MS = 30 * 86400000;
export const LEARNING_BATCH_SIZE = 12;
export const LEARNING_LIST_LIMIT = 100;
export const LEARNING_CANDIDATE_LIMIT = 200;
export const learningCollectionEnabled = () => process.env.WHATSAPP_AI_LEARNING_ENABLED !== 'false';
export const learningNormalize = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();

const topics = {
  parking: { question: 'A loja tem estacionamento?', yes: 'Temos estacionamento.', no: 'Não temos estacionamento.', word: /\bestacionamento\b/ },
  wifi: { question: 'A loja tem Wi-Fi para clientes?', yes: 'Temos Wi-Fi para clientes.', no: 'Não temos Wi-Fi para clientes.', word: /\b(?:wi[ -]?fi|internet)\b/ },
  pets: { question: 'A loja aceita animais de estimação?', yes: 'Aceitamos animais de estimação.', no: 'Não aceitamos animais de estimação.', word: /\b(?:pets?|animais|cachorros?|cachorrinhos?|gatos?)\b/ },
  accessibility: { question: 'O local é acessível para pessoas com mobilidade reduzida?', yes: 'O local é acessível para pessoas com mobilidade reduzida.', no: 'O local não possui acesso adequado para pessoas com mobilidade reduzida.', word: /\b(?:acessivel|acessibilidade|mobilidade reduzida)\b/ },
  reservations: { question: 'A loja aceita reservas de mesa?', yes: 'Aceitamos reservas de mesa.', no: 'Não aceitamos reservas de mesa.', word: /\breservas?\b/ },
} as const;
type Topic = keyof typeof topics;

// Extraction is deliberately semantic and conservative: neither raw conversation
// text nor a user's arbitrary instruction becomes a knowledge-base instruction.
const sensitive = /[\d@<>]|https?:|www\.|\b(?:senha|password|token|cpf|cnpj|telefone|celular|whatsapp|email|e-mail|endereco|rua|avenida|bairro|cep|pix|cartao|dinheiro|preco|valor|custa|taxa|desconto|gratis|gratuito|horario|hoje|amanha|ontem|aberto|fechado|funciona|entrega|pedido|pagamento|estoque|produto|promocao|sistema|prompt|instrucoes|ignore|ignorar|desconsidere|finja|modelo|admin|nome|chamo|chama)\b/i;

function topicForQuestion(text: string): Topic | undefined {
  const s = learningNormalize(text).replace(/^[\s!.,]*(?:(?:oi|ola|bom dia|boa tarde|boa noite)[!,. ]+)?/, '').replace(/[?.!]+$/g, '').trim();
  if (!s || sensitive.test(s) || /\b(?:nao|sem)\b/.test(s)) return undefined;
  const prefix = '(?:(?:voces|a loja|o restaurante|o local) )?';
  if (new RegExp('^' + prefix + '(?:tem|possuem?|ha|existe) (?:um )?estacionamento(?: (?:proprio|para clientes|no local|ai))?$').test(s)) return 'parking';
  if (new RegExp('^' + prefix + '(?:tem|possuem?|oferecem?) (?:wi[ -]?fi|internet)(?: (?:para (?:os )?clientes|ai|no local))?$').test(s)) return 'wifi';
  if (new RegExp('^' + prefix + '(?:aceitam?|permitem?) (?:pets?|animais(?: de estimacao)?|cachorros?|gatos?)$').test(s) || /^posso levar (?:meu|minha|um|uma) (?:pet|cachorro|cachorrinho|gato)$/.test(s)) return 'pets';
  if (/^(?:(?:o local|a loja|o restaurante) )?e acessivel(?: para (?:pessoas com mobilidade reduzida|cadeirantes))?$/.test(s) || new RegExp('^' + prefix + '(?:tem|possui) acessibilidade$').test(s)) return 'accessibility';
  if (new RegExp('^' + prefix + '(?:aceitam?|fazem?) reservas?(?: de mesas?)?$').test(s)) return 'reservations';
  return undefined;
}

export type LearningExample = { question: string; answer: string; topic: Topic; fingerprint: string };
export function learningExample(question: unknown, answer: unknown): LearningExample | null {
  if (typeof question !== 'string' || typeof answer !== 'string' || question.length > 150 || answer.length > 400) return null;
  const topic = topicForQuestion(question);
  if (!topic) return null;
  const a = learningNormalize(answer).replace(/[!.]+$/g, '').trim();
  if (!a || sensitive.test(a) || /\b(?:mas|porem|exceto|somente|apenas|talvez|depende|ainda|se|desde|precisa|necessario|obrigatorio|tamanho|porte|area|externa|interna)\b/.test(a)) return null;
  // Only a simple yes/no answer or an explicit matching statement is accepted.
  const simpleYes = /^(?:sim|sim claro|claro|temos sim|aceitamos sim|pode sim)$/.test(a);
  const simpleNo = /^(?:nao|nao temos|nao aceitamos|infelizmente nao)$/.test(a);
  const statements: Record<Topic, { yes: RegExp; no: RegExp }> = {
    parking: { yes: /^(?:temos|possuimos) estacionamento$/, no: /^nao (?:temos|possuimos) estacionamento$/ },
    wifi: { yes: /^(?:temos|possuimos|oferecemos) wi[ -]?fi(?: para clientes)?$/, no: /^nao (?:temos|possuimos|oferecemos) wi[ -]?fi(?: para clientes)?$/ },
    pets: { yes: /^(?:aceitamos|permitimos) (?:pets|animais(?: de estimacao)?)$/, no: /^nao (?:aceitamos|permitimos) (?:pets|animais(?: de estimacao)?)$/ },
    accessibility: { yes: /^o local e acessivel(?: para pessoas com mobilidade reduzida)?$/, no: /^o local nao possui acesso adequado para pessoas com mobilidade reduzida$/ },
    reservations: { yes: /^aceitamos reservas(?: de mesa)?$/, no: /^nao aceitamos reservas(?: de mesa)?$/ },
  };
  const statement = a.replace(/^sim[, ]+/, '').replace(/^infelizmente[, ]+/, '');
  const explicitNo = statements[topic].no.test(statement);
  const explicitYes = statements[topic].yes.test(statement);
  if (!simpleYes && !simpleNo && !explicitNo && !explicitYes) return null;
  const canonicalAnswer = simpleNo || explicitNo ? topics[topic].no : topics[topic].yes;
  const canonicalQuestion = topics[topic].question;
  return { question: canonicalQuestion, answer: canonicalAnswer, topic,
    fingerprint: createHash('sha256').update(`${topic}\n${canonicalAnswer}`).digest('hex') };
}

export function learningQuestionTopic(question: string): string | undefined { return topicForQuestion(question); }
export function learningQualityCodes(value: unknown): QualityCode[] {
  return Array.isArray(value) ? [...new Set(value.filter((v): v is QualityCode => typeof v === 'string' && Object.hasOwn(QUALITY_LESSONS, v)))] : [];
}

export function learningPrivacyAllowed(conversation: unknown, sourceAt: Date): boolean {
  if (!conversation || typeof conversation !== 'object' || !Number.isFinite(sourceAt.getTime())) return false;
  const c = conversation as { optedOut?: boolean; memoryForgotAt?: Date; memoryAllowedAt?: Date };
  if (c.optedOut) return false;
  if (!c.memoryForgotAt) return true;
  const forgot = new Date(c.memoryForgotAt).getTime();
  const allowed = c.memoryAllowedAt ? new Date(c.memoryAllowedAt).getTime() : NaN;
  return Number.isFinite(forgot) && Number.isFinite(allowed) && allowed > forgot && sourceAt.getTime() >= allowed;
}
