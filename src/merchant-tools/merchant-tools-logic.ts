import type { Types } from 'mongoose';

export function normalizeCoupon(code: string) { return code.trim().toUpperCase(); }
export function validCouponValue(type: string, value: number) {
  return Number.isSafeInteger(value) && value > 0 && (type === 'PERCENTAGE' ? value <= 100 : type === 'FIXED' && value <= 10000000);
}
export function recipeCostCents(lines: {quantity: number; packageQuantity: number; packageCostCents: number}[]) {
  if (lines.some(line => !Number.isSafeInteger(line.quantity) || line.quantity <= 0 || !Number.isSafeInteger(line.packageQuantity) || line.packageQuantity <= 0 || !Number.isSafeInteger(line.packageCostCents) || line.packageCostCents < 0)) throw new Error('Insumo inválido');
  const value = lines.reduce((sum, line) => sum + line.quantity / line.packageQuantity * line.packageCostCents, 0);
  if (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(Math.round(value))) throw new Error('Custo inválido');
  return Math.round(value);
}
export function stockMovementFilter(restaurantId: Types.ObjectId, id: Types.ObjectId, delta: number, operationId: string) {
  return { restaurantId, _id: id, 'movements.operationId': {$ne: operationId}, ...(delta < 0 ? {quantity: {$gte: -delta}} : {quantity: {$lte: 1000000000 - delta}}) };
}
export function localDay(now: Date) { return new Intl.DateTimeFormat('en-CA',{timeZone:'America/Belem',year:'numeric',month:'2-digit',day:'2-digit'}).format(now); }
export function validDay(day: string) { const d = new Date(`${day}T00:00:00.000Z`); return /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(+d) && d.toISOString().slice(0,10) === day; }
export function merchantAlerts(lowStock: number, overdue: number, inactive: number) { return [{key:'stock',count:lowStock,label:'Insumos abaixo do mínimo'},{key:'expenses',count:overdue,label:'Contas vencidas'},{key:'crm',count:inactive,label:'Clientes inativos'}]; }
