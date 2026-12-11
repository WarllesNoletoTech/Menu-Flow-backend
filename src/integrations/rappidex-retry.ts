/** A due timestamp doubles as the lease for a single remote request. */
export function rappidexRetryDelayMs(attemptsAlreadyMade: number): number {
  const attempts = Math.max(0, Math.floor(attemptsAlreadyMade || 0));
  return (attempts >= 8 ? 360 : Math.min(30, 2 ** attempts)) * 60_000;
}
export function rappidexDue(field: string, now: Date) {
  return [{ [field]: null }, { [field]: { $lte: now } }];
}
