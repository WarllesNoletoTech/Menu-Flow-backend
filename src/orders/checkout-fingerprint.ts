import { createHash } from 'node:crypto';
import type { CheckoutInput } from './orders.service';

// Canonicalize object keys (JSON property order is not part of the request).
// Array ordering and all customer-entered content remain significant.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, v]) => [key, canonical(v)]),
  );
  return value;
}

export function checkoutFingerprint(input: CheckoutInput, source: 'WEB' | 'AI' | 'POS'): string {
  const payload = {
    version: 1, source,
    customerName: input.customerName?.trim(), phone: input.phone?.trim(),
    fulfillment: input.fulfillment, paymentMethod: input.paymentMethod,
    deliveryZoneId: input.deliveryZoneId ?? null, address: input.address ?? null,
    couponCode: input.couponCode?.trim() || null,
    needsChange: input.needsChange ?? false, changeForCents: input.changeForCents ?? null,
    aiSuggestedProductId: source === 'AI' ? input.aiSuggestedProductId ?? null : null,
    confirmedPricing: input.confirmedPricing ?? null,
    items: input.items?.map(item => ({ productId: item.productId, quantity: item.quantity,
      // Absent selections use legacy addonNames; an explicit [] disables them.
      observation: item.observation ?? '', addons: item.addons ?? null, addonNames: item.addonNames ?? [] })),
  };
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
}
