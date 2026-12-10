import { splitWhatsappText, whatsappTextLimit } from './whatsapp-text';
import { queueEnabled, queueLimit, queueLeaseMs, queueHeartbeatMs, queueRetryMs, parallelQueue, rotateQueue, interruptedTurnText } from './whatsapp-queue';
import { operationalCoreEnabled } from './whatsapp-operational-state';
import { unifiedEnabled, contextualYes } from './whatsapp-orchestrator';
import { configuredGreetingMenu, parseGreetingMenu, greetingMenuKey, greetingMenuLabel, greetingMenuPayload, greetingDelivered, GreetingMenuType, GreetingAttachment, GreetingUpload, UploadedGreetingMenu, greetingLimit, validateGreetingLimit, listGreetingMenus, activeGreetingMenus, attachmentId, sameAttachment, isUploaded, uploadedTotal, ensureGreetingCapacity, validateGreetingUpload, uploadedGreetingPayload, MAX_GREETING_TOTAL_BYTES } from './whatsapp-greeting-menu';
import { randomUUID } from 'node:crypto';
import { burstWindow, burstStage, burstText, selectBurst, joinBurst, arrivedBeforePrompt, MAX_BURST_MESSAGES } from './whatsapp-turn-context';
import { incomingLocation, locationRecoveryReply } from './whatsapp-location';
import { closeReason, isIdle, SESSION_IDLE_MS } from './whatsapp-session';
import { audioPolicy, orderAuthorization } from './whatsapp-quality';
import { privacyCommand } from './whatsapp-personalization';
import { choiceNumbers } from './whatsapp-choice';
import { WhatsappAiService } from './whatsapp-ai.service';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Order, Restaurant, RestaurantSettings } from '../common/schemas';
import { WhatsappConnection, WhatsappConversation, WhatsappMessage } from './whatsapp.schemas';
import { botReply, decryptToken, encryptToken, normalize, withinWindow, messageTemplates, MESSAGE_STYLE_VERSION, shortMessage, publicMenuUrl, DEFAULT_MESSAGES, isGreeting, requestedMenuKind, menuHint } from './whatsapp.logic';
import { isExplicitRecipientRejection, sendWithTestRecipientFallback, testSenderIds } from './whatsapp.recipient';

class MetaRecipientNotAllowedException extends BadRequestException {}

@Injectable()
export class WhatsappService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WhatsappService.name);
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private nextSessionSweep = 0;
  private queueCursor = 0;
  private readonly activeTenants = new Map<string,Promise<void>>();
  constructor(
    @InjectModel(WhatsappConnection.name) private readonly connections: Model<WhatsappConnection>,
    @InjectModel(WhatsappConversation.name) private readonly conversations: Model<WhatsappConversation>,
    @InjectModel(WhatsappMessage.name) private readonly messages: Model<WhatsappMessage>,
    @InjectModel(Restaurant.name) private readonly restaurants: Model<Restaurant>,
    @InjectModel(RestaurantSettings.name) private readonly settings: Model<RestaurantSettings>,
    private readonly ai: WhatsappAiService,
    @InjectModel(Order.name) private readonly orders?: Model<Order>,
  ) {}
  async onModuleInit() {
    // Unique indexes are a correctness requirement for tenant isolation and deduplication.
    await Promise.all([this.connections.init(), this.conversations.init(), this.messages.init()]);
    this.timer = setInterval(() => { void this.tick(false).catch(() => this.logger.error('Falha no processamento WhatsApp; consulte o banco e a configuração.')); }, 2000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  private oid(value: string) {
    if (!/^[a-f0-9]{24}$/i.test(value || '')) throw new BadRequestException('Identificador inválido.');
    return new Types.ObjectId(value);
  }
  readiness() {
    const missing = ['WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_ENCRYPTION_KEY', 'WHATSAPP_GRAPH_VERSION', 'WHATSAPP_PUBLIC_MENU_URL'].filter(key => !process.env[key]?.trim());
    if (process.env.WHATSAPP_ENCRYPTION_KEY && !/^[a-f0-9]{64}$/i.test(process.env.WHATSAPP_ENCRYPTION_KEY)) missing.push('WHATSAPP_ENCRYPTION_KEY (formato inválido)');
    if (process.env.WHATSAPP_GRAPH_VERSION && !/^v\d+\.0$/.test(process.env.WHATSAPP_GRAPH_VERSION)) missing.push('WHATSAPP_GRAPH_VERSION (formato inválido)');
    try { if (!['https:', ...(process.env.NODE_ENV !== 'production' ? ['http:'] : [])].includes(new URL(process.env.WHATSAPP_PUBLIC_MENU_URL || '').protocol)) throw Error(); } catch { if (!missing.includes('WHATSAPP_PUBLIC_MENU_URL')) missing.push('WHATSAPP_PUBLIC_MENU_URL (URL inválida)'); }
    return { ready: missing.length === 0, missing };
  }
  private ensureReady() { if (!this.readiness().ready) throw new ServiceUnavailableException('O administrador precisa concluir a configuração do WhatsApp no servidor.'); }
  private publicConnection(c: any) {
    return { connected: Boolean(c?.phoneNumberId && c?.verifiedAt), coexistence: c?.coexistence === true, connectionSource: c?.connectionSource || 'manual', wabaId: c?.wabaId || '', phoneNumberId: c?.phoneNumberId || '', displayPhone: c?.displayPhone || '', enabled: c?.enabled === true, ...messageTemplates(c), greetingMenuType:configuredGreetingMenu(c)?.type||'none', greetingMenuUrl:configuredGreetingMenu(c)?.url||'', ...this.greetingConfig(c), defaultMessages: DEFAULT_MESSAGES, verifiedAt: c?.verifiedAt, lastReceivedAt: c?.lastReceivedAt, lastError: c?.lastError || '' };
  }
  private greetingConfig(c:any){return {greetingMenuLimit:greetingLimit(c?.greetingMenuLimit),greetingMenus:listGreetingMenus(c),greetingMenuBytes:uploadedTotal(listGreetingMenus(c)),greetingMenuTotalLimit:MAX_GREETING_TOTAL_BYTES};}
  private greetingRevision(c:any){return c.greetingMenuRevision===undefined?{greetingMenuRevision:{$exists:false}}:{greetingMenuRevision:c.greetingMenuRevision};}
  async setGreetingLimit(id:string,value:unknown){
    const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');
    let limit:number;try{limit=validateGreetingLimit(value);}catch(error){throw new BadRequestException((error as Error).message);}
    await this.connections.updateOne({restaurantId:rid},{$set:{greetingMenuLimit:limit},$inc:{greetingMenuRevision:1},$setOnInsert:{restaurantId:rid,enabled:false}},{upsert:true,setDefaultsOnInsert:false});
    return this.greetingConfig(await this.connections.findOne({restaurantId:rid}).lean());
  }
  async uploadGreetingFile(id:string,file:GreetingUpload){
    const rid=this.oid(id);const c=await this.connections.findOne({restaurantId:rid}).lean();if(!c?.verifiedAt)throw new BadRequestException('Conecte o WhatsApp primeiro.');
    const menus=listGreetingMenus(c);let menu:UploadedGreetingMenu;
    try{menu=validateGreetingUpload(file,randomUUID().replace(/-/g,''));ensureGreetingCapacity(menus,greetingLimit(c.greetingMenuLimit),menu);}catch(error){throw new BadRequestException((error as Error).message);}
    const result=await this.connections.updateOne({_id:c._id,restaurantId:rid,...this.greetingRevision(c)},{$set:{greetingMenus:[...menus,menu],[`greetingMenuBlobs.${menu.fileId}`]:file.buffer.toString('base64')},$inc:{greetingMenuRevision:1}});
    if(!result.modifiedCount)throw new ConflictException('Configuração alterada. Atualize a página e tente novamente.');
    return this.greetingConfig(await this.connections.findOne({restaurantId:rid}).lean());
  }
  async removeGreetingFile(id:string,fileId:string){
    const rid=this.oid(id);if(!/^(?:legacy|[a-f0-9]{32})$/.test(fileId))throw new BadRequestException('Arquivo inválido.');
    const c=await this.connections.findOne({restaurantId:rid}).lean();if(!c)throw new NotFoundException('Loja não encontrada.');
    const menus=listGreetingMenus(c);if(!menus.some(m=>attachmentId(m)===fileId))throw new NotFoundException('Arquivo não encontrado.');
    const result=await this.connections.updateOne({_id:c._id,restaurantId:rid,...this.greetingRevision(c)},{$set:{greetingMenus:menus.filter(m=>attachmentId(m)!==fileId),...(fileId==='legacy'?{greetingMenuType:'none',greetingMenuUrl:''}:{})},$inc:{greetingMenuRevision:1},...(fileId==='legacy'?{}:{$unset:{[`greetingMenuBlobs.${fileId}`]:1}})});
    if(!result.modifiedCount)throw new ConflictException('Configuração alterada. Atualize a página e tente novamente.');
    return this.greetingConfig(await this.connections.findOne({restaurantId:rid}).lean());
  }
  private async uploadGreetingToMeta(connection:any,menu:UploadedGreetingMenu,token:string){
    // Recheck tenant/number/current quota and file membership before accessing private bytes.
    const current=await this.connections.findOne({_id:connection._id,restaurantId:connection.restaurantId,phoneNumberId:connection.phoneNumberId}).select('+greetingMenuBlobs').lean();
    if(!current?.enabled||!activeGreetingMenus(current).some(m=>sameAttachment(m,menu)))throw new BadRequestException('Cardápio alterado ou desativado.');
    const encoded=current.greetingMenuBlobs?.[menu.fileId];if(typeof encoded!=='string')throw new BadRequestException('Arquivo não encontrado.');
    const bytes=Buffer.from(encoded,'base64');if(bytes.length!==menu.size)throw new BadRequestException('Arquivo inválido.');
    const body=new FormData();body.set('messaging_product','whatsapp');body.set('type',menu.mime);body.set('file',new Blob([new Uint8Array(bytes)],{type:menu.mime}),menu.name);
    let response:Response;try{response=await fetch(`https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION}/${connection.phoneNumberId}/media`,{method:'POST',headers:{Authorization:`Bearer ${token}`},body,signal:AbortSignal.timeout(20000),redirect:'error'});}catch{throw new BadRequestException('Não foi possível carregar o cardápio na Meta.');}
    const result=await response.json().catch(()=>({})) as {id?:unknown};if(!response.ok||typeof result.id!=='string'||!/^\d{1,40}$/.test(result.id))throw new BadRequestException('A Meta recusou o arquivo de cardápio.');return result.id;
  }
  async getSettings(id: string) {
    const rid = this.oid(id); const [c, store] = await Promise.all([this.connections.findOne({ restaurantId: rid }).lean(), this.restaurants.findById(rid).lean()]);
    if (!store) throw new NotFoundException('Loja não encontrada.');
    return { ...this.publicConnection(c), serverReady: this.readiness().ready, aiEnabled: await this.ai.enabled(rid), aiReady: this.ai.ready(), aiOrderPilot: this.ai.orderPilot(), menuUrl: this.menuUrl(store.slug) };
  }
  private menuUrl(slug: string) { return publicMenuUrl(slug); }
  async updateSettings(id: string, input: { enabled?: boolean; greeting?: string; deliveryText?: string; handoffText?: string; greetingMenuType?: GreetingMenuType; greetingMenuUrl?: string }) {
    const rid = this.oid(id); const c = await this.connections.findOne({ restaurantId: rid }).lean();
    if (!c) throw new BadRequestException('Solicite a conexão do número ao administrador.');
    if (input.enabled) { this.ensureReady(); if (!c.verifiedAt || !c.phoneNumberId) throw new BadRequestException('Conecte um número primeiro.'); }
    const next: Record<string,unknown> = {...input};
    if(input.greetingMenuType!==undefined||input.greetingMenuUrl!==undefined){
      if(Array.isArray(c.greetingMenus))throw new ConflictException('Atualize a página para gerenciar os arquivos do cardápio.');
      try { const menu=parseGreetingMenu(input.greetingMenuType??c.greetingMenuType??'none',input.greetingMenuUrl??c.greetingMenuUrl); next.greetingMenuType=menu?.type||'none';next.greetingMenuUrl=menu?.url||''; }
      catch(error){throw new BadRequestException(error instanceof Error?error.message:'Cardápio inválido.');}
    }
    if (input.greeting !== undefined || input.deliveryText !== undefined || input.handoffText !== undefined) {
      const defaults = messageTemplates(c);
      Object.assign(next, {messageStyleVersion:MESSAGE_STYLE_VERSION, greeting:shortMessage(input.greeting ?? defaults.greeting,DEFAULT_MESSAGES.greeting), deliveryText:shortMessage(input.deliveryText ?? defaults.deliveryText,DEFAULT_MESSAGES.deliveryText), handoffText:shortMessage(input.handoffText ?? defaults.handoffText,DEFAULT_MESSAGES.handoffText)});
    }
    const legacyEdit=input.greetingMenuType!==undefined||input.greetingMenuUrl!==undefined;
    const result=await this.connections.updateOne({restaurantId:rid,...(legacyEdit?this.greetingRevision(c):{})},{$set:next,...(legacyEdit?{$inc:{greetingMenuRevision:1}}:{})});
    if(legacyEdit&&!result.matchedCount)throw new ConflictException('Configuração alterada. Atualize a página.');return this.getSettings(id);
  }
  async aiPreview(id:string,text:string,input:unknown,simulation?:Record<string,unknown>){const rid=this.oid(id);const store=await this.restaurants.findById(rid).lean();if(!store)throw new NotFoundException('Loja não encontrada.');return this.ai.preview(rid,text,input,store,this.menuUrl(store.slug),simulation);}
  async salesStats(id:string){return this.ai.salesStats(this.oid(id));}
  async aiBudget(id:string){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.budget(rid);}
  async aiBudgetUpdate(id:string,input:unknown){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.setBudget(rid,input);}
  async recoveryCandidates(id:string){const rid=this.oid(id);if(!(await this.ai.config(rid)).sales)return [];return this.ai.recoveryCandidates(rid);}
  async aiProducts(id:string){return this.ai.preferencesProducts(this.oid(id));}
  async aiPreferences(id:string){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.config(rid);}
  async aiPreferencesUpdate(id:string,input:unknown){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.setPreferences(rid,input);}
  async aiFeaturesUpdate(id:string,input:unknown){const rid=this.oid(id);if(!await this.restaurants.exists({_id:rid}))throw new NotFoundException('Loja não encontrada.');return this.ai.setFeatures(rid,input);}
  async aiDiagnose() { return this.ai.diagnose(); }
  async aiAudioDiagnose() { return this.ai.diagnoseAudio(); }
  async aiStats() { return { model: process.env.WHATSAPP_AI_MODEL || null, ready: this.ai.ready(), orderPilot: this.ai.orderPilot(), rows: await this.ai.stats() }; }
  async adminStores() {
    const [stores, connections] = await Promise.all([this.restaurants.find().select('name slug blocked').sort({ name: 1 }).lean(), this.connections.find().lean()]);
    const map = new Map(connections.map(c => [c.restaurantId.toString(), c]));
    return { ...this.readiness(), stores: stores.map(s => ({ restaurantId: s._id.toString(), name: s.name, blocked: s.blocked, ...this.publicConnection(map.get(s._id.toString())) })) };
  }
  private async graph(path: string, token: string, body?: unknown) {
    let response: Response;
    try {
      response = await fetch(`https://graph.facebook.com/${process.env.WHATSAPP_GRAPH_VERSION}/${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(12000) });
    } catch { throw new ServiceUnavailableException('Sem confirmação da Meta. Verifique a conversa antes de reenviar.'); }
    const data = await response.json().catch(() => ({})) as any;
    if (!response.ok || data.error) {
      const reason = `Meta recusou a operação (código ${Number(data.error?.code) || response.status}). Verifique token, permissões e número no painel da Meta.`;
      if (isExplicitRecipientRejection(response.status, data.error?.code)) throw new MetaRecipientNotAllowedException(reason);
      throw new BadRequestException(reason);
    }
    return data;
  }
  async connect(id: string, input: { phoneNumberId: string; accessToken: string }) {
    this.ensureReady(); const rid = this.oid(id);
    if (!await this.restaurants.exists({ _id: rid })) throw new NotFoundException('Loja não encontrada.');
    const existing = await this.connections.findOne({ restaurantId: rid }).lean();
    if (existing?.leaseUntil && new Date(existing.leaseUntil).getTime() > Date.now()) throw new ConflictException('Conexão ocupada. Tente novamente em instantes.');
    if (existing?.phoneNumberId && existing.phoneNumberId !== input.phoneNumberId) throw new ConflictException('Desconecte o número atual antes de trocar.');
    const meta = await this.graph(`${input.phoneNumberId}?fields=id,display_phone_number`, input.accessToken);
    if (meta.id !== input.phoneNumberId || !meta.display_phone_number) throw new BadRequestException('Número não validado pela Meta.');
    try {
      await this.connections.findOneAndUpdate({ restaurantId: rid, $and: [{ $or: [{ phoneNumberId: input.phoneNumberId }, { phoneNumberId: { $exists: false } }] }, { $or: [{ leaseUntil: { $lte: new Date() } }, { leaseUntil: { $exists: false } }] }] }, { $set: { phoneNumberId: input.phoneNumberId, displayPhone: meta.display_phone_number, encryptedToken: encryptToken(input.accessToken, process.env.WHATSAPP_ENCRYPTION_KEY!), verifiedAt: new Date(), connectionSource: 'manual', lastError: '' }, $setOnInsert: { restaurantId: rid, enabled: false } }, { upsert: true, runValidators: true });
    } catch (error: any) { if (error.code === 11000) throw new ConflictException('Este número já está vinculado a outra loja.'); throw error; }
    return this.getSettings(id);
  }
  async disconnect(id: string) {
    const rid = this.oid(id);
    const c = await this.connections.findOneAndUpdate({ restaurantId: rid, $or: [{ leaseUntil: { $lte: new Date() } }, { leaseUntil: { $exists: false } }] }, { $set: { enabled: false }, $unset: { phoneNumberId: 1, displayPhone: 1, encryptedToken: 1, verifiedAt: 1, wabaId: 1, coexistence: 1, connectionSource: 1 } });
    if (!c) throw new ConflictException('Conexão ocupada ou inexistente. Tente novamente em alguns segundos.');
    await this.messages.updateMany({ restaurantId: rid, status: 'pending' }, { $set: { status: 'cancelled', error: 'Número desconectado.' } });
    return { disconnected: true };
  }
  async inbox(id: string) { return this.conversations.find({ restaurantId: this.oid(id) }).sort({ updatedAt: -1 }).limit(100).lean(); }
  async pendingHandoffs(id: string) {
    const rid = this.oid(id);
    const connection = await this.connections.findOne({restaurantId:rid}).select('phoneNumberId verifiedAt').lean();
    if (!connection?.phoneNumberId || !connection.verifiedAt) return [];
    return this.conversations.find({restaurantId:rid,phoneNumberId:connection.phoneNumberId,human:true,optedOut:false,sessionClosedAt:{$exists:false},handoffRequestedAt:{$exists:true},lastIncomingAt:{$gte:new Date(Date.now()-86400000)}}).select('_id handoffRequestedAt').sort({handoffRequestedAt:-1}).limit(100).lean();
  }
  async conversation(id: string, cid: string) {
    const c = await this.conversations.findOne({ _id: this.oid(cid), restaurantId: this.oid(id) }).lean();
    if (!c) throw new NotFoundException('Conversa não encontrada.'); return c;
  }
  async history(id: string, cid: string) {
    const c = await this.conversation(id, cid);
    const messages = await this.messages.find({ restaurantId: c.restaurantId, conversationId: c._id }).sort({ createdAt: -1, _id: -1 }).limit(100).lean();
    return { conversation: c, canReply: withinWindow(c.lastIncomingAt) && !c.optedOut && !c.sessionClosedAt, messages: messages.reverse() };
  }
  async mode(id: string, cid: string, human: boolean) {
    const c = await this.conversation(id, cid);
    if(c.sessionClosedAt)throw new BadRequestException('Atendimento encerrado. Aguarde uma nova mensagem do cliente.');
    await this.conversations.updateOne({ _id: c._id, restaurantId: c.restaurantId }, { $set: { human }, $unset: { handoffRequestedAt: 1, audioPromptKey: 1 } });
    return { human };
  }
  async reply(id: string, cid: string, text: string, requestId: string) {
    this.ensureReady(); const c = await this.conversation(id, cid);
    if(c.sessionClosedAt)throw new BadRequestException('Atendimento encerrado. Aguarde uma nova mensagem do cliente.');
    if (!withinWindow(c.lastIncomingAt)) throw new BadRequestException('Janela de 24 horas encerrada. Aguarde nova mensagem do cliente.');
    if (c.optedOut) throw new BadRequestException('Cliente pausou as mensagens. Aguarde ele enviar MENU.');
    const connection = await this.connections.findOne({ restaurantId: c.restaurantId, phoneNumberId: c.phoneNumberId }).lean();
    if (!connection?.verifiedAt) throw new BadRequestException('Esta conversa não pertence ao número atualmente conectado.');
    if (!text.trim()) throw new BadRequestException('Digite uma mensagem.');
    await this.conversations.updateOne({ _id: c._id }, { $set: { human: true }, $unset: { handoffRequestedAt: 1, audioPromptKey: 1 } });
    await this.messages.updateOne({ key: `manual:${id}:${requestId}` }, { $setOnInsert: { restaurantId: c.restaurantId, conversationId: c._id, key: `manual:${id}:${requestId}`, direction: 'OUT', text: text.trim(), status: 'pending', source: 'MANUAL' } }, { upsert: true });
    return { queued: true };
  }
  async receive(payload: any) {
    if (payload?.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return;
    for (const entry of payload.entry) for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      if (!change || typeof change !== 'object') continue;
      if (!['messages', 'smb_message_echoes'].includes(change.field)) continue;
      const value = change.value; const phoneNumberId = value?.metadata?.phone_number_id;
      if (typeof phoneNumberId !== 'string') continue;
      const connection = await this.connections.findOne({ phoneNumberId }).lean();
      if (!connection?.verifiedAt || (connection.wabaId && connection.wabaId !== entry.id)) continue;
      if (change.field === 'smb_message_echoes') {
        // The signed Meta event and verified phone binding identify coexistence traffic,
        // including numbers connected manually. Never route echoes through the bot.
        await this.receiveEchoes(connection, value);
        continue;
      }
      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        if (typeof status?.id !== 'string' || !['sent','delivered','read','failed'].includes(status.status)) continue;
        const previous = status.status === 'read' ? ['sending','sent','delivered','unknown'] : status.status === 'delivered' ? ['sending','sent','unknown'] : status.status === 'sent' ? ['sending','unknown'] : ['sending','sent','unknown'];
        const error = `Falha de entrega Meta (${Number(status.errors?.[0]?.code) || 'sem código'}).`;
        await this.messages.updateOne({ restaurantId: connection.restaurantId, metaId: status.id, status: { $in: previous } }, { $set: { status: status.status, ...(status.status === 'failed' ? { error } : {}) } });
        if (status.status === 'failed') {
          await this.messages.updateOne({ restaurantId: connection.restaurantId, acceptedTextParts: status.id, status: { $in: ['pending','sending','sent','delivered','read','unknown'] } }, { $set: { status: 'failed', error } });
        }
      }
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        if (typeof message?.id !== 'string' || !message.id || message.id.length > 500 || !/^\d{8,15}$/.test(message.from || '')) continue;
        const at = new Date(Number(message.timestamp) * 1000);
        if (!withinWindow(at) || !Number.isFinite(at.getTime())) continue;
        const audio = message.type === 'audio';
        const location = incomingLocation(message);
        const text = (location?.text || (audio ? '[Áudio recebido]' : message.type === 'text' ? message.text?.body : message.interactive?.button_reply?.id || message.interactive?.list_reply?.id)) || '[Mensagem não textual: consulte o atendimento humano]';
        if (typeof text !== 'string') continue;
        let c;
        const filter = { restaurantId: connection.restaurantId, phoneNumberId, customerPhone: message.from };
        try { c = await this.conversations.findOneAndUpdate(filter, { $setOnInsert: filter }, { upsert: true, new: true }); }
        catch (error: any) { if (error.code !== 11000) throw error; c = await this.conversations.findOne(filter); }
        if (!c) throw new ServiceUnavailableException();
        try { await this.messages.create({ restaurantId: connection.restaurantId, conversationId: c._id, key: `in:${phoneNumberId}:${message.id}`, direction: 'IN', text: text.slice(0,4000), metaId: message.id, sentAt: at, status: 'pending', ...(location?.incomingKind?{incomingKind:location.incomingKind}:message.type==='text'?{incomingKind:'text'}:text.startsWith('[Mensagem não textual')?{incomingKind:'non_text'}:{}), ...(audio?{mediaKind:'audio'}:{}) }); }
        catch (error: any) { if (error.code !== 11000) throw error; await this.conversations.updateOne({ _id: c._id }, { $max: { lastIncomingAt: at } }); continue; }
        const name = (Array.isArray(value.contacts) ? value.contacts : []).find((item: any) => item?.wa_id === message.from)?.profile?.name;
        await this.conversations.updateOne({ _id: c._id }, { $max: { lastIncomingAt: at }, $set: { lastText: text.slice(0,300), ...(typeof name === 'string' ? { customerName: name.slice(0,100) } : {}) } });
        await this.connections.updateOne({ _id: connection._id }, { $set: { lastReceivedAt: new Date() } });
      }
    }
  }
  private async receiveEchoes(connection: any, value: any) {
    for (const echo of Array.isArray(value.message_echoes) ? value.message_echoes : []) {
      if (typeof echo?.id !== 'string' || !echo.id || echo.id.length > 500 || !/^\d{8,15}$/.test(echo.to || '')) continue;
      const at = new Date(Number(echo.timestamp) * 1000);
      if (!Number.isFinite(at.getTime()) || !withinWindow(at)) continue;
      const text = echo.type === 'text' && typeof echo.text?.body === 'string' ? echo.text.body : '[Mensagem enviada pelo WhatsApp Business]';
      const filter = { restaurantId: connection.restaurantId, phoneNumberId: connection.phoneNumberId, customerPhone: echo.to };
      let c;
      try { c = await this.conversations.findOneAndUpdate(filter, { $setOnInsert: filter }, { upsert: true, new: true }); }
      catch (error: any) { if (error.code !== 11000) throw error; c = await this.conversations.findOne(filter); }
      if (!c) continue;
      const key = `echo:${connection.phoneNumberId}:${echo.id}`;
      try {
        const saved = await this.messages.updateOne({ key }, { $setOnInsert: { restaurantId: connection.restaurantId, conversationId: c._id, key, direction: 'OUT', text: text.slice(0,4000), status: 'sent', source: 'MANUAL', metaId: echo.id, sentAt: at } }, { upsert: true });
        if (!saved.upsertedCount) continue;
      } catch (error: any) { if (error.code === 11000) continue; throw error; }
      // An app-originated reply is human, never an inbound command to the bot.
      await this.conversations.updateOne({ _id: c._id, sessionClosedAt:{$exists:false} }, { $set: { human: true, lastText: text.slice(0,300) }, $unset: { handoffRequestedAt: 1, audioPromptKey: 1 } });
    }
  }
  private sessionDue(now=Date.now()){
    return {sessionClosedAt:{$exists:false},lastIncomingAt:{$exists:true},$and:[{$or:[{sessionCheckedAt:{$exists:false}},{sessionCheckedAt:{$lte:new Date(now-60000)}}]},{$or:[{'activeOrderKeys.0':{$exists:true}},{lastIncomingAt:{$lte:new Date(now-SESSION_IDLE_MS)}},{sessionCheckedAt:{$exists:false}}]}]};
  }
  private async sweepSessions(rid:Types.ObjectId){
    const now=Date.now();
    const candidates=await this.conversations.find({restaurantId:rid,...this.sessionDue(now)}).select('+aiDraft').sort({sessionCheckedAt:1,_id:1}).limit(10).lean();
    for(const c of candidates){
      const filter={_id:c._id,restaurantId:rid,sessionClosedAt:{$exists:false},lastIncomingAt:c.lastIncomingAt,'aiDraft.pendingKey':{$exists:false}};
      const draft=c.aiDraft as any;
      // Do not close a confirmation in flight or discard a message queued for delivery.
      if(draft?.pendingKey||await this.messages.exists({restaurantId:rid,conversationId:c._id,status:{$in:['pending','sending']}})){await this.conversations.updateOne({_id:c._id,restaurantId:rid},{$set:{sessionCheckedAt:new Date(now)}},{timestamps:false});continue;}
      const orders=await this.ai.linkedOrders(c);
      const hasDraft=!!(draft?.items?.length||draft?.pendingRequest||draft?.stage);
      const reason=closeReason({lastIncomingAt:c.lastIncomingAt,activeOrders:orders,hasDraft,pendingConfirmation:false},now);
      if(reason){const closed=await this.conversations.updateOne(filter,{$set:{sessionClosedAt:new Date(now),sessionClosedReason:reason,sessionCheckedAt:new Date(now),human:false},$unset:{aiDraft:1,aiTurnMemory:1,handoffRequestedAt:1,activeOrderKeys:1,audioPromptKey:1}});
        if(closed.modifiedCount&&reason==='INACTIVITY'&&!orders.length&&draft?.items?.length&&c.sessionStartedAt){try{await this.messages.updateOne({restaurantId:rid,conversationId:c._id,direction:'IN',aiSessionStartedAt:c.sessionStartedAt,aiMilestones:'CART'},{$addToSet:{aiMilestones:'ABANDONED'}});}catch{this.logger.warn('IA: falha ao registrar abandono');}}
      }
      else{await this.conversations.updateOne(filter,{$set:{sessionCheckedAt:new Date(now)}},{timestamps:false});}
    }
  }
  async tick(waitForBatch=true) {
    if (queueEnabled()) return this.tickParallel(waitForBatch);
    return this.tickLegacy();
  }
  private async tickParallel(waitForBatch:boolean) {
    if(this.busy||!this.readiness().ready)return;
    this.busy=true;
    const launched:Promise<void>[]=[];
    try{
      await this.messages.updateMany({direction:'OUT',status:'sending',updatedAt:{$lt:new Date(Date.now()-90000)}},{$set:{status:'unknown',error:'Envio interrompido; confirme no WhatsApp antes de reenviar.'}});
      const ids=await this.messages.distinct('restaurantId',{status:'pending'});
      const sweep=Date.now()>=this.nextSessionSweep;
      const sweepIds=sweep?await this.conversations.distinct('restaurantId',this.sessionDue()):[];
      if(sweep)this.nextSessionSweep=Date.now()+30000;
      const tenants=Array.from(new Map([...ids,...sweepIds].map(id=>[String(id),id])).values()).sort((a,b)=>String(a).localeCompare(String(b)));
      const available=queueLimit(process.env.WHATSAPP_QUEUE_TENANTS,3,6)-this.activeTenants.size;
      const selected=rotateQueue(tenants,this.queueCursor,tenants.length).filter(rid=>!this.activeTenants.has(String(rid))).slice(0,Math.max(0,available));
      if(selected.length){const last=tenants.findIndex(rid=>String(rid)===String(selected.at(-1)));this.queueCursor=(last+1)%tenants.length;}
      const due=new Set(sweepIds.map(String));
      for(const rid of selected){
        const id=String(rid);
        // A slow store keeps only its own slot. The next timer tick may fill other slots.
        const job=Promise.resolve().then(()=>this.processTenant(rid,due.has(id))).catch(()=>{this.logger.warn('WhatsApp: falha na fila de estabelecimento.');}).finally(()=>{this.activeTenants.delete(id);});
        this.activeTenants.set(id,job);launched.push(job);
      }
    }finally{this.busy=false;}
    if(waitForBatch)await Promise.all(launched);
  }
  private async processTenant(rid:Types.ObjectId,sweep:boolean){
    const owner=randomUUID();
    const connection=await this.connections.findOneAndUpdate({restaurantId:rid,phoneNumberId:{$exists:true},verifiedAt:{$exists:true},$or:[{leaseUntil:{$lte:new Date()}},{leaseUntil:{$exists:false}}]},{$set:{leaseUntil:new Date(Date.now()+queueLeaseMs),leaseOwner:owner}},{new:true}).select('+encryptedToken').lean();
    if(!connection)return;
    let lost=false,renewing=false;
    let renewal:Promise<void>=Promise.resolve();
    const timer=setInterval(()=>{
      if(lost||renewing)return;
      renewing=true;
      renewal=(async()=>{try{
        const result=await this.connections.updateOne({_id:connection._id,leaseOwner:owner,leaseUntil:{$gt:new Date()}},{$set:{leaseUntil:new Date(Date.now()+queueLeaseMs)}},{timestamps:false});
        if(!result.matchedCount)lost=true;
      }catch{lost=true;this.logger.warn('WhatsApp: não foi possível renovar a reserva da fila.');}finally{renewing=false;}})();
    },queueHeartbeatMs);timer.unref();
    try{
      if(sweep)await this.sweepSessions(rid);
      // Oldest pending conversation first; one head per conversation, not one message per store.
      const limit=queueLimit(process.env.WHATSAPP_QUEUE_CONVERSATIONS,4,8);
      const heads=await this.messages.aggregate<{_id:Types.ObjectId}>([{$match:{restaurantId:rid,status:'pending'}},{$sort:{createdAt:1,_id:1}},{$group:{_id:'$conversationId',first:{$first:'$createdAt'},retryAt:{$first:'$turnRetryAt'}}},{$match:{$or:[{retryAt:null},{retryAt:{$lte:new Date()}}]}},{$sort:{first:1,_id:1}},{$limit:limit}]);
      await parallelQueue(heads,limit,async head=>{
        // A fast conversation can deliver its own reply without waiting for a slow sibling.
        // Bound consecutive turns to avoid monopolizing the tenant lease.
        for(let i=0;i<4&&!lost;i++){if(!await this.processConversation(connection,head._id,()=>!lost))break;}
      },()=>this.logger.warn('WhatsApp: falha na fila de conversa.'));
    }finally{
      clearInterval(timer);await renewal;
      // A stale worker can never release another worker's reservation.
      await this.connections.updateOne({_id:connection._id,leaseOwner:owner},{$unset:{leaseUntil:1,leaseOwner:1}});
    }
  }
  private async processConversation(connection:any,cid:Types.ObjectId,leaseValid:()=>boolean=()=>true){
    const scope={restaurantId:connection.restaurantId,conversationId:cid,status:'pending'};
    const select='+mediaId +batchMemberKeys +batchedInto +greetingMenu +greetingMenus +greetingMenuParentKey +turnStartedAt +turnReply +turnRetryAt +acceptedTextParts';
    const oldest=await this.messages.findOne(scope).select(select).sort({createdAt:1,_id:1}).lean();
    if(!oldest)return;
    // An interrupted input must finish its journal/control effects first. Otherwise send queued
    // replies before interpreting later inbound messages, even if those arrived during the AI call.
    const control=oldest.direction==='IN'&&(['sair','parar','stop','menu','inicio'].includes(normalize(oldest.text).replace(/[!?.,]+$/g,'').trim())||privacyCommand(oldest.text)==='FORGET');
    const message=oldest.direction==='IN'&&(oldest.turnStartedAt||control)?oldest:
      await this.messages.findOne({...scope,direction:'OUT'}).select(select).sort({createdAt:1,_id:1}).lean()||oldest;
    if(message.turnRetryAt&&new Date(message.turnRetryAt).getTime()>Date.now())return;
    if(!leaseValid())return;
    try{
      if(message.direction==='IN'&&message.turnStartedAt){await this.recoverTurn(connection,message);return true;}
      const turn=await this.prepareBurst(connection,message);if(!turn||!leaseValid())return;
      if(turn.direction==='IN'){
        const start=new Date();
        const claim=await this.messages.updateOne({...scope,_id:turn._id,turnStartedAt:{$exists:false}},{$set:{turnStartedAt:start}});
        if(!claim.modifiedCount)return;
        turn.turnStartedAt=start;
        message.turnStartedAt=start;
      }
      if(!leaseValid())return;
      await this.process(connection,turn);
      if(turn.direction==='IN')await this.messages.updateOne({restaurantId:connection.restaurantId,conversationId:cid,_id:turn._id,status:{$ne:'pending'}},{$unset:{turnReply:1,turnRetryAt:1}},{timestamps:false});
      return true;
    }catch(error){
      const reason=error instanceof BadRequestException||error instanceof ServiceUnavailableException?error.message:'Erro interno ao processar mensagem. Contate o administrador.';
      // The input journal may already exist even if its write acknowledgement was lost.
      // Do not mark it failed or retry the business operation blindly.
      if(message.direction==='IN'){
        if(!message.turnStartedAt&&error instanceof BadRequestException){
          const failed=await this.messages.updateOne({...scope,_id:message._id,turnStartedAt:{$exists:false}},{$set:{status:'failed',error:reason}});
          if(failed.modifiedCount&&Array.isArray(message.batchMemberKeys)&&message.batchMemberKeys.length<MAX_BURST_MESSAGES)await this.messages.updateMany({...scope,direction:'IN',key:{$in:message.batchMemberKeys},turnStartedAt:{$exists:false}},{$set:{status:'failed',error:'Agrupamento inválido; confira a conversa.'}});
        }else await this.messages.updateOne({...scope,_id:message._id},{$set:{turnRetryAt:new Date(Date.now()+queueRetryMs),error:reason}},{timestamps:false});
      }else{
        await this.messages.updateOne({_id:message._id,restaurantId:connection.restaurantId,status:{$in:['pending','sending']}},{$set:{status:error instanceof ServiceUnavailableException?'unknown':'failed',error:reason}});
      }
      await this.connections.updateOne({_id:connection._id},{$set:{lastError:reason}});
    }
  }
  // The journal is written before materializing the outbound row. It is not a transaction with
  // aiDraft: the earlier crash window is deliberately quarantined instead of replayed.
  private async queueTurnReply(message:any,payload:Record<string,unknown>){
    if(message.turnStartedAt){
      const result=await this.messages.updateOne({_id:message._id,restaurantId:payload.restaurantId,conversationId:payload.conversationId,direction:'IN',status:'pending',turnStartedAt:message.turnStartedAt},{$set:{turnReply:payload}});
      if(!result.matchedCount&&!result.modifiedCount)throw new ServiceUnavailableException('Registro de resposta interrompido.');
    }
    await this.messages.updateOne({key:payload.key},{$setOnInsert:payload},{upsert:true});
  }
  private async recoverTurn(connection:any,message:any){
    const scope={restaurantId:connection.restaurantId,conversationId:message.conversationId};
    if(withinWindow(message.sentAt))await this.conversations.updateOne({_id:message.conversationId,restaurantId:connection.restaurantId},{$max:{lastIncomingAt:message.sentAt}},{timestamps:false});
    let c=await this.conversations.findOne({_id:message.conversationId,restaurantId:connection.restaurantId}).lean();
    const store=await this.restaurants.findById(connection.restaurantId).lean();
    const done=async()=>{await this.messages.updateOne({...scope,_id:message._id,status:'pending'},{$set:{status:'received'},$unset:{turnRetryAt:1,error:1,turnReply:1}});};
    if(!c||!store||store.blocked||c.phoneNumberId!==connection.phoneNumberId||!withinWindow(c.lastIncomingAt)||!withinWindow(message.sentAt)){await done();return;}
    const key=`bot:${message.key}`;
    let existing=await this.messages.findOne({...scope,key,direction:'OUT'}).lean();
    const journal=message.turnReply;
    const validJournal=journal&&journal.key===key&&String(journal.restaurantId)===String(scope.restaurantId)&&String(journal.conversationId)===String(scope.conversationId)&&journal.direction==='OUT'&&journal.status==='pending'&&typeof journal.text==='string';
    const command=normalize(message.text).replace(/[!?.,]+$/g,'').trim();
    const stop=['sair','parar','stop'].includes(command);
    const forget=privacyCommand(message.text)==='FORGET';
    const resume=['menu','inicio'].includes(command);
    // Resume is an idempotent control operation, not a replay of a purchase.
    // Never override a human takeover during recovery; the customer can send MENU again.
    if(resume&&connection.enabled&&c.optedOut&&!c.human&&!c.sessionClosedAt){
      await this.conversations.updateOne({_id:c._id,restaurantId:scope.restaurantId,human:{$ne:true},optedOut:true,sessionClosedAt:{$exists:false}},{$set:{optedOut:false},$unset:{handoffRequestedAt:1,audioPromptKey:1}});
      c=await this.conversations.findOne({_id:message.conversationId,restaurantId:connection.restaurantId}).lean();
      if(!c){await done();return;}
    }
    if(forget)await this.conversations.updateOne({_id:c._id,restaurantId:scope.restaurantId},{$set:{memoryForgotAt:new Date()},$unset:{memoryAllowedAt:1,aiTurnMemory:1}});
    if(!existing&&connection.enabled&&(!c.human||stop)&&(!c.optedOut||stop)&&!c.sessionClosedAt){
      const orderReply=!validJournal&&!stop&&!forget&&!resume?await this.ai.recoverInterruptedOrder(c,message.key):null;
      const payload=validJournal?{...journal,...scope,key}: {...scope,key,direction:'OUT',text:stop?'Atendimento automático pausado. Envie MENU para retomar.':resume?'Atendimento automático retomado. Como posso ajudar?':orderReply?.text||interruptedTurnText,status:'pending',source:orderReply?.source||'FALLBACK',controlReply:stop?'stop':''};
      await this.messages.updateOne({key},{$setOnInsert:payload},{upsert:true});
      existing=await this.messages.findOne({...scope,key,direction:'OUT'}).lean();
    }
    if(stop||existing?.controlReply==='stop')await this.conversations.updateOne({_id:c._id,restaurantId:scope.restaurantId},{$set:{optedOut:true},$unset:{handoffRequestedAt:1,aiTurnMemory:1}});
    else if(existing?.controlReply==='handoff'&&connection.enabled&&!c.optedOut)await this.conversations.updateOne({_id:c._id,restaurantId:scope.restaurantId,human:{$ne:true},optedOut:{$ne:true}},{$set:{human:true,handoffRequestedAt:new Date()}});
    await done();
  }
  private async tickLegacy() {
    if (this.busy || !this.readiness().ready) return;
    this.busy = true;
    try {
      // A crashed sender is never blindly retried: Meta may already have accepted it.
      await this.messages.updateMany({ direction: 'OUT', status: 'sending', updatedAt: { $lt: new Date(Date.now()-90000) } }, { $set: { status: 'unknown', error: 'Envio interrompido; confirme no WhatsApp antes de reenviar.' } });
      const tenantIds = await this.messages.distinct('restaurantId', { status: 'pending' });
      const sweep=Date.now()>=this.nextSessionSweep;
      const sweepIds=sweep?await this.conversations.distinct('restaurantId',this.sessionDue()):[];
      if(sweep)this.nextSessionSweep=Date.now()+30000;
      const tenantMap=new Map([...tenantIds,...sweepIds].map(id=>[String(id),id]));
      for (const rid of Array.from(tenantMap.values()).slice(0,100)) {
        const lease = new Date(Date.now()+120000);
        const connection = await this.connections.findOneAndUpdate({ restaurantId: rid, phoneNumberId: { $exists: true }, verifiedAt: { $exists: true }, $or: [{ leaseUntil: { $lte: new Date() } }, { leaseUntil: { $exists: false } }] }, { $set: { leaseUntil: lease }, $unset:{leaseOwner:1} }, { new: true }).select('+encryptedToken').lean();
        if (!connection) continue;
        try {
          if(sweep&&sweepIds.some(id=>String(id)===String(rid)))await this.sweepSessions(rid);
          const message = await this.messages.findOne({ restaurantId: rid, status: 'pending' }).select('+mediaId +batchMemberKeys +batchedInto +greetingMenu +greetingMenus +greetingMenuParentKey +turnStartedAt +turnReply +turnRetryAt +acceptedTextParts').sort({ createdAt: 1, _id: 1 }).lean();
          if (!message) continue;
          if(message.turnRetryAt&&new Date(message.turnRetryAt).getTime()>Date.now())continue;
          try { if(message.direction==='IN'&&message.turnStartedAt)await this.recoverTurn(connection,message);else {const turn=await this.prepareBurst(connection,message); if(turn)await this.process(connection,turn);} }
          catch (error) {
            const reason = error instanceof BadRequestException || error instanceof ServiceUnavailableException ? error.message : 'Erro interno ao processar mensagem. Contate o administrador.';
            if(message.direction==='IN'&&message.turnStartedAt){await this.messages.updateOne({_id:message._id,status:'pending'},{$set:{turnRetryAt:new Date(Date.now()+queueRetryMs),error:reason}},{timestamps:false});continue;}
            if(Array.isArray(message.batchMemberKeys)&&message.batchMemberKeys.length&&message.batchMemberKeys.length<MAX_BURST_MESSAGES){
              await this.messages.updateMany({restaurantId:rid,conversationId:message.conversationId,key:{$in:message.batchMemberKeys},direction:'IN',status:'pending'},{$set:{status:'failed',error:'O agrupamento não foi concluído; confira a conversa.'}});
            }
            await this.messages.updateOne({ _id: message._id }, { $set: { status: message.direction === 'OUT' && error instanceof ServiceUnavailableException ? 'unknown' : 'failed', error: reason } });
            await this.connections.updateOne({ _id: connection._id }, { $set: { lastError: reason } });
          }
        } finally { await this.connections.updateOne({ _id: connection._id, leaseUntil: lease }, { $unset: { leaseUntil: 1 } }); }
      }
    } finally { this.busy = false; }
  }
  // Called only while holding the existing restaurant lease. Persist membership on the oldest
  // message before consuming any member. A restart resumes that exact turn, not a new batch.
  private async prepareBurst(connection:any,message:any):Promise<any|null>{
    const scope={restaurantId:connection.restaurantId,conversationId:message.conversationId};
    if(message.batchedInto){
      // A partially consumed member must never become a second AI request.
      await this.messages.updateOne({...scope,_id:message._id,status:'pending'},{$set:{status:'received'}});return null;
    }
    let keys:string[]|undefined=message.batchMemberKeys;
    if(!keys?.length){
      const window=burstWindow(process.env.WHATSAPP_AI_BURST_MS);
      if(!window||!connection.enabled||!burstText(message)||!withinWindow(message.sentAt))return message;
      const c=await this.conversations.findOne({_id:message.conversationId,restaurantId:connection.restaurantId}).select('+aiDraft').lean();
      if(!c||c.human||c.optedOut||c.sessionClosedAt||c.phoneNumberId!==connection.phoneNumberId||!burstStage(c.aiDraft)||!await this.ai.enabled(connection.restaurantId))return message;
      const rows=await this.messages.find({...scope,status:'pending'}).select('+batchedInto +turnStartedAt').sort({createdAt:1,_id:1}).limit(MAX_BURST_MESSAGES+1).lean();
      if(rows[0]?.key!==message.key)return message;
      const plan=selectBurst(rows,window,Date.now());if(plan.wait)return null;
      if(plan.rows.length<2)return message;
      keys=plan.rows.slice(1).map(r=>r.key);
      const claim=await this.messages.updateOne({...scope,_id:message._id,status:'pending',batchMemberKeys:{$exists:false}},{$set:{batchMemberKeys:keys}});
      if(!claim.modifiedCount)return null;
      message.batchMemberKeys=keys;
    }
    if(!Array.isArray(keys)||keys.length>=MAX_BURST_MESSAGES||new Set(keys).size!==keys.length||keys.includes(message.key))throw new BadRequestException('Agrupamento de mensagens inválido. Consulte a conversa.');
    const found=await this.messages.find({...scope,key:{$in:keys},direction:'IN'}).select('+batchedInto').lean();
    const members=keys.map(key=>found.find(r=>r.key===key));
    if(members.some(r=>!r||!(r.status==='pending'&&!r.batchedInto||r.status==='received'&&r.batchedInto===message.key)))throw new BadRequestException('Agrupamento incompleto. Confira as mensagens antes de continuar.');
    // Original text and Meta IDs remain intact in the chat history. Members are consumed
    // before the anchor so a crash cannot replay them as independent purchases.
    for(const member of members){if(member!.status==='received')continue;const marked=await this.messages.updateOne({...scope,_id:member!._id,status:'pending',batchedInto:{$exists:false}},{$set:{status:'received',batchedInto:message.key}});if(!marked.modifiedCount)throw new BadRequestException('Agrupamento em conferência. Consulte a conversa.');}
    const all=[message,...members];const text=joinBurst(all);
    return {...message,text,fragments:all.map(r=>r.text),sentAt:members.at(-1)!.sentAt};
  }
  private async process(connection: any, message: any) {
    if (message.direction === 'IN' && message.sentAt) {
      await this.conversations.updateOne({ _id: message.conversationId, restaurantId: connection.restaurantId }, { $max: { lastIncomingAt: message.sentAt } });
    }
    let c = await this.conversations.findOne({ _id: message.conversationId, restaurantId: connection.restaurantId }).select('+audioPromptKey').lean();
    const store = await this.restaurants.findById(connection.restaurantId).lean();
    if ((message.direction === 'IN' && !withinWindow(message.sentAt)) || !c || !store || store.blocked || c.phoneNumberId !== connection.phoneNumberId || !withinWindow(c.lastIncomingAt)) {
      await this.messages.updateOne({ _id: message._id }, { $set: { status: 'cancelled', error: 'Conversa indisponível, loja bloqueada ou janela encerrada.' } }); return;
    }
    if (message.direction === 'OUT') {
      const arrivalMatch = /^rappidex-arrival:([a-f0-9]{24})$/i.exec(message.key || '');
      if (arrivalMatch) {
        // Do not reopen a bot session or send an obsolete notice after completion/cancellation.
        const order = this.orders && await this.orders.findOne({ _id: arrivalMatch[1], restaurantId: connection.restaurantId, fulfillment: 'DELIVERY', status: 'OUT_FOR_DELIVERY', rappidexStatus: { $in: ['CHEGOU_DESTINO','AGUARDANDO_CODIGO'] }, rappidexArrivalAt: { $gt: new Date(Date.now()-15*60000) } }).select('_id').lean();
        if (!connection.enabled || c.optedOut || !order) {
          await this.messages.updateOne({ _id: message._id }, { $set: { status: 'cancelled', error: 'Aviso de chegada indisponível ou desatualizado.' } }); return;
        }
      }
      if ((!arrivalMatch && c.sessionClosedAt) || (c.optedOut && message.controlReply !== 'stop') || ((message.key.startsWith('bot:') || message.greetingMenuParentKey) && (!connection.enabled || (c.human && !message.controlReply)))) { await this.messages.updateOne({ _id: message._id }, { $set: { status: 'cancelled' } }); return; }
      // Media is its own durable outbound row. It is sent only after Meta accepted the greeting.
      const scope={restaurantId:connection.restaurantId,conversationId:c._id};
      const menus=activeGreetingMenus(connection);
      const attachment=message.greetingMenu as GreetingAttachment|undefined;
      const followupKeys:string[]=[];
      if(message.greetingMenuParentKey){
        const parent=await this.messages.findOne({...scope,key:message.greetingMenuParentKey,direction:'OUT'}).lean();
        if(!parent||!greetingDelivered(parent.status)||!attachment||!menus.some(m=>sameAttachment(m,attachment))){
          await this.messages.updateOne({_id:message._id},{$set:{status:'cancelled',error:'Saudação não confirmada ou cardápio alterado.'}});return;
        }
      }else if(message.key.startsWith('bot:')){
        const snapshots:GreetingAttachment[]=Array.isArray(message.greetingMenus)?message.greetingMenus:attachment?[attachment]:[];
        for(const [index,item] of snapshots.entries()){
          if(!menus.some(m=>sameAttachment(m,item)))continue;
          const key=greetingMenuKey(message.key)+(index?`:${index}`:'');
          try{await this.messages.updateOne({...scope,key},{$setOnInsert:{...scope,key,direction:'OUT',text:isUploaded(item)?`📎 Cardápio: ${item.name}`:greetingMenuLabel(item),source:'RULE',status:'pending',greetingMenu:item,greetingMenuParentKey:message.key}},{upsert:true});followupKeys.push(key);}
          catch{this.logger.warn('WhatsApp: não foi possível enfileirar um arquivo do cardápio.');}
        }
      }
      const claim = await this.messages.updateOne({ _id: message._id, status: 'pending' }, { $set: { status: 'sending' } });
      if (!claim.modifiedCount) return;
      const token = decryptToken(connection.encryptedToken, process.env.WHATSAPP_ENCRYPTION_KEY!);
      const mediaPayload=message.greetingMenuParentKey&&attachment?(isUploaded(attachment)?uploadedGreetingPayload(attachment,await this.uploadGreetingToMeta(connection,attachment,token)):greetingMenuPayload(attachment)):undefined;
      const parts = !mediaPayload && message.text.length > whatsappTextLimit ? splitWhatsappText(message.text) : null;
      const partIndex = message.acceptedTextParts?.length ?? 0;
      const body = parts ? parts[partIndex] : message.text;
      if (!mediaPayload && !body) throw new BadRequestException('Parte da mensagem indisponível.');
      const data = await sendWithTestRecipientFallback(
        connection.phoneNumberId, c.customerPhone,
        testSenderIds(process.env.WHATSAPP_TEST_PHONE_NUMBER_IDS, process.env.WHATSAPP_TEST_BR_RECIPIENTS),
        (recipient) => this.graph(`${connection.phoneNumberId}/messages`, token, { messaging_product: 'whatsapp', recipient_type: 'individual', to: recipient, ...(mediaPayload || {type:'text',text:{preview_url:false,body}}) }),
        (error) => error instanceof MetaRecipientNotAllowedException,
        () => this.logger.log('WhatsApp: erro 131030; tentando uma vez o formato brasileiro alternativo no remetente de teste.'),
      );
      if (!data.messages?.[0]?.id) throw new ServiceUnavailableException('Meta não confirmou o identificador da mensagem.');
      const metaId = data.messages[0].id;
      if (parts && partIndex < parts.length - 1) {
        await this.messages.updateOne({ _id: message._id, status: 'sending' }, { $set: { status: 'pending' }, $push: { acceptedTextParts: metaId } });
        return;
      }
      const sent = await this.messages.updateOne({ _id: message._id, status: 'sending' }, { $set: { status: 'sent', metaId, sentAt: new Date() } });
      if (parts && sent.matchedCount === 0) return;
      await this.connections.updateOne({ _id: connection._id }, { $set: { lastError: '' } });
      const followupStart=Date.now();
      for(const followupKey of followupKeys){
        if(Date.now()-followupStart>25000)break;
        // Try immediately, preserving ordering; the durable pending row survives a restart.
        // A media failure must never relabel the already accepted greeting as failed.
        try {
          const child=await this.messages.findOne({...scope,key:followupKey,status:'pending'}).select('+greetingMenu +greetingMenus +greetingMenuParentKey').lean();
          if(child){try{await this.process(connection,child);}catch(error){
            const reason=error instanceof BadRequestException||error instanceof ServiceUnavailableException?error.message:'Não foi possível enviar o cardápio da saudação.';
            await this.messages.updateOne({...scope,_id:child._id},{$set:{status:error instanceof ServiceUnavailableException?'unknown':'failed',error:reason}});
          }}
        }catch{this.logger.warn('WhatsApp: falha no envio do cardápio; consulte o histórico.');}
      }
      return;
    }
    if (await this.messages.exists({key:`bot:${message.key}`,restaurantId:connection.restaurantId})) {
      if(connection.enabled&&!c.human&&!c.optedOut){const queued=await this.messages.findOne({key:`bot:${message.key}`,restaurantId:connection.restaurantId,conversationId:c._id,controlReply:'handoff'}).lean();if(queued)await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,human:{$ne:true},optedOut:{$ne:true}},{$set:{human:true,handoffRequestedAt:new Date()}});}
      await this.messages.updateOne({_id:message._id},{$set:{status:'received'}}); return; }
    // Reopen only on a new customer message; explicit opt-out remains respected.
    const sentMs=new Date(message.sentAt).getTime();
    if(c.sessionClosedAt&&sentMs<Math.floor(new Date(c.sessionClosedAt).getTime()/1000)*1000){
      await this.messages.updateOne({_id:message._id},{$set:{status:'received'}});return;
    }
    if(c.sessionClosedAt){
      await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,sessionClosedAt:c.sessionClosedAt},{$set:{human:false,sessionStartedAt:new Date()},$unset:{sessionClosedAt:1,sessionClosedReason:1,aiTurnMemory:1,handoffRequestedAt:1,sessionCheckedAt:1,audioPromptKey:1}});
      c=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).select('+audioPromptKey').lean();if(!c)return;
    }else if(!c.activeOrderKeys?.length&&isIdle(c.lastProcessedIncomingAt,sentMs)&&!(await this.ai.linkedOrders(c)).length){
      // Catch a new message after a gap even if the periodic sweep hasn't run yet.
      const reset=await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,'aiDraft.pendingKey':{$exists:false}},{$set:{human:false,sessionStartedAt:new Date()},$unset:{aiDraft:1,aiTurnMemory:1,handoffRequestedAt:1,audioPromptKey:1}});
      if(reset.modifiedCount){c=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).select('+audioPromptKey').lean();if(!c)return;}
    }
    if(!c.sessionStartedAt){const started=new Date();await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,sessionStartedAt:{$exists:false}},{$set:{sessionStartedAt:started}},{timestamps:false});c={...c,sessionStartedAt:started};}
    await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId},{$max:{lastProcessedIncomingAt:message.sentAt}},{timestamps:false});
    const isAudio=message.mediaKind==='audio';
    if(isAudio){
      // No download, no transcription, no paid model call. Mark every audio, including legacy queued media.
      await this.messages.updateOne({_id:message._id,restaurantId:connection.restaurantId},{$set:{transcriptionStatus:'UNAVAILABLE',error:'audio_text_only'},$unset:{mediaId:1}});
      if(connection.enabled&&!c.human&&!c.optedOut){
        const reply=audioPolicy(c.audioPromptKey,message.key);
        // Retrying the same input after a crash must not count as a second audio.
        if(!reply.human)await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,human:{$ne:true},optedOut:{$ne:true}},{$set:{audioPromptKey:message.key}});
        const live=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).lean();
        if(live&&!live.human&&!live.optedOut){
          await this.queueTurnReply(message,{restaurantId:connection.restaurantId,conversationId:c._id,key:`bot:${message.key}`,direction:'OUT',text:reply.text,source:'RULE',controlReply:reply.human?'handoff':'',status:'pending'});
          if(reply.human)await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId,human:{$ne:true},optedOut:{$ne:true}},{$set:{human:true,handoffRequestedAt:new Date()}});
        }
      }
      await this.messages.updateOne({_id:message._id},{$set:{status:'received'}});return;
    }
    if(c.audioPromptKey&&(message.incomingKind==='text'||!message.text.startsWith('[')))await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId},{$unset:{audioPromptKey:1}});
    const command = normalize(message.text).replace(/[!?.,]+$/g,'').trim();
    // Revocation is honored even if the bot was disabled or a human took over. No automatic reply is forced in these cases.
    if(privacyCommand(message.text)==='FORGET')await this.conversations.updateOne({_id:c._id,restaurantId:connection.restaurantId},{$set:{memoryForgotAt:new Date()},$unset:{memoryAllowedAt:1,aiTurnMemory:1}});
    const resume = ['menu','inicio'].includes(command);
    const stop = ['sair','parar','stop'].includes(command);
    const eligible = connection.enabled && (resume || stop || (!c.human && !c.optedOut));
    if (resume && connection.enabled) await this.conversations.updateOne({ _id: c._id }, { $set: { human: false, optedOut: false }, $unset: { handoffRequestedAt: 1, audioPromptKey: 1 } });
    if (eligible) {
      const setting = await this.settings.findOne({ restaurantId: connection.restaurantId }).lean();
      const botData = { name: store.name, customerName: c.customerName, menuUrl: this.menuUrl(store.slug), ...messageTemplates(connection), address: store.address, mapUrl: store.mapUrl, openingHours: setting?.openingHours || [], timezone: store.timezone, open: store.open, deliveryEnabled: setting?.deliveryEnabled === true, pickupEnabled: setting?.pickupEnabled !== false };
      const nonText = message.text.startsWith('[Mensagem não textual');
      let locationReply: string|undefined;
      if(message.incomingKind==='location_unavailable'||message.incomingKind==='unsupported'||(nonText&&!message.incomingKind)){
        const saved=await this.conversations.findOne({_id:c._id,restaurantId:connection.restaurantId}).select('+aiDraft').lean();
        locationReply=locationRecoveryReply(message,saved?.aiDraft);
      }
      const effectiveText = nonText ? 'atendente' : message.text;
      const fixed = botReply(effectiveText, botData);
      const menuRequest = requestedMenuKind(effectiveText);
      const numericCheckout = !!choiceNumbers(command) && await this.ai.expectsNumber(c);
      const confirming = !numericCheckout&&(orderAuthorization(effectiveText)||unifiedEnabled()&&contextualYes(effectiveText)||(!/[?？]/u.test(effectiveText)&&/^confirmar\s+[a-f0-9]{8}$/.test(command)))&&await this.ai.expectsConfirmation(c);
      const outboundScope={restaurantId:connection.restaurantId,conversationId:c._id,direction:'OUT'};
      const promptFields='key status sentAt createdAt +acceptedTextParts +relatedConfirmation';
      const latestPrompt = numericCheckout||confirming ? await this.messages.findOne({...outboundScope,key:{$regex:'^bot:'}}).sort({createdAt:-1,_id:-1}).select(promptFields).lean() : null;
      const expectedPrompt=confirming?await this.ai.confirmationPromptKey(c):undefined;
      const prompt=expectedPrompt&&latestPrompt?.relatedConfirmation===expectedPrompt
        ? await this.messages.findOne({...outboundScope,key:expectedPrompt}).select(promptFields).lean()
        : latestPrompt;
      const wrongPrompt=expectedPrompt===null||!!expectedPrompt&&prompt?.key!==expectedPrompt;
      const staleNumber = numericCheckout && (operationalCoreEnabled()&&!prompt || arrivedBeforePrompt(message,prompt,true));
      const staleConfirmation=confirming&&(operationalCoreEnabled()&&!prompt||arrivedBeforePrompt(message,prompt));
      const track = ['5','acompanhar pedido','status do pedido','onde esta meu pedido'].includes(command);
      let reply: {text:string;human?:boolean;optedOut?:boolean;source?:'AI'|'RULE'|'FALLBACK';sendGreetingMenu?:boolean;sendRequestedMenu?:boolean;relatedConfirmation?:string} = {...fixed,source:'RULE',sendGreetingMenu:isGreeting(effectiveText)};
      if(locationReply)reply={text:locationReply,source:'RULE'};
      else if(wrongPrompt&&(!staleConfirmation||operationalCoreEnabled()&&!prompt)){const review=await this.ai.respond(c,{...message,text:'resumo',aiSafetyReview:true},store,botData);reply=review?{...review,source:review.source||'RULE'}:{text:'Vamos revisar o pedido antes de enviar.',source:'RULE'};}
      else if (staleConfirmation) reply={text:'Recebi sua resposta antes de enviar a revisão do pedido. Confira a última mensagem e confirme novamente, por favor.',source:'RULE'};
      else if (staleNumber) reply = {text:'Só para não confundir as opções: responda à última pergunta pelo nome ou envie o número novamente. 😊',source:'RULE'};
      else if(menuRequest){
        // Explicit file requests reuse the same durable, tenant-scoped media queue as the greeting.
        // No model call or cart mutation is needed to deliver configured files.
        const files=activeGreetingMenus(connection);
        const sendFiles=menuRequest!=='digital'&&files.length>0;
        const text=menuRequest==='files'?(sendFiles?'Claro! 😊 Segue o cardápio em anexo.':`Ainda não temos um cardápio em arquivo cadastrado. Você pode consultar o digital:${menuHint(botData.menuUrl)}`):
          `Claro! 😊 Confira nosso cardápio:${menuHint(botData.menuUrl)}${sendFiles?' Vou enviar os arquivos por aqui também.':''}`;
        reply={text,source:'RULE',sendGreetingMenu:sendFiles};
      }
      else if (track && !numericCheckout && (command==='5' || process.env.WHATSAPP_AI_FIRST==='false' || !await this.ai.enabled(c.restaurantId))) reply = {text:await this.ai.track(c),source:'RULE'};
      else if (!(stop || (fixed.human && !numericCheckout) || message.text.startsWith('[Mensagem não textual'))) {
        try {
          // Only a standalone first greeting in this session may send the configured attachments.
          let aiInitialGreeting: boolean|undefined;
          if(process.env.WHATSAPP_AI_FIRST!=='false'&&isGreeting(effectiveText)&&await this.ai.enabled(c.restaurantId)){
            const prior=await this.messages.exists({restaurantId:connection.restaurantId,conversationId:c._id,direction:'OUT',key:{$regex:'^bot:'},createdAt:{$gte:c.sessionStartedAt},status:{$nin:['cancelled','failed']}});
            aiInitialGreeting=!prior;
          }
          const aiReply=await this.ai.respond(c,{...message,aiInitialGreeting},store,botData); if(aiReply)reply={...aiReply,source:aiReply.source||'RULE'};
        }
        catch (error) {
          // Never replay a failed turn: it may already have persisted a cart or an order.
          const code=(error as {code?:unknown}|null)?.code;
          this.logger.warn(`IA: falha interna no fluxo loja=${connection.restaurantId} tipo=${error instanceof Error?error.name:'unknown'}${typeof code==='number'&&Number.isSafeInteger(code)?` codigo=${code}`:''}`);
          // A journaled turn has a recovery-only path. Do not force a handoff or
          // re-run a business action merely because a dependency threw an exception.
          if(message.turnStartedAt)throw new ServiceUnavailableException('Atendimento interrompido; recuperação pendente.');
          // Legacy turns lack the durable journal; retain their conservative handoff.
          reply={text:'Vou encaminhar seu atendimento à equipe da loja para continuar por aqui.',human:true,source:'FALLBACK'};
        }
      }
      // Recheck after AI calls: a human takeover must suppress bot replies.
      const live = await this.conversations.findOne({ _id:c._id, restaurantId:connection.restaurantId }).lean();
      if (!live || (live.optedOut && !stop) || (live.human && !reply.human && !reply.optedOut)) { await this.messages.updateOne({_id:message._id},{$set:{status:'received'}}); return; }
      // Deterministic key prevents duplicate replies after a worker restart.
      const greetingMenus=(reply.sendGreetingMenu||reply.sendRequestedMenu)&&!reply.human&&!reply.optedOut?activeGreetingMenus(connection):[];
      const greetingMenu=greetingMenus.length===1&&!isUploaded(greetingMenus[0])?greetingMenus[0]:undefined;
      await this.queueTurnReply(message,{restaurantId:connection.restaurantId,conversationId:c._id,key:`bot:${message.key}`,direction:'OUT',text:reply.text,source:reply.source||'RULE',controlReply:reply.optedOut?'stop':reply.human?'handoff':'',status:'pending',...(reply.relatedConfirmation?{relatedConfirmation:reply.relatedConfirmation}:{}),...(greetingMenu?{greetingMenu}:greetingMenus.length?{greetingMenus}:{})});
      if (reply.human || (nonText&&!locationReply)) await this.conversations.updateOne({ _id: c._id, restaurantId: connection.restaurantId, human: { $ne: true }, optedOut: { $ne: true } }, { $set: { human: true, handoffRequestedAt: new Date() } });
    }
    if (stop) await this.conversations.updateOne({ _id: c._id }, { $set: { optedOut: true }, $unset: { handoffRequestedAt: 1, aiTurnMemory:1 } });
    await this.messages.updateOne({ _id: message._id }, { $set: { status: 'received' }, ...(message.turnStartedAt?{$unset:{turnReply:1,turnRetryAt:1,error:1}}:{}) });
  }
}
