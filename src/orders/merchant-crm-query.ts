// Read-only CRM: the authenticated tenant is always the first match.
export const CRM_INACTIVE_DAYS = 30;
export const CRM_PAGE_SIZE = 20;
export const CRM_PHONE_PATTERN = /^[1-9][0-9][2-9][0-9]{7,8}$/;
export const CRM_SEGMENTS = ['all', 'new', 'returning', 'inactive'] as const;
export type CrmSegment = typeof CRM_SEGMENTS[number];
export const CRM_SORTS = ['recent', 'spent', 'orders'] as const;
export type CrmSort = typeof CRM_SORTS[number];
export function escapeCrmSearch(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
export function crmCutoff(now: Date) { return new Date(now.getTime() - CRM_INACTIVE_DAYS * 86400000); }
export function crmBase(restaurantId: unknown, now: Date, includeItems = false) {
  return [
    { $match: { restaurantId, status: 'COMPLETED' } },
    { $project: { orderNumber: 1, customerName: 1, phone: 1, ...(includeItems ? { fulfillment: 1, items: 1 } : {}),
      purchasedAt: { $ifNull: ['$completedAt', '$createdAt'] },
      amountCents: { $ifNull: ['$totalCents', { $round: [{ $multiply: [{ $convert: { input: '$total', to: 'double', onError: 0, onNull: 0 } }, 100] }, 0] }] } } },
    { $match: { purchasedAt: { $type: 'date', $lte: now }, phone: { $regex: /^[+0-9().\s-]+$/ }, $expr: { $eq: [{ $type: '$phone' }, 'string'] } } },
    { $set: { digits: { $reduce: { input: { $regexFindAll: { input: '$phone', regex: /[0-9]/ } }, initialValue: '', in: { $concat: ['$$value', '$$this.match'] } } } } },
    { $set: { phoneKey: { $cond: [{ $and: [{ $in: [{ $strLenCP: '$digits' }, [12, 13]] }, { $eq: [{ $substrCP: ['$digits', 0, 2] }, '55'] }] }, { $substrCP: ['$digits', 2, 11] }, '$digits'] } } },
    { $match: { phoneKey: CRM_PHONE_PATTERN } },
  ];
}
function profiles(cutoff: Date) {
  return [
    { $sort: { purchasedAt: -1, _id: -1 } },
    { $group: { _id: '$phoneKey', name: { $first: '$customerName' }, orders: { $sum: 1 }, totalCents: { $sum: '$amountCents' }, lastPurchase: { $max: '$purchasedAt' }, firstPurchase: { $min: '$purchasedAt' } } },
    { $set: { phone: '$_id', averageCents: { $round: [{ $divide: ['$totalCents', '$orders'] }, 0] }, segment: { $cond: [{ $lt: ['$lastPurchase', cutoff] }, 'inactive', { $cond: [{ $gte: ['$orders', 2] }, 'returning', 'new'] }] } } },
    { $project: { _id: 0, name: 1, phone: 1, orders: 1, totalCents: 1, lastPurchase: 1, firstPurchase: 1, averageCents: 1, segment: 1 } },
  ];
}
export function crmListPipeline(restaurantId: unknown, now: Date, options: { page: number; search?: string; segment?: CrmSegment; sort?: CrmSort }) {
  const search = options.search?.trim() || '';
  const digits = search.replace(/\D/g, '');
  const conditions: object[] = [];
  if (options.segment && options.segment !== 'all') conditions.push({ segment: options.segment });
  if (search) {
    const alternatives: object[] = [{ name: { $regex: escapeCrmSearch(search), $options: 'i' } }];
    if (digits.length >= 3) alternatives.push({ phone: { $regex: digits.length >= 12 && digits.startsWith('55') ? digits.slice(2) : digits } });
    conditions.push({ $or: alternatives });
  }
  const filter = conditions.length ? [{ $match: { $and: conditions } }] : [];
  const sort = options.sort === 'spent' ? { totalCents: -1, phone: 1 } : options.sort === 'orders' ? { orders: -1, phone: 1 } : { lastPurchase: -1, phone: 1 };
  return [...crmBase(restaurantId, now), ...profiles(crmCutoff(now)), { $facet: {
    summary: [{ $group: { _id: null, customers: { $sum: 1 }, returning: { $sum: { $cond: [{ $eq: ['$segment', 'returning'] }, 1, 0] } }, inactive: { $sum: { $cond: [{ $eq: ['$segment', 'inactive'] }, 1, 0] } }, new: { $sum: { $cond: [{ $eq: ['$segment', 'new'] }, 1, 0] } }, orders: { $sum: '$orders' }, totalCents: { $sum: '$totalCents' } } }, { $project: { _id: 0, customers: 1, returning: 1, inactive: 1, new: 1, orders: 1, totalCents: 1, averageCents: { $round: [{ $divide: ['$totalCents', '$orders'] }, 0] } } }],
    count: [...filter, { $count: 'value' }],
    rows: [...filter, { $sort: sort }, { $skip: (options.page - 1) * CRM_PAGE_SIZE }, { $limit: CRM_PAGE_SIZE }],
  } }];
}
export function crmDetailPipeline(restaurantId: unknown, now: Date, phone: string, page: number) {
  return [...crmBase(restaurantId, now, true), { $match: { phoneKey: phone } }, { $facet: {
    profile: profiles(crmCutoff(now)),
    history: [{ $sort: { purchasedAt: -1, _id: -1 } }, { $skip: (page - 1) * CRM_PAGE_SIZE }, { $limit: CRM_PAGE_SIZE }, { $project: { _id: 0, orderId: { $toString: '$_id' }, orderNumber: 1, purchasedAt: 1, amountCents: 1, fulfillment: 1, items: { $map: { input: { $slice: [{ $ifNull: ['$items', []] }, 30] }, as: 'item', in: { name: '$$item.productName', quantity: '$$item.quantity' } } }, itemCount: { $size: { $ifNull: ['$items', []] } } } }],
    favorites: [{ $unwind: '$items' }, { $match: { 'items.productName': { $type: 'string', $ne: '' }, 'items.quantity': { $gt: 0 } } }, { $group: { _id: '$items.productName', quantity: { $sum: '$items.quantity' } } }, { $sort: { quantity: -1, _id: 1 } }, { $limit: 5 }, { $project: { _id: 0, name: '$_id', quantity: 1 } }],
  } }];
}
