/** Revalidate a persistent connection without overlapping database reads. */
export function monitorSocketSession(
  expiresAt: number,
  validate: () => Promise<void>,
  disconnect: () => void,
  options: { intervalMs?: number; now?: () => number } = {},
) {
  const now = options.now ?? Date.now;
  const interval = options.intervalMs ?? 60_000;
  let stopped = false;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let validationTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    clearTimeout(expiryTimer);
    clearTimeout(validationTimer);
  };
  const fail = () => { if (!stopped) { stop(); disconnect(); } };
  const scheduleExpiry = () => {
    if (stopped) return;
    const remaining = expiresAt - now();
    if (remaining <= 0 || !Number.isFinite(remaining)) { fail(); return; }
    // Node timers have a maximum delay of 2^31 - 1 milliseconds.
    expiryTimer = setTimeout(scheduleExpiry, Math.min(remaining, 2_147_483_647));
    expiryTimer.unref?.();
  };
  const scheduleValidation = () => {
    if (stopped) return;
    validationTimer = setTimeout(async () => {
      if (stopped) return;
      if (now() >= expiresAt) { fail(); return; }
      try { await validate(); } catch { fail(); return; }
      scheduleValidation();
    }, interval);
    validationTimer.unref?.();
  };
  scheduleExpiry();
  scheduleValidation();
  return stop;
}
