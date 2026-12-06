// The test sender is opted in once, not each recipient. Meta still enforces its
// own recipient allowlist. Keep the webhook WhatsApp ID as the conversation key.
export function testSenderIds(configured: string | undefined, legacy: string | undefined): ReadonlySet<string> {
  // An explicit new setting takes precedence, including an empty value (disable).
  if (configured !== undefined) {
    return new Set(configured.split(',').map(entry => entry.trim()).filter(id => /^\d+$/.test(id)));
  }
  // Existing installations can upgrade without changing the Heroku configuration.
  return new Set((legacy || '').split(',').map(entry => entry.trim())
    .map(entry => /^(\d+):55[1-9]\d9[6-9]\d{7}$/.exec(entry)?.[1])
    .filter((id): id is string => id !== undefined));
}

export function testRecipientAlternative(phoneNumberId: string, customerPhone: string, testSenders: ReadonlySet<string>): string | undefined {
  if (!testSenders.has(phoneNumberId) || !/^55[1-9]\d[6-9]\d{7}$/.test(customerPhone)) return;
  return `${customerPhone.slice(0, 4)}9${customerPhone.slice(4)}`;
}

export function isExplicitRecipientRejection(status: number, code: unknown): boolean {
  return status >= 400 && status < 500 && Number(code) === 131030;
}

// Retry at most once, and only after an explicit recipient rejection, never after
// a timeout or an ambiguous response (Meta may already have accepted the message).
export async function sendWithTestRecipientFallback<T>(
  phoneNumberId: string,
  customerPhone: string,
  testSenders: ReadonlySet<string>,
  send: (recipient: string) => Promise<T>,
  isRecipientRejected: (error: unknown) => boolean,
  onRetry: () => void,
): Promise<T> {
  try { return await send(customerPhone); }
  catch (error) {
    if (!isRecipientRejected(error)) throw error;
    const alternative = testRecipientAlternative(phoneNumberId, customerPhone, testSenders);
    if (!alternative) throw error;
    onRetry();
    return send(alternative);
  }
}
