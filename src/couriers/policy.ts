import { BadRequestException, ConflictException } from '@nestjs/common';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ArrayMaxSize,
  IsArray,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export const modes = ['OWN', 'MANUAL', 'RAPPIDEX'] as const;
export type Mode = (typeof modes)[number];
export const running = ['ASSIGNED', 'PICKED', 'OUT', 'ARRIVED', 'VERIFYING'] as const;
export type Stage = (typeof running)[number] | 'WAITING' | 'FREE' | 'DONE' | 'CANCELLED' | 'TRANSFERRED';
export const titles: Record<Stage, string> = {
  WAITING: 'Aguardando liberação',
  FREE: 'Entrega livre',
  ASSIGNED: 'Motoboy atribuído',
  PICKED: 'Retirado no estabelecimento',
  OUT: 'Saiu para entrega',
  ARRIVED: 'Chegou ao destino',
  VERIFYING: 'Aguardando confirmação do iFood',
  DONE: 'Entregue',
  CANCELLED: 'Cancelada',
  TRANSFERRED: 'Modalidade alterada',
};
export class DistrictRate {
  @IsString() @MaxLength(100) name!: string;
  @IsInt() @Min(0) @Max(10000000) cents!: number;
}
export class CourierProfile {
  @IsOptional() @IsString() @MaxLength(24) whatsapp?: string;
  @IsOptional() @IsString() @MaxLength(1024) @Matches(/^(https:\/\/[^\s]+)?$/i) photo?: string;
  @IsOptional() @IsString() @MaxLength(50) vehicle?: string;
  @IsOptional() @IsString() @MaxLength(12) plate?: string;
  @IsOptional() @IsString() @MaxLength(140) pix?: string;
  @IsInt() @Min(1) @Max(30) limit!: number;
  @IsIn(['FIXED', 'DISTRICT', 'PERCENT', 'DAILY', 'MIXED', 'MANUAL'])
  pay!: 'FIXED' | 'DISTRICT' | 'PERCENT' | 'DAILY' | 'MIXED' | 'MANUAL';
  @IsInt() @Min(0) @Max(10000000) fixed!: number;
  @IsInt() @Min(0) @Max(10000000) daily!: number;
  @IsInt() @Min(0) @Max(10000) bps!: number;
  @IsArray()
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => DistrictRate)
  districts!: DistrictRate[];
}
const district = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
export function validateProfile(profile?: CourierProfile) {
  if (
    !profile ||
    !Array.isArray(profile.districts) ||
    profile.districts.some((d) => !d?.name?.trim()) ||
    new Set(profile.districts.map((d) => district(d.name))).size !== profile.districts.length
  )
    throw new BadRequestException('Confira o cadastro e use bairros distintos.');
  return profile;
}
export function payout(p: CourierProfile, fee: number, neighborhood: string, manual?: number) {
  switch (p.pay) {
    case 'DAILY':
      return 0;
    case 'PERCENT':
      return Math.round((fee * p.bps) / 10000);
    case 'MANUAL':
      return manual;
    case 'DISTRICT':
      return p.districts.find((d) => district(d.name) === district(neighborhood))?.cents;
    default:
      return p.fixed;
  }
}
export function requirePrice(value?: number): asserts value is number {
  if (value == null || !Number.isSafeInteger(value) || value < 0)
    throw new ConflictException('Defina o repasse manual ou cadastre a tarifa do bairro antes de atribuir.');
}

// A prior request without a definitive response can represent a live remote delivery.
export function remoteLocal(o: {
  rappidexDeliveryId?: string;
  rappidexStatus?: string;
  rappidexSyncStatus?: string;
  rappidexLastAttemptAt?: Date;
  rappidexCancelRequested?: boolean;
  rappidexReleaseRequested?: boolean;
  rappidexSyncAttempts?: number;
  rappidexDetachedId?: string;
}) {
  if (
    o.rappidexDeliveryId ||
    o.rappidexStatus ||
    o.rappidexCancelRequested ||
    (o.rappidexReleaseRequested && o.rappidexSyncStatus !== 'PENDING')
  )
    return true;
  if (o.rappidexDetachedId && o.rappidexSyncStatus === 'DETACHED') return false;
  if (['NOT_LINKED', 'INTEGRATION_DISABLED'].includes(o.rappidexSyncStatus || '')) return false;
  if (['OWN', 'MANUAL', 'OWN_PENDING'].includes(o.rappidexSyncStatus || '')) return false;
  return !!(
    o.rappidexLastAttemptAt ||
    o.rappidexSyncAttempts ||
    (o.rappidexSyncStatus && !['OWN', 'MANUAL', 'WAITING_ACCEPTANCE', 'PENDING'].includes(o.rappidexSyncStatus))
  );
}
export function dayKey(now: Date, timezone = 'America/Sao_Paulo') {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}
