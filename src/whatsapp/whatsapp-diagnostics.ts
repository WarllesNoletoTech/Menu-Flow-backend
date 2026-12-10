import { Controller, Get, Header, Injectable, UseGuards } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Throttle } from '@nestjs/throttler';
import { Model } from 'mongoose';
import { JwtGuard } from '../auth/jwt.guard';
import { Roles, RolesGuard } from '../common/roles.guard';
import { Role } from '../common/roles';
import { WhatsappConnection, WhatsappMessage } from './whatsapp.schemas';
import { whatsappMetrics, whatsappRuntimeSnapshot } from './whatsapp-observability';
import { providerConcurrencySnapshot } from './whatsapp-provider-control';

@Injectable()
export class WhatsappDiagnosticsService {
  private cached?: { expires: number; value: Record<string, unknown> };
  private inFlight?: Promise<Record<string, unknown>>;
  constructor(@InjectModel(WhatsappMessage.name) private readonly messages: Model<WhatsappMessage>, @InjectModel(WhatsappConnection.name) private readonly connections: Model<WhatsappConnection>) {}
  private queueSnapshot() {
    if (this.cached && this.cached.expires > Date.now()) return Promise.resolve(this.cached.value);
    if (this.inFlight) return this.inFlight;
    const job = (async (): Promise<Record<string, unknown>> => {
      const at = new Date();
      try {
        const [rows, active, pendingTenants] = await Promise.all([
          this.messages.aggregate([ { $match: { status: { $in: ['pending', 'sending', 'failed', 'unknown'] } } }, { $group: { _id: { direction: '$direction', status: '$status' }, count: { $sum: 1 }, oldestAt: { $min: '$createdAt' } } } ]).option({ maxTimeMS: 1500 }),
          this.connections.countDocuments({ leaseUntil: { $gt: at }, leaseOwner: { $exists: true } }).maxTimeMS(1500),
          this.messages.aggregate([ { $match: { status: 'pending' } }, { $group: { _id: '$restaurantId' } }, { $count: 'count' } ]).option({ maxTimeMS: 1500 }),
        ]);
        const value = { available: true, observedAt: at.toISOString(), activeTenantLeases: active, tenantsWithPendingMessages: pendingTenants[0]?.count || 0,
          states: rows.map(row => ({ direction: row._id.direction, status: row._id.status, count: row.count, oldestAgeMs: row.oldestAt ? Math.max(0, at.getTime() - new Date(row.oldestAt).getTime()) : null })) };
        this.cached = { expires: Date.now() + 5000, value }; return value;
      } catch {
        const value = { available: false, observedAt: at.toISOString(), reason: 'queue_snapshot_unavailable' };
        this.cached = { expires: Date.now() + 5000, value }; return value;
      }
    })();
    this.inFlight = job;
    void job.finally(() => { if (this.inFlight === job) this.inFlight = undefined; });
    return job;
  }
  async snapshot() {
    return { ...whatsappMetrics.snapshot(), runtime: whatsappRuntimeSnapshot(), provider: providerConcurrencySnapshot(), queue: await this.queueSnapshot(),
      limitations: ['Process metrics reset on restart and are not aggregated across workers.', 'Queue states are a cached database snapshot; pending tenants are not connected or active customers.', 'Provider concurrency controls do not assert account RPM/TPM quotas.', 'Latency samples include only instrumented stages, not unobserved external delivery time.'] };
  }
}

@Controller('whatsapp/admin/ai-operations')
@UseGuards(JwtGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class WhatsappDiagnosticsController {
  constructor(private readonly service: WhatsappDiagnosticsService) {}
  @Get() @Header('Cache-Control', 'no-store, private') @Throttle({ default: { limit: 12, ttl: 60000 } })
  snapshot() { return this.service.snapshot(); }
}
