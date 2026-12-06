// Only explicitly authorized test recipients may use the Brazilian ninth-digit workaround.
// Keep the WhatsApp ID received in the webhook as the conversation identity.
export function testRecipientAlternative(phoneNumberId: string, customerPhone: string, configured: string | undefined): string | undefined {
  if (!/^\d+$/.test(phoneNumberId) || !/^55[1-9]\d[6-9]\d{7}$/.test(customerPhone)) return;
  const alternative = `${customerPhone.slice(0, 4)}9${customerPhone.slice(4)}`;
  const allowed = (configured || '').split(',').map(entry => entry.trim());
  return allowed.includes(`${phoneNumberId}:${alternative}`) ? alternative : undefined;
}

export function isExplicitRecipientRejection(status: number, code: unknown): boolean {
  return status >= 400 && status < 500 && Number(code) === 131030;
}

// Retry at most once, and only after an explicit recipient rejection, never after
// a timeout or an ambiguous response (Meta may already have accepted the message).
export async function sendWithTestRecipientFallback<T>(
  phoneNumberId: string,
  customerPhone: string,
  configured: string | undefined,
  send: (recipient: string) => Promise<T>,
  isRecipientRejected: (error: unknown) => boolean,
  onRetry: () => void,
): Promise<T> {
  try { return await send(customerPhone); }
  catch (error) {
    if (!isRecipientRejected(error)) throw error;
    const alternative = testRecipientAlternative(phoneNumberId, customerPhone, configured);
    if (!alternative) throw error;
    onRetry();
    return send(alternative);
  }
}
