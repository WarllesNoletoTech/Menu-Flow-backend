import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Order } from '../common/schemas';
import { WhatsappConnection, WhatsappConversation, WhatsappMessage } from '../whatsapp/whatsapp.schemas';
import { withinWindow } from '../whatsapp/whatsapp.logic';

// A short expiry prevents sending an obsolete arrival notice after a delayed webhook.
export const ARRIVAL_NOTICE_MAX_AGE_MS = 15 * 60 * 1000;

export function arrivalRecipient(phone: string): string | undefined {
  if (typeof phone !== 'string' || !/^[+\d\s().-]+$/.test(phone)) return undefined;
  const digits = phone.replace(/\D/g, '');
  if (/^55[1-9]\d\d{8,9}$/.test(digits)) return digits;
  if (!phone.trim().startsWith('+') && /^[1-9]\d\d{8,9}$/.test(digits)) return `55${digits}`;
  return undefined;
}

@Injectable()
export class RappidexArrivalNoticeService {
  constructor(
    @InjectModel(WhatsappConnection.name) private readonly connections: Model<WhatsappConnection>,
    @InjectModel(WhatsappConversation.name) private readonly conversations: Model<WhatsappConversation>,
    @InjectModel(WhatsappMessage.name) private readonly messages: Model<WhatsappMessage>,
  ) {}

  async enqueue(order: Order & { _id: unknown }, now = Date.now()): Promise<void> {
    const own=order.courierStage==='ARRIVED' && order.rappidexSyncStatus==='OWN';
    const at = own ? now : order.rappidexArrivalAt?.getTime();
    if (order.fulfillment !== 'DELIVERY' || order.status !== 'OUT_FOR_DELIVERY' ||
        (!own && !['CHEGOU_DESTINO', 'AGUARDANDO_CODIGO'].includes(order.rappidexStatus || '')) ||
        at === undefined || !Number.isFinite(at) || at > now + 300_000 || now - at >= ARRIVAL_NOTICE_MAX_AGE_MS) return;
    const phone = arrivalRecipient(order.phone);
    if (!phone) return;
    const connection = await this.connections.findOne({ restaurantId: order.restaurantId, enabled: true, verifiedAt: { $exists: true }, phoneNumberId: { $exists: true } }).lean();
    if (!connection?.phoneNumberId || !connection.verifiedAt) return;
    // AI orders are bound to the exact conversation that created them. Web orders
    // may notify only an existing conversation on the same store/number, not an arbitrary new recipient.
    const aiConversation = /^wa-ai:([a-f0-9]{24}):/i.exec(order.idempotencyKey || '')?.[1];
    if (order.checkoutSource === 'AI' && !aiConversation) return;
    if (order.checkoutSource !== 'AI' && order.checkoutSource !== 'WEB') return;
    const conversation = await this.conversations.findOne({
      restaurantId: order.restaurantId, phoneNumberId: connection.phoneNumberId,
      customerPhone: phone, optedOut: { $ne: true },
      ...(order.checkoutSource === 'AI' ? { _id: aiConversation } : {}),
    }).lean();
    if (!conversation || !withinWindow(conversation.lastIncomingAt, now)) return;
    const key = `${own?'own':'rappidex'}-arrival:${String(order._id)}`;
    const number = order.orderNumber ? ` #${order.orderNumber.replace(/^#/, '')}` : '';
    const text = `🛵 Seu entregador chegou!\n\nO motoboy responsável pelo pedido${number} já está no endereço informado. Por favor, prepare-se para receber seu pedido. 😊`;
    try {
      await this.messages.updateOne({ key }, { $setOnInsert: {
        key, restaurantId: order.restaurantId, conversationId: conversation._id,
        direction: 'OUT', source: 'RULE', status: 'pending', text,
      } }, { upsert: true });
    } catch (error) {
      // Concurrent upserts may race on the unique key. An existing row is success.
      if ((error as { code?: number })?.code !== 11000) throw error;
      if (!await this.messages.exists({ key, restaurantId: order.restaurantId, conversationId: conversation._id })) throw error;
    }
  }
}
