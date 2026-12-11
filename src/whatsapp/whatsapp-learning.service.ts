import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'node:crypto';
import { Model, PipelineStage, Types } from 'mongoose';
import { RestaurantDevelopmentSettings } from '../restaurants/restaurant-development-settings.schema';
import { WhatsappConversation, WhatsappMessage } from './whatsapp.schemas';
import { WhatsappLearningCandidate, WhatsappLearningEvent, WhatsappLearningState } from './whatsapp-learning.schema';
import { learningCollectionEnabled, learningExample, learningPrivacyAllowed, learningQualityCodes, learningQuestionTopic, LEARNING_BATCH_SIZE, LEARNING_CANDIDATE_LIMIT, LEARNING_LIST_LIMIT, LEARNING_RETENTION_MS } from './whatsapp-learning';
import { QUALITY_LESSONS, QualityCode } from './whatsapp-quality';

const QUERY_MS = 1500;
const LEASE_MS = 120000;
type ReviewInput = { decision: 'approve' | 'reject'; revision: number; question?: string; answer?: string };
type CandidateRow = WhatsappLearningCandidate & { _id: Types.ObjectId; createdAt?: Date };
type Evidence = { candidates: { _id: Types.ObjectId; count: number }[]; signals: { _id: string; count: number }[] };

@Injectable()
export class WhatsappLearningService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsappLearningService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;
  private stopping = false;
  private tenantCursor?: Types.ObjectId;
  private initialized?: Promise<unknown>;
  constructor(
    @InjectModel(RestaurantDevelopmentSettings.name) private readonly settings: Model<RestaurantDevelopmentSettings>,
    @InjectModel(WhatsappMessage.name) private readonly messages: Model<WhatsappMessage>,
    @InjectModel(WhatsappConversation.name) private readonly conversations: Model<WhatsappConversation>,
    @InjectModel(WhatsappLearningCandidate.name) private readonly candidates: Model<WhatsappLearningCandidate>,
    @InjectModel(WhatsappLearningEvent.name) private readonly events: Model<WhatsappLearningEvent>,
    @InjectModel(WhatsappLearningState.name) private readonly states: Model<WhatsappLearningState>,
  ) {}

  onModuleInit() {
    // No scan, provider request or awaited initialization on the serving path.
    this.timer = setInterval(() => { if (!this.running && !this.stopping && learningCollectionEnabled()) {
      this.running = this.tick().catch(() => this.logger.warn('Aprendizado em observação: rodada indisponível; atendimento não foi alterado.')).finally(() => { this.running = undefined; });
    } }, 300000);
    this.timer.unref();
  }
  async onModuleDestroy() { this.stopping = true; if (this.timer) clearInterval(this.timer); await this.running; }
  private ready() {
    if (!this.initialized) this.initialized = Promise.all([this.candidates.init(), this.events.init(), this.states.init()]).catch(e => { this.initialized = undefined; throw e; });
    return this.initialized;
  }
  private id(raw: string) { if (!/^[a-f\d]{24}$/i.test(raw || '')) throw new BadRequestException('Identificador inválido.'); return new Types.ObjectId(raw); }
  private async authorized(raw: string) {
    const rid = this.id(raw);
    if (!await this.settings.exists({ _id: rid, aiEnabled: true }).maxTimeMS(QUERY_MS)) throw new ForbiddenException('A IA precisa estar liberada para esta loja.');
    return rid;
  }
  async tick() {
    if (this.stopping || !learningCollectionEnabled()) return;
    let stores = await this.settings.find({ aiEnabled: true, ...(this.tenantCursor ? { _id: { $gt: this.tenantCursor } } : {}) }).select('_id').sort({ _id: 1 }).limit(10).maxTimeMS(QUERY_MS).lean();
    if (!stores.length && this.tenantCursor) { this.tenantCursor = undefined; stores = await this.settings.find({ aiEnabled: true }).select('_id').sort({ _id: 1 }).limit(10).maxTimeMS(QUERY_MS).lean(); }
    for (const store of stores) {
      if (this.stopping || !learningCollectionEnabled()) break;
      this.tenantCursor = store._id;
      try { await this.analyze(String(store._id)); }
      catch { this.logger.warn('Aprendizado em observação: lote adiado; atendimento não foi alterado.'); }
    }
  }

  async analyze(raw: string) {
    const deadline = Date.now() + 14000;
    const checkTime = () => { if (Date.now() > deadline) throw new ServiceUnavailableException('A análise demorou além do limite. Tente novamente; o atendimento continua funcionando.'); };
    const rid = await this.authorized(raw); await this.ready();
    checkTime();
    const owner = randomUUID(); const now = new Date();
    await this.states.updateOne({ restaurantId: rid }, { $setOnInsert: { restaurantId: rid } }, { upsert: true }).catch(e => { if (e?.code !== 11000) throw e; });
    const state = await this.states.findOneAndUpdate({ restaurantId: rid, $or: [{ leaseUntil: { $lte: now } }, { leaseUntil: { $exists: false } }] }, { $set: { leaseOwner: owner, leaseUntil: new Date(now.getTime() + LEASE_MS) } }, { new: true }).lean();
    if (!state) return { processed: 0, created: 0, skipped: 0, busy: true };
    try {
      const cutoff = new Date(now.getTime() - LEARNING_RETENTION_MS);
      const settled = new Date(now.getTime() - 60000);
      const cursorAt = state.cursorAt && state.cursorAt > cutoff ? state.cursorAt : cutoff;
      const cursorId = state.cursorId || new Types.ObjectId('000000000000000000000000');
      const rows = await this.messages.find({ restaurantId: rid, createdAt: { $gte: cutoff }, updatedAt: { $lte: settled }, $and: [
        { $or: [{ updatedAt: { $gt: cursorAt } }, { updatedAt: cursorAt, _id: { $gt: cursorId } }] },
        { $or: [{ direction: 'IN', status: 'received', aiQualityEvents: { $exists: true, $ne: [] } }, { direction: 'OUT', source: 'MANUAL', status: { $in: ['sent','delivered','read'] } }] },
      ] }).select('_id restaurantId conversationId text direction source status aiQualityEvents createdAt updatedAt').sort({ updatedAt: 1, _id: 1 }).limit(LEARNING_BATCH_SIZE).maxTimeMS(QUERY_MS).lean();
      const prepared: { row: typeof rows[number]; at: Date; codes: QualityCode[]; example: ReturnType<typeof learningExample> }[] = [];
      for (const row of rows) {
        checkTime();
        let at = new Date((row as any).createdAt);
        const c = await this.conversations.findOne({ _id: row.conversationId, restaurantId: rid }).select('optedOut +memoryForgotAt +memoryAllowedAt').maxTimeMS(QUERY_MS).lean();
        if (!learningPrivacyAllowed(c, at)) continue;
        const codes = row.direction === 'IN' ? learningQualityCodes(row.aiQualityEvents) : [];
        let example: ReturnType<typeof learningExample> = null;
        if (row.direction === 'OUT') {
          // A human reply can only teach the immediately preceding received turn.
          // Never pair across an intervening bot/operator message or another store.
          const previous = await this.messages.findOne({ restaurantId: rid, conversationId: row.conversationId,
            createdAt: { $gte: new Date(at.getTime() - 10 * 60000), $lte: at }, _id: { $ne: row._id },
            $or: [{ createdAt: { $lt: at } }, { createdAt: at, _id: { $lt: row._id } }],
          }).select('_id text direction status createdAt').sort({ createdAt: -1, _id: -1 }).maxTimeMS(QUERY_MS).lean();
          if (previous?.direction === 'IN' && previous.status === 'received' && learningPrivacyAllowed(c, new Date((previous as any).createdAt))) {
            example = learningExample(previous.text, row.text);
            // Both sides must fall after any new consent, not just the human reply.
            if (example) at = new Date((previous as any).createdAt);
          }
        }
        if (codes.length || example) prepared.push({ row, at, codes, example });
      }
      let created = 0, skipped = rows.length - prepared.length;
      checkTime();
      const session = await this.candidates.db.startSession();
      try { await session.withTransaction(async () => {
        checkTime();
        created = 0; skipped = rows.length - prepared.length;
        let count = await this.candidates.countDocuments({ restaurantId: rid, expiresAt: { $gt: now } }).session(session).maxTimeMS(QUERY_MS);
        for (const item of prepared) {
          checkTime();
          if (await this.events.exists({ restaurantId: rid, messageId: item.row._id }).session(session)) { skipped++; continue; }
          // Recheck privacy and authorization within the commit, including a forget
          // arriving during extraction. A later opt-out is also filtered at read time.
          const c = await this.conversations.findOne({ _id: item.row.conversationId, restaurantId: rid }).select('optedOut +memoryForgotAt +memoryAllowedAt').session(session).maxTimeMS(QUERY_MS).lean();
          if (!learningPrivacyAllowed(c, item.at)) { skipped++; continue; }
          let candidate: CandidateRow | null = null;
          if (item.example) {
            candidate = await this.candidates.findOne({ restaurantId: rid, fingerprint: item.example.fingerprint }).session(session).maxTimeMS(QUERY_MS).lean();
            if (candidate && candidate.expiresAt <= now) { await this.events.deleteMany({ restaurantId: rid, candidateId: candidate._id }).session(session); await this.candidates.deleteOne({ _id: candidate._id, restaurantId: rid }).session(session); candidate = null; }
            if (!candidate && count >= LEARNING_CANDIDATE_LIMIT) { skipped++; continue; }
            const expiry = new Date(item.at.getTime() + LEARNING_RETENTION_MS);
            if (!candidate) {
              const docs = await this.candidates.create([{ restaurantId: rid, ...item.example, lastSeenAt: item.at, expiresAt: expiry }], { session }); candidate = docs[0].toObject(); created++; count++;
            } else await this.candidates.updateOne({ _id: candidate._id, restaurantId: rid }, { $max: { lastSeenAt: item.at, expiresAt: expiry } }).session(session);
          }
          await this.events.create([{ restaurantId: rid, messageId: item.row._id, conversationId: item.row.conversationId,
            ...(candidate ? { candidateId: candidate._id } : {}), ...(item.codes.length ? { codes: item.codes } : {}), sourceAt: item.at, expiresAt: new Date(item.at.getTime() + LEARNING_RETENTION_MS),
          }], { session });
        }
        checkTime();
        if (!await this.settings.exists({ _id: rid, aiEnabled: true }).session(session).maxTimeMS(QUERY_MS)) throw new ForbiddenException('A autorização da IA foi alterada.');
        const last = rows[rows.length - 1];
        const result = await this.states.updateOne({ restaurantId: rid, leaseOwner: owner, leaseUntil: { $gt: new Date() } }, { $set: { lastAnalyzedAt: now,
          ...(last ? { cursorAt: (last as any).updatedAt, cursorId: last._id } : {}),
        } }, { session });
        if (!result.matchedCount) throw new ConflictException('Outra análise assumiu este lote.');
      }, { maxCommitTimeMS: 5000 }); }
      finally { await session.endSession(); }
      return { processed: rows.length, created, skipped, busy: false };
    } finally { await this.states.updateOne({ restaurantId: rid, leaseOwner: owner }, { $unset: { leaseOwner: 1, leaseUntil: 1 } }); }
  }

  private async evidence(rid: Types.ObjectId): Promise<Evidence> {
    const pipeline: PipelineStage[] = [
      { $match: { restaurantId: rid, expiresAt: { $gt: new Date() } } },
      { $lookup: { from: this.conversations.collection.name, localField: 'conversationId', foreignField: '_id', as: 'conversation' } },
      { $unwind: '$conversation' },
      { $match: { 'conversation.restaurantId': rid, 'conversation.optedOut': { $ne: true }, $expr: { $or: [
        { $eq: [{ $ifNull: ['$conversation.memoryForgotAt', null] }, null] },
        { $and: [{ $gt: ['$conversation.memoryAllowedAt', '$conversation.memoryForgotAt'] }, { $gte: ['$sourceAt', '$conversation.memoryAllowedAt'] }] },
      ] } } },
      { $facet: {
        candidates: [{ $match: { candidateId: { $exists: true } } }, { $group: { _id: '$candidateId', count: { $sum: 1 } } }],
        signals: [{ $unwind: '$codes' }, { $group: { _id: '$codes', count: { $sum: 1 } } }],
      } },
    ];
    const rows = await this.events.aggregate<Evidence>(pipeline).option({ maxTimeMS: QUERY_MS });
    return rows[0] || { candidates: [], signals: [] };
  }
  private present(row: CandidateRow, occurrences = 1) {
    return { id: String(row._id), revision: row.revision, status: row.status, question: row.question, answer: row.answer, occurrences,
      createdAt: row.createdAt?.toISOString() || row.lastSeenAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString(),
      reason: 'Informação objetiva extraída de resposta humana; revise antes de aprovar. A aprovação vale apenas para testes.' };
  }
  async snapshot(raw: string) {
    const rid = await this.authorized(raw);
    const evidence = await this.evidence(rid); const counts = { pending: 0, approved: 0, rejected: 0 };
    const byId = new Map(evidence.candidates.map(row => [String(row._id), row.count]));
    const rows = await this.candidates.find({ restaurantId: rid, _id: { $in: evidence.candidates.map(row => row._id) }, expiresAt: { $gt: new Date() } }).sort({ lastSeenAt: -1, _id: -1 }).limit(LEARNING_CANDIDATE_LIMIT).maxTimeMS(QUERY_MS).lean();
    for (const row of rows) counts[row.status]++;
    const state = await this.states.findOne({ restaurantId: rid }).select('lastAnalyzedAt').maxTimeMS(QUERY_MS).lean();
    return { mode: 'observe', collectionEnabled: learningCollectionEnabled(), liveLearningEnabled: false, counts,
      lastAnalyzedAt: state?.lastAnalyzedAt?.toISOString() || null, candidates: rows.slice(0, LEARNING_LIST_LIMIT).map(row => this.present(row, byId.get(String(row._id)))),
      signals: evidence.signals.filter(row => Object.hasOwn(QUALITY_LESSONS, row._id)).map(row => ({ code: row._id, label: QUALITY_LESSONS[row._id as QualityCode], count: row.count })),
      returnedLimit: LEARNING_LIST_LIMIT, totalCandidates: rows.length };
  }
  async review(raw: string, id: string, input: ReviewInput) {
    const rid = await this.authorized(raw); const cid = this.id(id);
    if (!Number.isSafeInteger(input.revision) || input.revision < 0 || !['approve','reject'].includes(input.decision)) throw new BadRequestException('Revisão inválida.');
    const proof = (await this.evidence(rid)).candidates.find(row => String(row._id) === id);
    const current = proof && await this.candidates.findOne({ _id: cid, restaurantId: rid, expiresAt: { $gt: new Date() } }).lean();
    if (!current) throw new NotFoundException('Sugestão não encontrada ou fora do período de consulta.');
    const example = input.decision === 'approve' ? learningExample(input.question ?? current.question, input.answer ?? current.answer) : null;
    if (input.decision === 'approve' && !example) throw new BadRequestException('Use uma resposta objetiva de sim ou não sobre estacionamento, Wi-Fi, animais, acessibilidade ou reservas. Dados pessoais e regras de pedidos não são aceitos.');
    const updated = await this.candidates.findOneAndUpdate({ _id: cid, restaurantId: rid, revision: input.revision, expiresAt: { $gt: new Date() } }, {
      $set: { status: input.decision === 'approve' ? 'approved' : 'rejected', ...(example ? { question: example.question, answer: example.answer, topic: example.topic } : {}) }, $inc: { revision: 1 },
    }, { new: true, runValidators: true }).lean();
    if (!updated) throw new ConflictException('A sugestão mudou. Atualize a lista antes de revisar novamente.');
    return this.present(updated, proof!.count);
  }
  async preview(raw: string, question: string) {
    const rid = await this.authorized(raw);
    if (typeof question !== 'string' || !question.trim() || question.length > 300) throw new BadRequestException('Informe uma pergunta com até 300 caracteres.');
    const topic = learningQuestionTopic(question); const miss = { matched: false, liveLearningEnabled: false, message: 'Nenhuma resposta aprovada corresponde a esta pergunta. O atendimento atual permanece inalterado.' };
    if (!topic) return miss;
    const evidence = await this.evidence(rid);
    const rows = await this.candidates.find({ restaurantId: rid, status: 'approved', topic, expiresAt: { $gt: new Date() }, _id: { $in: evidence.candidates.map(row => row._id) } }).sort({ updatedAt: -1 }).limit(LEARNING_CANDIDATE_LIMIT).maxTimeMS(QUERY_MS).lean();
    if (!rows.length) return miss;
    if (new Set(rows.map(row => row.answer)).size > 1) return { ...miss, message: 'Existem respostas aprovadas conflitantes para este assunto. Revise a base antes de testar.' };
    return { matched: true, answer: rows[0].answer, candidateId: String(rows[0]._id), liveLearningEnabled: false, message: 'Resposta da base revisada, exibida somente neste teste. Nenhuma mensagem foi enviada ao cliente.' };
  }
}
