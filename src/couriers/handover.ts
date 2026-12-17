import { BadRequestException, ConflictException } from '@nestjs/common';
import type { Job } from './records';
import { payout, type CourierProfile } from './policy';
import { confirmations, type TrialEvent } from '../restaurants/ifood-logistics-trial-policy';
import {
  officialTerminal,
  operationByStep,
  stageAfter,
} from '../restaurants/ifood-logistics-operational-policy';

export function logisticsDriver(driver?: { name?: string; phone?: string; courier?: CourierProfile } | null) {
  const phone = [driver?.courier?.whatsapp, driver?.phone]
    .map((v) => String(v ?? '').replace(/\D/g, ''))
    .find((v) => /^\d{10,13}$/.test(v));
  if (!driver?.name?.trim() || !driver.courier || !phone)
    return { error: 'Confira nome e telefone do entregador.' };
  const vehicle = String(driver.courier.vehicle || '')
    .trim()
    .toLowerCase();
  if (vehicle && !['moto', 'motocicleta', 'motorcycle', 'motorbike', 'motoboy'].includes(vehicle))
    return { error: 'Configure o veículo do entregador como moto.' };
  return { payload: { workerName: driver.name, workerPhone: phone, workerVehicleType: 'MOTORCYCLE' } };
}

export function handoverBlock(job: Job) {
  if (!job.driver || job.closed || !['ASSIGNED', 'PICKED', 'OUT', 'ARRIVED'].includes(job.stage))
    return 'Troca indisponível nesta etapa da entrega.';
  const state = job.logistics;
  if (state?.pending) return 'Aguarde a confirmação do iFood antes de trocar o motoboy.';
  if (
    state &&
    (state.verified ||
      !Number.isInteger(state.step) ||
      state.step < 0 ||
      state.step > 5 ||
      stageAfter(state.step) !== job.stage)
  )
    return 'Confira a etapa da entrega no iFood.';
  if (!state && job.source === 'IFOOD' && job.stage === 'PICKED' && job.error)
    return 'Aguarde a confirmação do despacho no iFood.';
}

// Once ASSIGN_DRIVER was confirmed, ownership of the next Menu Flow action
// can change, but a second assignDriver cannot replace the provider's record.
export function checkHandover(job: Job, events: TrialEvent[], confirmed?: boolean) {
  const reason = handoverBlock(job);
  if (reason) throw new ConflictException(reason);
  if (!confirmed) throw new BadRequestException('Confirme a transferência da entrega ao novo motoboy.');
  const state = job.logistics;
  if (!state) return;
  const ahead = operationByStep
    .slice(state.step)
    .map((action) => confirmations[action])
    .filter(Boolean);
  if (officialTerminal(events) || events.some((e) => ahead.includes(e.code)))
    throw new ConflictException('O iFood atualizou esta entrega. Aguarde a sincronização.');
}

export function replacementRate(job: Job, profile: CourierProfile, manual?: number) {
  // A manual agreement belongs to the previous driver. Never copy it on transfer.
  return job.test ? 0 : payout(profile, job.fee, job.neighborhood, manual);
}

export function deliverySummary(j: Job, manage: boolean) {
  return {
    id: String(j._id),
    number: j.number,
    source: j.source,
    stage: j.stage,
    driverName: j.driverName,
    issue: j.issue,
    issueAt: j.issueAt,
    reportedBy: j.reportedBy,
    test: j.test === true,
    ...(manage && {
      version: j.version,
      driver: j.driver && String(j.driver),
      blocked: handoverBlock(j),
      ifoodDriver: j.ifoodDriverName ?? (j.logistics?.step ? j.driverName : undefined),
      reassignedLocally: !!j.ifoodDriverId && String(j.ifoodDriverId) !== String(j.driver),
      awaitingAssignment: j.logistics?.step === 0 && !j.logistics.pending,
    }),
  };
}
