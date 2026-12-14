import { IsIn, IsOptional, IsString, Matches } from 'class-validator';
import { IFOOD_UUID } from '../common/schemas';
import { trialMerchant } from './ifood-logistics-trial-policy';
import { hasRappidexResponsibility } from './ifood-logistics-policy';

const commands = ['confirm', 'startPreparation', 'readyToPickup', 'dispatch', 'requestCancellation'] as const;
type Command = typeof commands[number];
export class IfoodActionDto {
  @IsString() @Matches(IFOOD_UUID) eventId!: string;
  @IsIn(commands) action!: Command;
  @IsOptional() @IsString() @Matches(/^\d{1,10}$/) cancellationCode?: string;
}

export const statuses: Record<string, string> = {
  PLACED: 'Recebido', CONFIRMED: 'Confirmado', PREPARATION_STARTED: 'Em preparo',
  READY_TO_PICKUP: 'Pronto para retirada', DISPATCHED: 'Saiu para entrega',
  CONCLUDED: 'Concluído', CANCELLED: 'Cancelado',
};

type State = { courierStage?:string; status: string; orderType?: string; deliveredBy?: string; acceptedInMenuFlow?: boolean; rappidexStatus?: string;
  rappidexDeliveryId?: string; rappidexSyncAfter?: Date; merchantId?: string; test?: boolean };
// The caller must first authorize the order against the active merchant binding.
export function allowedActions(order: State): Command[] {
  const logistics = hasRappidexResponsibility(order);
  if (logistics && order.rappidexStatus && ['COLETADO', 'CHEGOU_DESTINO', 'AGUARDANDO_CODIGO', 'FINALIZADO', 'CANCELADO'].includes(order.rappidexStatus)) return [];
  if (order.status === statuses.PLACED) return ['confirm', 'requestCancellation'];
  if (order.status === statuses.CONFIRMED) return ['startPreparation', 'requestCancellation'];
  if (order.status === statuses.PREPARATION_STARTED) {
    if (order.orderType === 'TAKEOUT' || (order.orderType === 'DELIVERY' && (order.deliveredBy === 'IFOOD' || order.deliveredBy === 'MERCHANT'))) {
      return ['readyToPickup', 'requestCancellation'];
    }
    return ['requestCancellation'];
  }
  // Marking food ready never implies that a courier has picked it up.
  if (order.status === statuses.READY_TO_PICKUP) {
    if (!trialMerchant(order.merchantId) && !logistics && !order.courierStage && order.orderType === 'DELIVERY' && order.deliveredBy === 'MERCHANT') return ['dispatch', 'requestCancellation'];
    return ['requestCancellation'];
  }
  return [];
}

export function cancellationReasons(data: unknown) {
  if (!Array.isArray(data)) throw new Error('Resposta inválida do iFood.');
  return data.flatMap(item => {
    const code = String(item?.cancelCodeId ?? item?.cancellationCode ?? '');
    const description = item?.description;
    return /^\d{1,10}$/.test(code) && typeof description === 'string' && description.trim()
      ? [{ code, description: description.trim() }] : [];
  });
}
