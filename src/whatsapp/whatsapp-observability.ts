import { performance } from 'node:perf_hooks';

export const timingStages = ['webhook', 'burst_wait', 'queue_wait', 'context', 'catalog', 'model_queue', 'model', 'tools', 'validation', 'send', 'turn', 'end_to_end'] as const;
export type TimingStage = typeof timingStages[number];
export const metricCounters = ['incoming', 'duplicate_incoming', 'processed', 'sent', 'failed', 'retry', 'dead_letter', 'stale_turn', 'handoff', 'fallback', 'provider_request', 'provider_429', 'provider_5xx', 'provider_timeout', 'provider_overload', 'provider_cooldown'] as const;
export type MetricCounter = typeof metricCounters[number];
type Samples = { values: number[]; cursor: number; total: number };

/** Bounded, process-local diagnostics. No message text, phone, credential or tenant label. */
export class WhatsappMetrics {
  private readonly startedAt = Date.now();
  private readonly timings = new Map<TimingStage, Samples>();
  private readonly counters = new Map<MetricCounter, number>();
  constructor(private readonly sampleLimit = 1024) {
    if (!Number.isInteger(sampleLimit) || sampleLimit < 1 || sampleLimit > 10000) throw new Error('invalid_sample_limit');
  }
  observe(stage: TimingStage, milliseconds: number) {
    if (!timingStages.includes(stage) || !Number.isFinite(milliseconds) || milliseconds < 0) return;
    const sample = this.timings.get(stage) || { values: [], cursor: 0, total: 0 };
    if (sample.values.length < this.sampleLimit) sample.values.push(milliseconds);
    else { sample.values[sample.cursor] = milliseconds; sample.cursor = (sample.cursor + 1) % this.sampleLimit; }
    sample.total++;
    this.timings.set(stage, sample);
  }
  increment(counter: MetricCounter, count = 1) {
    if (metricCounters.includes(counter) && Number.isSafeInteger(count) && count > 0) this.counters.set(counter, (this.counters.get(counter) || 0) + count);
  }
  snapshot() {
    const round = (n: number) => Math.round(n * 100) / 100;
    const elapsedSeconds = Math.max(1, (Date.now() - this.startedAt) / 1000);
    return {
      scope: 'process_since_start', startedAt: new Date(this.startedAt).toISOString(), sampleLimit: this.sampleLimit,
      counters: Object.fromEntries(metricCounters.map(key => [key, this.counters.get(key) || 0])),
      ratesSinceStart: { incomingPerSecond: round((this.counters.get('incoming') || 0) / elapsedSeconds), processedPerSecond: round((this.counters.get('processed') || 0) / elapsedSeconds) },
      timingsMs: Object.fromEntries([...this.timings].map(([stage, sample]) => {
        const values = [...sample.values].sort((a, b) => a - b);
        const percentile = (p: number) => values[Math.max(0, Math.ceil(values.length * p) - 1)];
        return [stage, { measured: sample.total, retained: values.length, mean: round(values.reduce((a, b) => a + b, 0) / values.length), median: round(percentile(.5)), p95: round(percentile(.95)), p99: round(percentile(.99)), max: round(values[values.length - 1]) }];
      })),
    };
  }
}

export const whatsappMetrics = new WhatsappMetrics();
export function whatsappRuntimeSnapshot() {
  const memory = process.memoryUsage();
  const loop = performance.eventLoopUtilization();
  return { pid: process.pid, uptimeSeconds: Math.round(process.uptime()), node: process.version,
    memoryBytes: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal, external: memory.external },
    cpuMicrosecondsSinceStart: process.cpuUsage(), eventLoopUtilizationSinceStart: loop.utilization };
}
