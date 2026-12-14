// Deliberately expose only bounded operational fields, never the OAuth response,
// upstream error payloads, customer data or arbitrary API objects.
export type OperationState = 'OK' | 'WARNING' | 'CLOSED' | 'ERROR' | 'UNAVAILABLE';
export type MerchantOperation = {
  operation: string; salesChannel: string; available: boolean; state: OperationState;
  validations: Array<{ code: string; state: OperationState }>;
};
export type MerchantStatus = {
  oauth: 'not_checked' | 'obtained' | 'failed';
  access: 'not_checked' | 'verified' | 'denied' | 'failed';
  operations: MerchantOperation[];
  httpStatus?: number;
  error?: 'not_configured' | 'oauth_failed' | 'unauthorized' | 'forbidden' | 'status_failed' | 'invalid_status';
};

const states = new Set<string>(['OK', 'WARNING', 'CLOSED', 'ERROR', 'UNAVAILABLE']);
const state = (value: unknown): value is OperationState => typeof value === 'string' && states.has(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

// iFood returns one status per operation/sales channel. An empty, malformed
// or ambiguous response must not become an invented open/closed store state.
export function decodeMerchantStatus(payload: unknown): MerchantOperation[] | null {
  if (!Array.isArray(payload) || !payload.length || payload.length > 50) return null;
  const result: MerchantOperation[] = [];
  for (const raw of payload) {
    const item = record(raw);
    if (!item || !identifier(item.operation) || !identifier(item.salesChannel) ||
        typeof item.available !== 'boolean' || !state(item.state)) return null;
    const validations: MerchantOperation['validations'] = [];
    if (Array.isArray(item.validations)) {
      for (const rawValidation of item.validations.slice(0, 50)) {
        const validation = record(rawValidation);
        if (validation && identifier(validation.code) && state(validation.state)) {
          validations.push({ code: validation.code, state: validation.state });
        }
      }
    }
    result.push({ operation: item.operation, salesChannel: item.salesChannel, available: item.available,
      state: item.state, validations });
  }
  return result;
}
