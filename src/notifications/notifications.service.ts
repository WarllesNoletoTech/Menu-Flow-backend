import { employeeAccess } from '../auth/employee-access';
import { ConflictException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { NotificationPreference, OneSignalSubscriptionRecord, Restaurant, User } from '../common/schemas';
import { Role } from '../common/roles';
import { createHash } from 'node:crypto';

export type NotificationPreferencesInput = {
  enabled?: boolean;
  newOrder?: boolean;
  orderCancelled?: boolean;
  orderStatus?: boolean;
};

type NotificationKind = 'newOrder' | 'orderCancelled' | 'orderStatus';
type PushPayload = {
  title: string;
  body: string;
  tag: string;
  url: string;
  icon?: string;
  badge?: string;
  kind?: NotificationKind | 'test';
};

type OneSignalResponse = {
  id?: string;
  recipients?: number;
  errors?: unknown;
};

const DEFAULT_ONESIGNAL_APP_ID = '2a519701-a888-4d97-90e3-e345d2dd3bea';

@Injectable()
export class NotificationsService implements OnModuleInit {
  private readonly logger = new Logger(NotificationsService.name);
  private oneSignalAppId = '';
  private oneSignalApiKey = '';
  private frontendOrigin = 'https://menuflowexpress.vercel.app';

  constructor(
    @InjectModel(NotificationPreference.name)
    private readonly preferences: Model<NotificationPreference>,
    @InjectModel(OneSignalSubscriptionRecord.name)
    private readonly oneSignalSubscriptions: Model<OneSignalSubscriptionRecord>,
    @InjectModel(User.name)
    private readonly users: Model<User>,
    @InjectModel(Restaurant.name)
    private readonly restaurants: Model<Restaurant>,
    private readonly config: ConfigService,
  ) {}

  onModuleInit() {
    this.configureOneSignal();
  }

  async getPreferences(userId: string) {
    const uid = this.objectId(userId);
    const row = await this.preferences.findOneAndUpdate(
      { userId: uid },
      { $setOnInsert: { userId: uid, enabled: true, newOrder: true, orderCancelled: true, orderStatus: false } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    ).lean();
    if (!row) throw new Error('Não foi possível carregar as preferências de notificação.');
    const deviceCount = await this.oneSignalSubscriptions.countDocuments({ userId: uid, active: true });
    return {
      enabled: row.enabled,
      newOrder: row.newOrder,
      orderCancelled: row.orderCancelled,
      orderStatus: row.orderStatus,
      deviceCount,
      publicKey: null,
      oneSignalAppId: this.oneSignalAppId,
      pushAvailable: this.oneSignalReady(),
      provider: 'onesignal' as const,
    };
  }

  async updatePreferences(userId: string, input: NotificationPreferencesInput) {
    const uid = this.objectId(userId);
    const changes: NotificationPreferencesInput = {};
    for (const key of ['enabled', 'newOrder', 'orderCancelled', 'orderStatus'] as const) {
      if (typeof input[key] === 'boolean') changes[key] = input[key];
    }
    await this.preferences.findOneAndUpdate(
      { userId: uid },
      { $set: changes, $setOnInsert: { userId: uid } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    return this.getPreferences(userId);
  }

  async saveOneSignalSubscription(userId: string, subscriptionId: string, deviceId?: string, userAgent?: string) {
    const uid = this.objectId(userId);
    const cleanSubscriptionId = String(subscriptionId || '').trim();
    if (!cleanSubscriptionId) throw new Error('Subscription ID do OneSignal é obrigatório.');
    const cleanDeviceId = deviceId?.trim() || undefined;

    // Libera a chave única (usuário, dispositivo) antes de gravar uma inscrição rotacionada.
    // Só desativa registros da mesma conta/dispositivo; não remove histórico.
    if (cleanDeviceId) {
      await this.oneSignalSubscriptions.updateMany(
        { userId: uid, deviceId: cleanDeviceId, subscriptionId: { $ne: cleanSubscriptionId } },
        { $set: { active: false }, $unset: { deviceId: 1 } },
      );
    }
    const filter = { subscriptionId: cleanSubscriptionId };
    const changes = { $set: { userId: uid, active: true, lastSeenAt: new Date(), ...(cleanDeviceId ? { deviceId: cleanDeviceId } : {}), ...(userAgent ? { userAgent } : {}) } };
    try {
      await this.oneSignalSubscriptions.updateOne(filter, changes, { upsert: true });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
      // Duas abas podem registrar a mesma inscrição simultaneamente. Não force
      // a troca de um dispositivo concorrente: repita apenas a atualização exata.
      const retry = await this.oneSignalSubscriptions.updateOne(filter, changes, { upsert: false });
      if (!retry.matchedCount) throw new ConflictException('Inscrição concorrente. Atualize a página e tente ativar novamente.');
    }

    return {
      ok: true,
      provider: 'onesignal' as const,
      subscriptionId: cleanSubscriptionId,
      deviceCount: await this.oneSignalSubscriptions.countDocuments({ userId: uid, active: true }),
    };
  }

  async removeOneSignalSubscription(userId: string, subscriptionId: string) {
    const uid = this.objectId(userId);
    const cleanSubscriptionId = String(subscriptionId || '').trim();
    if (cleanSubscriptionId) {
      await this.oneSignalSubscriptions.updateOne(
        { userId: uid, subscriptionId: cleanSubscriptionId },
        { $set: { active: false, lastSeenAt: new Date() } },
      );
    }
    return {
      ok: true,
      provider: 'onesignal' as const,
      deviceCount: await this.oneSignalSubscriptions.countDocuments({ userId: uid, active: true }),
    };
  }

  /**
   * Endpoints mantidos por compatibilidade temporária com instalações antigas.
   * O envio atual usa OneSignal e não precisa armazenar Web Push/VAPID no Menu Flow.
   */
  async saveSubscription(_userId: string, _subscription: unknown, _userAgent?: string) {
    return { ok: true, deviceCount: 0, provider: 'onesignal' };
  }

  async removeSubscription(_userId: string, _endpoint: string) {
    return { ok: true, deviceCount: 0, provider: 'onesignal' };
  }

  async renewSubscription(_oldEndpoint: string, _oldAuth: string, _subscription: unknown) {
    return { ok: false, provider: 'onesignal' };
  }

  async pullPendingNotifications(_deliveryToken: string) {
    return { ok: false, notifications: [] as PushPayload[], provider: 'onesignal' };
  }

  async sendTest(userId: string) {
    const user = await this.users.findById(this.objectId(userId)).lean();
    if (!user) return { ok: false, sent: 0 };
    const sent = await this.sendToUsers(
      [user],
      'newOrder',
      (target) => ({
        title: '🔔 Teste de notificação — Menu Flow',
        body: target.role === Role.SUPER_ADMIN
          ? 'Tudo certo! As notificações administrativas estão funcionando neste dispositivo.'
          : 'Tudo certo! Você receberá avisos dos pedidos da sua loja neste dispositivo.',
        tag: `mf-test-${target._id.toString()}`,
        url: target.role === Role.SUPER_ADMIN ? '/admin/notificacoes' : '/empresa/notificacoes',
        kind: 'test',
      }),
      true,
      true,
    );
    return { ok: sent > 0, sent };
  }

  async notifyNewOrder(input: {
    restaurantId: string;
    restaurantName: string;
    orderNumber?: string;
    totalCents: number;
    fulfillment: string;
    deliveryKey?: string;
  }) {
    const users = await this.notificationRecipients(input.restaurantId);
    const number = this.orderNumber(input.orderNumber);
    const total = (input.totalCents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const service = input.fulfillment === 'DELIVERY' ? 'Entrega' : input.fulfillment === 'TABLE' ? 'Mesa / salão' : 'Retirada no local';

    await this.sendToUsers(users, 'newOrder', (user) => ({
      title: user.role === Role.SUPER_ADMIN
        ? `🛎️ Novo pedido • ${input.restaurantName}`
        : input.fulfillment === 'TABLE' ? '🍽️ Novo pedido de mesa' : '🛎️ Novo pedido recebido!',
      body: user.role === Role.SUPER_ADMIN
        ? `${number} • ${total} • ${service}. Toque para acompanhar.`
        : input.fulfillment === 'TABLE'
          ? `${number} • ${total} • ${service}. O pedido foi enviado direto para a cozinha.`
          : `${number} • ${total} • ${service}. Toque para abrir e aceitar o pedido.`,
      tag: `new-order-${input.orderNumber || Date.now()}`,
      url: user.role === Role.SUPER_ADMIN
        ? '/admin/pedidos'
        : input.fulfillment === 'TABLE' ? '/empresa/mesas' : '/empresa/pedidos?status=pending',
      kind: 'newOrder',
    }), false, false, input.deliveryKey);
  }

  async notifyOrderCancelled(input: {
    restaurantId: string;
    orderNumber?: string;
    reason?: string;
  }) {
    const [users, restaurant] = await Promise.all([
      this.notificationRecipients(input.restaurantId),
      this.restaurants.findById(this.objectId(input.restaurantId)).lean(),
    ]);
    const store = restaurant?.tradeName || restaurant?.name || 'Estabelecimento';
    const number = this.orderNumber(input.orderNumber);
    const reason = input.reason?.trim();

    await this.sendToUsers(users, 'orderCancelled', (user) => ({
      title: user.role === Role.SUPER_ADMIN
        ? `❌ Pedido cancelado • ${store}`
        : '❌ Pedido cancelado ou recusado',
      body: reason
        ? `${number} foi cancelado. Motivo: ${reason}`
        : `${number} foi cancelado ou recusado. Toque para ver os detalhes.`,
      tag: `cancelled-${input.orderNumber || 'pedido'}`,
      url: user.role === Role.SUPER_ADMIN ? '/admin/pedidos?status=cancelled' : '/empresa/pedidos?status=cancelled',
      kind: 'orderCancelled',
    }));
  }

  async notifyOrderStatus(input: {
    restaurantId: string;
    orderNumber?: string;
    status: string;
  }) {
    const [users, restaurant] = await Promise.all([
      this.notificationRecipients(input.restaurantId),
      this.restaurants.findById(this.objectId(input.restaurantId)).lean(),
    ]);
    const store = restaurant?.tradeName || restaurant?.name || 'Estabelecimento';
    const number = this.orderNumber(input.orderNumber);
    const status = this.statusNotification(input.status, number);

    await this.sendToUsers(users, 'orderStatus', (user) => ({
      title: user.role === Role.SUPER_ADMIN ? `${status.title} • ${store}` : status.title,
      body: status.body,
      tag: `status-${input.orderNumber || 'pedido'}-${input.status}`,
      url: user.role === Role.SUPER_ADMIN ? '/admin/pedidos' : '/empresa/pedidos',
      kind: 'orderStatus',
    }));
  }

  async notifyTableBillRequested(input: { restaurantId: string; tableName: string; totalCents: number }) {
    if (!Types.ObjectId.isValid(input.restaurantId)) return;
    const rid = new Types.ObjectId(input.restaurantId);
    const users = await this.users.find({
      restaurantId: rid,
      active: true,
      $and: [
        { $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }] },
        {
          $or: [
            { role: Role.RESTAURANT_ADMIN },
            { role: Role.EMPLOYEE, employeePosition: { $in: ['CASHIER', 'MANAGER'] } },
            { role: Role.EMPLOYEE, permissions: { $in: ['TABLES_PAYMENT', 'TABLES_PRINT', 'TABLES_CLOSE'] } },
          ],
        },
      ],
    }).lean();
    const total = (Number(input.totalCents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    await this.sendToUsers(users.filter(u=>u.role===Role.RESTAURANT_ADMIN||employeeAccess(u).includes('TABLES_PAYMENT')), 'orderStatus', (user) => ({
      title: `🧾 Conta solicitada · ${input.tableName}`,
      body: `Total ${total}. A conta já está na fila do caixa para imprimir ou receber.`,
      tag: `table-bill-${input.restaurantId}-${input.tableName}`,
      url: user.role === Role.EMPLOYEE ? '/funcionario/mesas' : '/empresa/mesas',
      kind: 'orderStatus',
    }), true, false);
  }

  async notifyTableOrderReady(input: { restaurantId:string;waiterId: string; tableName: string; orderNumber?: string }) {
    if (!Types.ObjectId.isValid(input.waiterId)) return;
    const waiter = await this.users.findOne({ _id: new Types.ObjectId(input.waiterId),restaurantId:this.objectId(input.restaurantId), role: Role.EMPLOYEE, active: true, deletedAt: null }).lean();
    if (!waiter || !employeeAccess(waiter).includes('TABLES_VIEW')) return;
    const number = this.orderNumber(input.orderNumber);
    await this.sendToUsers([waiter], 'orderStatus', () => ({
      title: `🍽️ ${input.tableName} · pedido pronto`,
      body: `${number} está pronto para retirada e entrega na mesa.`,
      tag: `table-ready-${input.orderNumber || Date.now()}`,
      url: '/funcionario/mesas',
      kind: 'orderStatus',
    }), true, false);
  }

  async notifyCourierEvent(restaurantId:string, recipients:string[], merchant:boolean, text:string, key:string, offer=false){
    const users=await this.users.find({restaurantId:this.objectId(restaurantId),active:true,deletedAt:null,
      ...(merchant?{role:Role.RESTAURANT_ADMIN}:{role:Role.EMPLOYEE,employeePosition:'COURIER',_id:{$in:recipients},...(offer?{courierAvailable:true,$expr:{$lt:[{$size:{$ifNull:['$courierJobs',[]]}},'$courier.limit']}}:{})})}).lean();
    return this.sendToUsers(users,'orderStatus',()=>({title:'Menu Flow • Entregas',body:text,tag:key,
      url:merchant?'/empresa/entregadores':'/entregador'}),true,false,key);
  }

  async notifyMerchantOperationalAlert(restaurantId: string, stock: number, due: number, day: string, campaigns = 0) {
    const rid = this.objectId(restaurantId);
    const users = await this.users.find({ restaurantId: rid, role: Role.RESTAURANT_ADMIN, active: true, deletedAt: null }).lean();
    return this.sendToUsers(users, 'orderStatus', () => ({
      title: 'Menu Flow — Pendências da operação',
      body: `${stock} insumos no mínimo ou abaixo; ${due} contas a vencer hoje ou vencidas; ${campaigns} campanhas planejadas pendentes. Confira a central.`,
      tag: `merchant-alert-${restaurantId}-${day}`,
      url: '/empresa/alertas',
    }), true, false);
  }

  private async notificationRecipients(restaurantId: string) {
    const rid = this.objectId(restaurantId);
    return this.users.find({
      active: true,
      $and: [
        { $or: [{ role: Role.SUPER_ADMIN }, { role: Role.RESTAURANT_ADMIN, restaurantId: rid }] },
        { $or: [{ deletedAt: { $exists: false } }, { deletedAt: null }] },
      ],
    }).lean();
  }

  private async sendToUsers(
    users: Array<any>,
    kind: NotificationKind,
    payloadFor: (user: any) => PushPayload,
    ignoreTypePreference = false,
    ignoreMasterPreference = false,
    deliveryKey?: string,
  ) {
    if (!this.oneSignalReady() || users.length === 0) return 0;

    const userIds = users.map((user) => user._id as Types.ObjectId);
    const preferenceRows = await this.preferences.find({ userId: { $in: userIds } }).lean();
    const preferenceByUser = new Map(preferenceRows.map((row) => [row.userId.toString(), row]));

    // O OneSignal recomenda identificar o usuário com External ID e deixar a
    // própria plataforma resolver todas as inscrições ativas daquele usuário.
    // Isso evita depender de Subscription IDs salvos no nosso banco que podem
    // ficar obsoletos quando Chrome/Android rotaciona a inscrição em segundo plano.
    const groups = new Map<string, { payload: PushPayload; externalIds: string[] }>();
    for (const user of users) {
      const userId = user._id.toString();
      const preference = preferenceByUser.get(userId);
      const enabled = preference?.enabled ?? true;
      const kindEnabled = preference?.[kind] ?? (kind === 'orderStatus' ? false : true);
      if ((!ignoreMasterPreference && !enabled) || (!ignoreTypePreference && !kindEnabled)) continue;

      const payload = payloadFor(user);
      const key = JSON.stringify([payload.title, payload.body, payload.url, payload.tag, payload.kind]);
      const current = groups.get(key) || { payload, externalIds: [] };
      const externalId = this.externalId(userId);
      if (!current.externalIds.includes(externalId)) current.externalIds.push(externalId);
      groups.set(key, current);
    }

    let sent = 0;
    for (const group of groups.values()) {
      try {
        if (group.externalIds.length) {
          const key = deliveryKey ? this.notificationUuid(deliveryKey, group.payload.url) : undefined;
          sent += await this.sendOneSignalToAliases(group.externalIds, group.payload, key);
        }
      } catch (error) {
        if (deliveryKey) throw error;
        this.logger.warn(`Falha ao enviar notificação via OneSignal: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return sent;
  }

  private oneSignalMessage(payload: PushPayload) {
    const icon = this.absoluteUrl(payload.icon || '/assets/branding/menu-flow-notification-icon.png');
    const badge = this.absoluteUrl(payload.badge || '/assets/branding/menu-flow-notification-icon.png');
    const url = this.absoluteUrl(payload.url);
    return {
      app_id: this.oneSignalAppId,
      headings: { en: payload.title, pt: payload.title },
      contents: { en: payload.body, pt: payload.body },
      web_url: url,
      chrome_web_icon: icon,
      chrome_web_badge: badge,
      // Mantém a mensagem disponível quando o aparelho estiver temporariamente
      // offline ou o PWA tiver sido removido da lista de apps recentes.
      ttl: 86400,
      name: `menu-flow-${payload.tag}`.slice(0, 128),
      data: {
        source: 'MENU_FLOW',
        type: payload.kind || 'notification',
        route: payload.url,
        tag: payload.tag,
      },
    };
  }

  private async sendOneSignalToSubscriptions(subscriptionIds: string[], payload: PushPayload) {
    if (!subscriptionIds.length) return 0;
    const response = await fetch('https://api.onesignal.com/notifications?c=push', {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
      headers: {
        Authorization: `Key ${this.oneSignalApiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        ...this.oneSignalMessage(payload),
        include_subscription_ids: subscriptionIds,
      }),
    });

    const data = await response.json().catch(() => ({})) as OneSignalResponse;
    if (!response.ok) {
      throw new Error(`OneSignal respondeu HTTP ${response.status}.`);
    }
    if (!data.id) {
      this.logger.warn(`OneSignal aceitou a requisição, mas não criou mensagem para os Subscription IDs informados.`);
      return 0;
    }
    this.logger.log(`Push OneSignal criado para ${subscriptionIds.length} Subscription ID(s). Mensagem=${data.id}.`);
    return typeof data.recipients === 'number' ? data.recipients : subscriptionIds.length;
  }

  private notificationUuid(deliveryKey: string, destination: string) {
    const hash = createHash('md5').update(`menu-flow:order:${deliveryKey}:${destination}`).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-3${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20)}`;
  }

  private async sendOneSignalToAliases(externalIds: string[], payload: PushPayload, idempotencyKey?: string) {
    if (!externalIds.length) return 0;
    const response = await fetch('https://api.onesignal.com/notifications?c=push', {
      method: 'POST',
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
      headers: {
        Authorization: `Key ${this.oneSignalApiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        ...this.oneSignalMessage(payload),
        target_channel: 'push',
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        include_aliases: { external_id: externalIds },
      }),
    });

    const data = await response.json().catch(() => ({})) as OneSignalResponse;
    if (!response.ok) {
      throw new Error(`OneSignal respondeu HTTP ${response.status}.`);
    }
    if (!data.id) {
      this.logger.warn(`OneSignal aceitou a requisição por alias, mas não criou mensagem. Nenhuma inscrição válida foi encontrada.`);
      return 0;
    }
    this.logger.log(`Push OneSignal criado por alias para ${externalIds.length} usuário(s). Mensagem=${data.id}.`);
    return typeof data.recipients === 'number' ? data.recipients : externalIds.length;
  }

  private configureOneSignal() {
    this.oneSignalAppId = this.config.get<string>('ONESIGNAL_APP_ID')?.trim() || DEFAULT_ONESIGNAL_APP_ID;
    this.oneSignalApiKey =
      this.config.get<string>('ONESIGNAL_REST_API_KEY')?.trim() ||
      this.config.get<string>('ONESIGNAL_APP_API_KEY')?.trim() ||
      this.config.get<string>('ONESIGNAL_API_KEY')?.trim() ||
      '';

    const configuredFrontend = this.config.get<string>('FRONTEND_URL')?.split(',')[0]?.trim();
    if (configuredFrontend?.startsWith('http://') || configuredFrontend?.startsWith('https://')) {
      this.frontendOrigin = configuredFrontend.replace(/\/$/, '');
    }

    if (this.oneSignalReady()) {
      this.logger.log('Notificações OneSignal inicializadas para o Menu Flow.');
    } else {
      this.logger.warn('OneSignal não está pronto. Configure ONESIGNAL_REST_API_KEY no backend.');
    }
  }

  private oneSignalReady() {
    return Boolean(this.oneSignalAppId && this.oneSignalApiKey);
  }

  private externalId(userId: string) {
    return `mf-staff:${userId}`;
  }

  private absoluteUrl(pathOrUrl: string) {
    if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
    return `${this.frontendOrigin}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`;
  }

  private orderNumber(value?: string) {
    const clean = value?.trim();
    if (!clean) return 'Pedido';
    return clean.startsWith('#') ? clean : `#${clean}`;
  }

  private statusNotification(status: string, number: string) {
    const byStatus: Record<string, { title: string; body: string }> = {
      PENDING: {
        title: '⏳ Pedido aguardando aceitação',
        body: `${number} está aguardando aceitação.`,
      },
      ACCEPTED: {
        title: '✅ Pedido aceito',
        body: `${number} foi aceito e entrou em andamento.`,
      },
      PREPARING: {
        title: '👨‍🍳 Pedido em preparo',
        body: `${number} começou a ser preparado.`,
      },
      READY: {
        title: '📦 Pedido pronto',
        body: `${number} está pronto para a próxima etapa.`,
      },
      DELIVERED_TO_TABLE: {
        title: '🍽️ Pedido entregue na mesa',
        body: `${number} foi entregue no salão.`,
      },
      OUT_FOR_DELIVERY: {
        title: '🛵 Pedido saiu para entrega',
        body: `${number} saiu para entrega ao cliente.`,
      },
      COMPLETED: {
        title: '🎉 Pedido finalizado',
        body: `${number} foi concluído com sucesso.`,
      },
      REJECTED: {
        title: '❌ Pedido recusado',
        body: `${number} foi recusado.`,
      },
      CANCELLED: {
        title: '❌ Pedido cancelado',
        body: `${number} foi cancelado.`,
      },
    };
    return byStatus[status] || {
      title: '🔔 Pedido atualizado',
      body: `${number} teve uma atualização de status.`,
    };
  }

  private objectId(value: string) {
    if (!Types.ObjectId.isValid(value)) throw new Error('Identificador inválido.');
    return new Types.ObjectId(value);
  }
}
