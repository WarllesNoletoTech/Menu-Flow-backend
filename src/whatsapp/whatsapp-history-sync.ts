/** Keep a small overlap so writes completed during response transmission are not missed. */
export function whatsappHistoryCursor(now = Date.now()): string {
  return new Date(now - 2000).toISOString();
}
/** Invalid, old and future cursors transparently fall back to a full snapshot. */
export function whatsappHistorySince(value: unknown, now = Date.now()): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return;
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp > now + 1000 || now - timestamp > 120_000) return;
  return new Date(timestamp);
}
