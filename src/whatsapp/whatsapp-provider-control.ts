import { createHash } from 'node:crypto';
import { whatsappMetrics } from './whatsapp-observability';

export type ProviderPauseStore = {
  blockedUntil: (bucket:string) => Promise<number>;
  extend: (bucket:string,until:number) => Promise<void>;
};
export const providerBucket=(key:string,model:string)=>createHash('sha256').update(key).update('\0').update(model).digest('hex');
export type ProviderContext = { pauses?:ProviderPauseStore; tenantKey?: string; signal?: AbortSignal; beforeStart?: () => Promise<void> };
export class ProviderControlError extends Error {
  constructor(public readonly code: 'provider_overloaded' | 'provider_cooldown', public readonly retryAfterMs = 0) { super(code); this.name = 'ProviderControlError'; }
}
type Waiting = { tenant: string; resolve: (release: () => void) => void; reject: (reason: unknown) => void; signal: AbortSignal; abort: () => void };
const bounded = (value: unknown, fallback: number, max: number) => { const n = Number(value); return Number.isInteger(n) && n > 0 && n <= max ? n : fallback; };

/** FIFO within a tenant, rotation between tenants; the queue cannot grow without bound. */
export class ProviderLimiter {
  private active = 0;
  private readonly byTenant = new Map<string, number>();
  private waiting: Waiting[] = [];
  private readonly tenantRotation: string[] = [];
  constructor(private readonly maximum: number, private readonly perTenant: number, private readonly maxPending: number) {
    if (![maximum, perTenant, maxPending].every(value => Number.isInteger(value) && value > 0)) throw new Error('invalid_provider_limits');
  }
  snapshot() { return { active: this.active, pending: this.waiting.length, activeTenants: this.byTenant.size, maximum: this.maximum, perTenant: this.perTenant, maxPending: this.maxPending }; }
  acquire(tenant: string, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    const canStart = this.active < this.maximum && (this.byTenant.get(tenant) || 0) < this.perTenant;
    // A tenant waiting on its own cap must not prevent another tenant from using
    // a free global slot, even if the waiting queue is currently full.
    if (this.waiting.length >= this.maxPending && !canStart) { whatsappMetrics.increment('provider_overload'); return Promise.reject(new ProviderControlError('provider_overloaded')); }
    return new Promise((resolve, reject) => {
      const row: Waiting = { tenant, resolve, reject, signal, abort: () => {
        const index = this.waiting.indexOf(row);
        if (index < 0) return;
        this.waiting.splice(index, 1);
        if (!this.waiting.some(waiter => waiter.tenant === tenant)) {
          const turn = this.tenantRotation.indexOf(tenant);
          if (turn >= 0) this.tenantRotation.splice(turn, 1);
        }
        signal.removeEventListener('abort', row.abort); reject(signal.reason); this.drain();
      } };
      this.waiting.push(row);
      if (!this.tenantRotation.includes(tenant)) this.tenantRotation.push(tenant);
      signal.addEventListener('abort', row.abort, { once: true }); this.drain();
    });
  }
  private drain() {
    while (this.active < this.maximum) {
      let index = -1;
      // Visit each waiting tenant at most once. Merely avoiding the last tenant
      // lets two busy tenants alternate forever ahead of a third eligible one.
      const turns = this.tenantRotation.length;
      for (let turn = 0; turn < turns; turn++) {
        const tenant = this.tenantRotation.shift()!;
        const first = this.waiting.findIndex(row => row.tenant === tenant);
        if (first < 0) continue;
        if ((this.byTenant.get(tenant) || 0) >= this.perTenant) {
          this.tenantRotation.push(tenant);
          continue;
        }
        index = first;
        break;
      }
      if (index < 0) return;
      const [row] = this.waiting.splice(index, 1);
      if (this.waiting.some(waiter => waiter.tenant === row.tenant)) this.tenantRotation.push(row.tenant);
      row.signal.removeEventListener('abort', row.abort);
      if (row.signal.aborted) { row.reject(row.signal.reason); continue; }
      this.active++; this.byTenant.set(row.tenant, (this.byTenant.get(row.tenant) || 0) + 1);
      let released = false;
      row.resolve(() => {
        if (released) return;
        released = true; this.active--;
        const remaining = (this.byTenant.get(row.tenant) || 1) - 1;
        if (remaining) this.byTenant.set(row.tenant, remaining); else this.byTenant.delete(row.tenant);
        this.drain();
      });
    }
  }
}

/** Server delays are minimums; never truncate a valid Retry-After and retry earlier. */
export function retryAfterMilliseconds(value: string | null, now = Date.now()): number | undefined {
  if (!value?.trim()) return;
  const raw = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(raw)) { const n = Number(raw) * 1000; return Number.isFinite(n) && n >= 0 ? n : undefined; }
  // Reject strings Date.parse accepts as arbitrary years or malformed numbers.
  if (!/^[A-Za-z]{3},\s/.test(raw)) return;
  const at = Date.parse(raw); return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

const limiter = new ProviderLimiter(bounded(process.env.WHATSAPP_AI_PROVIDER_CONCURRENCY, 12, 48), bounded(process.env.WHATSAPP_AI_PROVIDER_PER_TENANT, 4, 16), bounded(process.env.WHATSAPP_AI_PROVIDER_MAX_PENDING, 96, 512));
export const providerConcurrencySnapshot = () => limiter.snapshot();
type Cooldown = { until: number; failures: number };
// Native fetch shares the account/model bucket. Independent injected transports have
// independent lifecycle and do not keep expired clients or their state in memory.
const transportCooldowns = new WeakMap<typeof fetch, Map<string, Cooldown>>();
function cooldownMap(fetcher: typeof fetch) {
  let map = transportCooldowns.get(fetcher); if (!map) { map = new Map(); transportCooldowns.set(fetcher, map); } return map;
}

/** A preflight reads persisted ownership. Stop waiting when the request expires;
 * the underlying database read may finish later, but can never start an HTTP call. */
function boundedPreflight(check: () => Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', aborted);
    const aborted = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener('abort', aborted, { once: true });
    Promise.resolve().then(() => { signal.throwIfAborted(); return check(); }).then(
      () => { cleanup(); resolve(); },
      error => { cleanup(); reject(error); },
    );
  });
}

/** Exactly one HTTP attempt per usage reservation. Retries remain explicit and accounted for. */
export async function controlledResponsesRequest(model: string, key: string, body: unknown, fetcher: typeof fetch, timeoutMs: number, context: ProviderContext = {}) {
  const deadline = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
  const signal = context.signal ? AbortSignal.any([deadline, context.signal]) : deadline;
  const bucket = providerBucket(key,model);
  const map = cooldownMap(fetcher);
  const assertAvailable = () => {
    signal.throwIfAborted();
    const state = map.get(bucket);
    if (state && state.until > Date.now()) { whatsappMetrics.increment('provider_cooldown'); throw new ProviderControlError('provider_cooldown', state.until - Date.now()); }
  };
  let release: (() => void) | undefined;
  let started: number | undefined;
  try {
    assertAvailable();
    const queuedAt = performance.now();
    try { release = await limiter.acquire(context.tenantKey || '__administration__', signal); }
    finally { whatsappMetrics.observe('model_queue', performance.now() - queuedAt); }
    assertAvailable();
    if(context.pauses)await boundedPreflight(async()=>{
      const remaining=await context.pauses!.blockedUntil(bucket)-Date.now();
      if(remaining>0){whatsappMetrics.increment('provider_cooldown');throw new ProviderControlError('provider_cooldown',remaining);}
    },signal);
    if (context.beforeStart) await boundedPreflight(context.beforeStart, signal); assertAvailable(); started = performance.now(); whatsappMetrics.increment('provider_request');
    const response = await fetcher('https://api.openai.com/v1/responses', { method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal, body: JSON.stringify(body) });
    // Headers already establish the retry window. A slow or interrupted error
    // body must not erase Retry-After and permit the next request immediately.
    if (response.status === 429 || response.status >= 500) {
      whatsappMetrics.increment(response.status === 429 ? 'provider_429' : 'provider_5xx');
      const failures = Math.min(8, (map.get(bucket)?.failures || 0) + 1);
      const hint = retryAfterMilliseconds(response.headers.get('retry-after'));
      const delay = hint ?? Math.min(60000, 1000 * 2 ** (failures - 1)) + Math.floor(Math.random() * 250);
      for (const [id, state] of map) if (state.until < Date.now() - 300000) map.delete(id);
      const until=Math.min(8.64e15,Date.now()+delay);
      if (map.size < 256 || map.has(bucket)) map.set(bucket, { until: Math.max(map.get(bucket)?.until || 0, until), failures });
      if(context.pauses)await boundedPreflight(()=>context.pauses!.extend(bucket,until),signal);
    }
    const data: any = await response.json().catch(error => { if (signal.aborted) throw signal.reason; return null; });
    if (response.ok) {
      // A concurrent successful request must not erase a still-active rate-limit window.
      const state = map.get(bucket); if (state && state.until <= Date.now()) map.delete(bucket);
    }
    return { response, data };
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') whatsappMetrics.increment('provider_timeout');
    throw error;
  } finally { if (started !== undefined) whatsappMetrics.observe('model', performance.now() - started); release?.(); }
}
