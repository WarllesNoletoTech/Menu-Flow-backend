/** Old automatically assigned IDs must not freeze the standard price. */
export type RevenuePlanLike = {
  active?: boolean;
  tiers?: Array<{ minRevenueCents?: number; maxRevenueCents?: number | null; amountCents?: number }>;
};

export function isRevenuePlan(plan?: RevenuePlanLike | null): boolean {
  if (!plan?.tiers?.length) return false;
  const tiers = plan.tiers;
  if (!tiers.every(tier => Number.isSafeInteger(tier.minRevenueCents) && Number(tier.minRevenueCents) >= 0 &&
    Number.isSafeInteger(tier.amountCents) && Number(tier.amountCents) >= 0 &&
    (tier.maxRevenueCents === null || (Number.isSafeInteger(tier.maxRevenueCents) && Number(tier.maxRevenueCents) >= Number(tier.minRevenueCents))))) return false;
  const sorted = [...tiers].sort((a,b) => Number(a.minRevenueCents) - Number(b.minRevenueCents));
  return sorted[0].minRevenueCents === 0 && sorted.at(-1)?.maxRevenueCents === null && sorted.every((tier,index) => index === 0 || (sorted[index-1].maxRevenueCents !== null && tier.minRevenueCents === Number(sorted[index-1].maxRevenueCents)+1));
}

export function effectiveRevenuePlan<T extends RevenuePlanLike>(
  restaurant: { billingPlanMode?: string; billingPlanId?: T | null },
  currentDefault: T,
): T {
  const assigned = restaurant.billingPlanId;
  return restaurant.billingPlanMode === 'CUSTOM' && assigned && assigned.active !== false && isRevenuePlan(assigned)
    ? assigned : currentDefault;
}
