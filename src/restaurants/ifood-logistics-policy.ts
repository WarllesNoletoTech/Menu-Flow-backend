// The official API flag or an explicitly designated test merchant is the
// only basis for test isolation. Never infer a test from product names.
export const DETACHED = 'DESVINCULADO';
export function homologationMerchants() {
  return String(process.env.IFOOD_HOMOLOGATION_MERCHANT_IDS || '').split(',')
    .map(id => id.trim().toLowerCase()).filter(id => /^[0-9a-f-]{36}$/.test(id));
}
export function isHomologationOrder(order: { test?: boolean; merchantId?: string }) {
  return order.test === true || (!!order.merchantId && homologationMerchants().includes(order.merchantId.toLowerCase()));
}
// Only for stores independently verified as never using the Rappidex transport.
// Missing transport credentials alone never prove that delivery is unclaimed.
export function standaloneIntake(order: { merchantId: string; test?: boolean }) {
  if (isHomologationOrder(order) || process.env.RAPPIDEX_API_URL?.trim() ||
      process.env.RAPPIDEX_INTEGRATION_SECRET?.trim()) return false;
  return String(process.env.IFOOD_STANDALONE_MERCHANT_IDS || '').split(',')
    .some(id => id.trim().toLowerCase() === order.merchantId.toLowerCase() &&
      /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(order.merchantId));
}
export function hasRappidexTransport() {
  return !!process.env.RAPPIDEX_API_URL?.trim() && !!process.env.RAPPIDEX_INTEGRATION_SECRET?.trim();
}
export function hasRappidexResponsibility(order: { rappidexStatus?: string; rappidexDeliveryId?: string;
  rappidexSyncAfter?: Date; test?: boolean; merchantId?: string }) {
  if (order.rappidexStatus === DETACHED) return false;
  return !!order.rappidexDeliveryId || !!order.rappidexStatus ||
    (hasRappidexTransport() && (!!order.rappidexSyncAfter || isHomologationOrder(order)));
}
