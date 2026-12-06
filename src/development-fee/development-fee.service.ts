import { BadRequestException, ConflictException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthService } from '../auth/auth.service';
import { Role } from '../common/roles';
import { DevelopmentFeeMode, RestaurantDevelopmentSettings } from '../restaurants/restaurant-development-settings.schema';
import { DevelopmentFeeRevision } from './development-fee.schema';

const INITIAL_AMOUNT_CENTS = 100;
const HISTORY_PAGE_SIZE = 25;
const MAX_UPDATE_ATTEMPTS = 10;

type OrderSource = 'WEB' | 'AI' | 'IFOOD' | 'WAITER' | 'TABLE' | 'POS';

@Injectable()
export class DevelopmentFeeService {
  constructor(
    @InjectModel(DevelopmentFeeRevision.name) private readonly revisions: Model<DevelopmentFeeRevision>,
    private readonly auth: AuthService,
    @InjectModel(RestaurantDevelopmentSettings.name) private readonly restaurantSettings: Model<RestaurantDevelopmentSettings>,
  ) {}

  async getAmountCents(): Promise<number> {
    const latest = await this.latestRevision();
    return latest?.amountCents ?? INITIAL_AMOUNT_CENTS;
  }

  async getOrderFeeCents(restaurantId: Types.ObjectId, source: OrderSource): Promise<number> {
    if (source !== 'WEB' && source !== 'AI') return 0;

    const settings = await this.restaurantSettings.findById(restaurantId)
      .select('developmentFeeEnabled developmentFeeMode')
      .lean()
      .exec();
    if (!settings?.developmentFeeEnabled) return 0;
    if (settings.developmentFeeMode !== DevelopmentFeeMode.ALL_DIGITAL &&
        !(settings.developmentFeeMode === DevelopmentFeeMode.AI_ONLY && source === 'AI')) return 0;

    return this.getAmountCents();
  }

  async getSettings(before?: number) {
    const page = this.revisions.find(before === undefined ? {} : { _id: { $lt: before } })
      .sort({ _id: -1 })
      .limit(HISTORY_PAGE_SIZE + 1)
      .lean()
      .exec();
    const [revisions, currentAmountCents] = await Promise.all([
      page,
      before === undefined ? undefined : this.getAmountCents(),
    ]);
    const history = revisions.slice(0, HISTORY_PAGE_SIZE).map(revision => ({
      revision: revision._id,
      previousAmountCents: revision.previousAmountCents,
      amountCents: revision.amountCents,
      changedAt: revision.changedAt,
      administratorId: revision.administratorId.toString(),
      administratorName: revision.administratorName,
    }));
    return {
      amountCents: currentAmountCents ?? history[0]?.amountCents ?? INITIAL_AMOUNT_CENTS,
      history,
      nextBefore: revisions.length > HISTORY_PAGE_SIZE ? history[history.length - 1].revision : null,
    };
  }

  async updateAmount(amountCents: number, actorId: string) {
    if (!Number.isSafeInteger(amountCents) || amountCents < 0) {
      throw new BadRequestException('Informe um valor não negativo em centavos inteiros.');
    }
    const administrator = await this.auth.profile(actorId);
    if (administrator.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Somente o administrador geral pode alterar a taxa de desenvolvimento.');
    }

    for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
      const latest = await this.latestRevision();
      const previousAmountCents = latest?.amountCents ?? INITIAL_AMOUNT_CENTS;
      if (amountCents === previousAmountCents) return this.getSettings();

      try {
        // The primary key lets only one update append the next revision, including its audit data.
        await this.revisions.create({
          _id: (latest?._id ?? 0) + 1,
          previousAmountCents,
          amountCents,
          changedAt: new Date(),
          administratorId: new Types.ObjectId(administrator.id),
          administratorName: administrator.name,
        });
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) continue;
        throw error;
      }
      return this.getSettings();
    }

    throw new ConflictException('A taxa foi alterada simultaneamente. Atualize a página e tente novamente.');
  }

  private latestRevision() {
    return this.revisions.findOne().sort({ _id: -1 }).select('amountCents').lean().exec();
  }
}
