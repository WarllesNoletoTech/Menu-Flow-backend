/** Missing versions belong to pre-migration sessions (version zero). */
export function validSessionVersion(claim: unknown): boolean {
  return claim === undefined || (typeof claim === 'number' && Number.isSafeInteger(claim) && claim >= 0);
}
export function matchesSessionVersion(claim: unknown, stored: unknown): boolean {
  return validSessionVersion(claim) && validSessionVersion(stored) && (claim ?? 0) === (stored ?? 0);
}
export function sessionVersionFilter(claim: unknown): Record<string, unknown> {
  if (!validSessionVersion(claim)) throw new Error('Invalid session version');
  return (claim ?? 0) === 0 ? { $or: [{ authVersion: 0 }, { authVersion: { $exists: false } }] } : { authVersion: claim };
}
