import { employeeAccess, permissionOptions, grants } from '../auth/employee-access';
import { automaticRouting, readBindings } from '../integrations/rappidex-binding';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, QueryFilter, Types } from 'mongoose';
import * as bcrypt from 'bcrypt';
import { AuditLog, IFOOD_UUID, IfoodWidgetConfig, BusinessDay, DeliveryCoverageType, DeliveryZone, EstablishmentType, EstablishmentTypeDefinition, Payment, Restaurant, RestaurantDocument, RestaurantSettings, User, UserDocument } from '../common/schemas';
import { CourierProfile, validateProfile } from '../couriers/policy';
import { Role } from '../common/roles';
import { AuthService } from '../auth/auth.service';
import { LocationsService } from '../locations/locations.service';
import { validatedLocation, validatedLocationEdit } from '../locations/location-validation';
import { canAcceptOrdersNow, DEFAULT_TIMEZONE, openingStatus, validateBusinessHours } from './business-hours';
import { normalizeBrazilianWhatsApp } from '../orders/order-whatsapp';
import { normalizeReportWhatsapp } from '../users/report-whatsapp';
import { MENU_FLOW_ORDER_SERVICE_FEE_CENTS } from '../billing/billing-rules';
import { DevelopmentFeeService } from '../development-fee/development-fee.service';
import { pdvConfigured } from './ifood-orders';
import { DevelopmentFeeMode, RestaurantDevelopmentSettings } from './restaurant-development-settings.schema';
const normalizeRestaurantSlug = (value: string) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');

type RestaurantInput = Omit<Partial<Restaurant>, 'establishmentTypeId'> & { establishmentTypeId?: string | Types.ObjectId };
type DevelopmentSettings = Pick<RestaurantDevelopmentSettings, 'developmentFeeEnabled' | 'developmentFeeMode' | 'aiEnabled'>;

const ifoodConflict = 'A configuração mudou. Atualize os dados antes de salvar novamente.';
const ifoodFields = 'ifoodWidgetMerchantId ifoodWidgetEnabled ifoodStoreName ifoodUpdatedAt ifoodRevision ifoodPdvSince ifoodManagedMerchantId';

function publicWidgetConfig({ name, widgetId, enabled, revision }: IfoodWidgetConfig) {
  return { name, widgetId, enabled, revision };
}

function ifoodBinding(store: Restaurant) {
  return {
    merchantId: store.ifoodWidgetMerchantId ?? '', storeName: store.ifoodStoreName ?? '',
    enabled: store.ifoodWidgetEnabled === true, revision: store.ifoodRevision ?? 0,
    pdvManageAll: !!store.ifoodPdvSince && !!store.ifoodWidgetMerchantId && store.ifoodManagedMerchantId === store.ifoodWidgetMerchantId,
    updatedAt: store.ifoodUpdatedAt ?? null, pdvEnabled: !!store.ifoodPdvSince, pdvConfigured: pdvConfigured(),
  };
}

@Injectable()
export class RestaurantsService {
  private readonly logger = new Logger(RestaurantsService.name);
  constructor(
    @InjectModel(Restaurant.name) private readonly restaurants: Model<RestaurantDocument>,
    @InjectModel(RestaurantSettings.name) private readonly settings: Model<RestaurantSettings>,
    @InjectModel(User.name) private readonly users: Model<UserDocument>,
    @InjectModel(AuditLog.name) private readonly audits: Model<AuditLog>,
    @InjectModel(DeliveryZone.name) private readonly deliveryZones: Model<DeliveryZone>,
    @InjectModel(Payment.name) private readonly payments: Model<Payment>,
    private readonly auth: AuthService,
    private readonly locations: LocationsService,
    @InjectModel(EstablishmentTypeDefinition.name) private readonly establishmentTypes: Model<EstablishmentTypeDefinition>,
    private readonly developmentFee: DevelopmentFeeService,
    @InjectModel(RestaurantDevelopmentSettings.name) private readonly restaurantDevelopmentSettings: Model<RestaurantDevelopmentSettings>,
    @InjectModel(IfoodWidgetConfig.name) private readonly ifoodConfig: Model<IfoodWidgetConfig>,
  ) {}

  async create(input: Pick<Restaurant, 'name' | 'slug'> & RestaurantInput) {
    try {
      input.slug = normalizeRestaurantSlug(input.slug || input.name);
      if (!input.slug) throw new BadRequestException('Não foi possível gerar um endereço público válido para o estabelecimento.');
      if (input.establishmentTypeId) {
        input.establishmentTypeId = this.normalizeEstablishmentTypeId(input.establishmentTypeId);
        await this.requireActiveType(input.establishmentTypeId);
      }
      input.orderWhatsapp = normalizeBrazilianWhatsApp(input.orderWhatsapp);
      const restaurant = await this.restaurants.create({...input,logisticsMode:'MANUAL'});
      try { await this.settings.create({ restaurantId: restaurant._id }); }
      catch (error) { await this.restaurants.deleteOne({ _id: restaurant._id }); throw error; }
      return restaurant;
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw new ConflictException('Establishment slug already exists');
      throw error;
    }
  }

  async createWithOwner(input: Pick<Restaurant, 'name' | 'slug' | 'city' | 'state'> & RestaurantInput & { establishmentTypeId: string | Types.ObjectId }, owner: { name: string; email: string; phone?: string; reportWhatsapp: string; password: string }) {
    const email = owner.email.trim().toLowerCase();
    input.slug = normalizeRestaurantSlug(input.slug || input.name);
    if (!input.name.trim() || !input.establishmentTypeId) throw new BadRequestException('Nome e tipo do estabelecimento são obrigatórios.');
    Object.assign(input, await validatedLocation(this.locations, input.state, input.city));
    if (await this.restaurants.exists({ slug: input.slug })) throw new ConflictException('Já existe um estabelecimento com este slug.');
    if (await this.users.exists({ email })) throw new ConflictException('Já existe um usuário cadastrado com este e-mail.');
    let restaurant: RestaurantDocument | undefined;
    let createdOwnerId: string | undefined;
    try {
      restaurant = await this.create(input);
      const createdOwner = await this.auth.create(owner.name, email, owner.password, Role.RESTAURANT_ADMIN, restaurant.id, owner.phone, owner.reportWhatsapp);
      createdOwnerId = createdOwner.id;
      const linkedOwner = await this.users.exists({ _id: createdOwner.id, role: Role.RESTAURANT_ADMIN, restaurantId: restaurant._id });
      if (!linkedOwner) throw new BadRequestException('Não foi possível confirmar o vínculo do lojista ao estabelecimento.');
      return { establishment: publicRestaurant(restaurant), owner: createdOwner };
    } catch (error) {
      // Compensating rollback is intentionally scoped to documents created by this operation.
      // It works on standalone MongoDB as well as Atlas and never removes pre-existing data.
      if (createdOwnerId) await this.users.deleteOne({ _id: createdOwnerId });
      if (restaurant) await Promise.all([this.settings.deleteOne({ restaurantId: restaurant._id }), this.restaurants.deleteOne({ _id: restaurant._id })]);
      if (error instanceof ConflictException) {
        const message = (error.getResponse() as { message?: string }).message;
        if (message === 'Email already exists') throw new ConflictException('Já existe um usuário cadastrado com este e-mail.');
      }
      throw error;
    }
  }

  async adminDetail(restaurantId: string) {
    await this.ensureRestaurant(restaurantId);
    const rid = new Types.ObjectId(restaurantId);
    const [establishment, users, settings, deliveryZones, paymentMethods, developmentSettings] = await Promise.all([
      this.restaurants.findById(rid).select('-__v').lean(),
      this.users.find({ restaurantId: rid, role: { $in: [Role.RESTAURANT_ADMIN, Role.EMPLOYEE] }, deletedAt: null }).select('name email phone reportWhatsapp role active restaurantId employeePosition permissions permissionVersion').sort({ createdAt: 1 }).lean(),
      this.settings.findOne({ restaurantId: rid }).select('-__v').lean(),
      this.deliveryZones.find({ restaurantId: rid }).sort({ name: 1 }).lean(),
      this.payments.find({ restaurantId: rid }).sort({ method: 1 }).lean(),
      this.getDevelopmentSettings(rid),
    ]);
    const summaries = users.map(storeUserSummary);
    const [resolvedEstablishment] = await this.resolveTypes([establishment!]);
    return { establishment: withResolvedType(resolvedEstablishment), owner: summaries.find((user) => user.role === Role.RESTAURANT_ADMIN) ?? null, users: summaries, settings, deliveryZones, paymentMethods, developmentSettings };
  }

  async ownerDetail(restaurantId: string): Promise<Record<string, unknown>> {
    await this.ensureRestaurant(restaurantId);
    // The links on these models are Mixed. A JWT string does not match a BSON ObjectId.
    const rid = new Types.ObjectId(restaurantId);
    const [establishment, settings, deliveryZones, paymentMethods, developmentSettings] = await Promise.all([
      this.restaurants.findById(rid).select('-__v').lean(),
      this.settings.findOne({ restaurantId: rid }).select('-__v').lean(),
      this.deliveryZones.find({ restaurantId: rid }).sort({ name: 1 }).lean(),
      this.payments.find({ restaurantId: rid }).sort({ method: 1 }).lean(),
      this.getDevelopmentSettings(rid),
    ]);
    const availability = canAcceptOrdersNow({
      blocked: establishment!.blocked,
      acceptingOrders: establishment!.open,
      openingHours: settings?.openingHours ?? [],
      timezone: establishment!.timezone,
    });
    const [resolvedEstablishment] = await this.resolveTypes([establishment!]);
    const ownerSettings = settings ? withoutAdminIntegrationSettings(settings) : settings;
    return { establishment: { ...withResolvedType(resolvedEstablishment), ...availability }, settings: ownerSettings, deliveryZones, paymentMethods, developmentSettings };
  }

  async ifoodWidgetConfig() {
    const config = await this.ifoodConfig.findOne({ key: 'global' }).lean();
    // Only a confirmed absence allows the frontend's legacy environment fallback.
    return config ? publicWidgetConfig(config) : null;
  }

  async updateIfoodWidgetConfig(input: Pick<IfoodWidgetConfig, 'name' | 'widgetId' | 'enabled' | 'revision'>, actorId: string) {
    const { revision, enabled } = input;
    const updatedBy = new Types.ObjectId(actorId);
    const values = { widgetId: input.widgetId.toLowerCase(), name: input.name.trim(), enabled, updatedBy, revision: revision + 1 };
    try {
      return await this.ifoodConfig.db.transaction(async session => {
        const saved = await this.ifoodConfig.findOneAndUpdate(
          { key: 'global', revision }, { $set: values },
          { upsert: revision === 0, new: true, runValidators: true, session },
        );
        if (!saved) throw new ConflictException(ifoodConflict);
        const config = publicWidgetConfig(saved);
        await this.audits.create([{
          actorId: updatedBy, action: 'IFOOD_WIDGET_UPDATED', targetType: 'IfoodWidgetConfig', targetId: saved._id, metadata: config,
        }], { session });
        return config;
      });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) throw new ConflictException(ifoodConflict);
      throw error;
    }
  }

  async myIfoodWidget(restaurantId: string) {
    const [store, config] = await Promise.all([
      this.restaurants.findOne({ _id: restaurantId, blocked: false }).select('ifoodWidgetMerchantId ifoodWidgetEnabled ifoodPdvSince').lean(),
      this.ifoodWidgetConfig(),
    ]);
    if (!store) throw new NotFoundException('Estabelecimento não encontrado.');
    const merchantId = store.ifoodWidgetMerchantId ?? '';
    return {
      restaurantId, merchantId, enabled: store.ifoodWidgetEnabled === true && IFOOD_UUID.test(merchantId), config,
      ...(store.ifoodPdvSince && pdvConfigured() ? { pdvEnabled: true } : {}),
    };
  }

  async ifoodWidgetIntegrations() {
    const stores = await this.restaurants.find()
      .select('name tradeName city state ' + ifoodFields)
      .sort({ tradeName: 1, name: 1, _id: 1 }).lean();
    return stores.map(store => ({
      restaurantId: store._id.toString(), name: store.tradeName || store.name,
      city: store.city ?? '', state: store.state ?? '', ...ifoodBinding(store),
    }));
  }

  async updateIfoodWidgetIntegration(restaurantId: string, input: {
    enabled: boolean; revision: number; merchantId?: string; storeName?: string; unlink?: boolean; pdvEnabled?: boolean; pdvManageAll?: boolean;
  }, actorId: string) {
    const { enabled, revision, unlink } = input;
    const normalized = input.merchantId?.trim().toLowerCase();
    const storeName = input.storeName?.trim();
    if (enabled && !normalized) throw new BadRequestException('Informe o Merchant ID para ativar o widget.');
    if (unlink && (input.pdvEnabled || input.pdvManageAll || input.merchantId !== undefined || input.storeName !== undefined)) {
      throw new BadRequestException('Não envie os dados da loja ao desvincular.');
    }
    if (!unlink && (!storeName || !normalized || !IFOOD_UUID.test(normalized))) {
      throw new BadRequestException('Informe o nome da loja e um Merchant ID válido.');
    }
    await this.ensureRestaurant(restaurantId);
    const updatedBy = new Types.ObjectId(actorId);
    // Existing bindings from phase 1 have no revision. Only the first write can match those.
    const expected = revision === 0 ? { $in: [null, 0] } : revision;
    try {
      return await this.restaurants.db.transaction(async session => {
        const filter = { _id: restaurantId, ifoodRevision: expected };
        const previous = await this.restaurants.findOne(filter).select('ifoodWidgetMerchantId ifoodPdvSince ifoodManagedMerchantId +ifoodLogisticsMode').session(session).lean();
        if (!previous) throw new ConflictException(ifoodConflict);
        const sameMerchant = !unlink && previous.ifoodWidgetMerchantId === normalized;
        if(previous.ifoodLogisticsMode&&previous.ifoodLogisticsMode!=='OFF'&&!sameMerchant)
          throw new ConflictException('Desative Logistics antes de alterar o vínculo PDV.');
        const since = sameMerchant ? previous.ifoodPdvSince : undefined;
        const receive = !unlink && (input.pdvEnabled ?? !!since);
        if (input.pdvManageAll && !receive) throw new BadRequestException('Habilite o PDV para permitir a gestão de pedidos.');
        const manageAll = receive && (input.pdvManageAll ?? (!!since && previous.ifoodManagedMerchantId === normalized));
        const updated = await this.restaurants.findOneAndUpdate(
          filter,
          {
            $set: {
              ifoodWidgetEnabled: enabled, ifoodUpdatedAt: new Date(), ifoodUpdatedBy: updatedBy,
              ...(receive ? { ifoodPdvSince: since ?? new Date() } : {}),
              ...(manageAll ? { ifoodManagedMerchantId: normalized } : {}),
              ...(unlink ? {} : { ifoodWidgetMerchantId: normalized, ifoodStoreName: storeName }),
            },
            $inc: { ifoodRevision: 1 },
            ...(!manageAll ? { $unset: {
              ifoodManagedMerchantId: 1,
              ...(!receive ? { ifoodPdvSince: 1, ifoodPollAfter: 1 } : {}),
              ...(unlink ? { ifoodWidgetMerchantId: 1, ifoodStoreName: 1 } : {}),
            } } : {}),
          },
          { new: true, runValidators: true, session },
        ).select(ifoodFields).lean();
        if (!updated) throw new ConflictException(ifoodConflict);
        const binding = ifoodBinding(updated);
        await this.audits.create([{
          actorId: updatedBy, action: unlink ? 'IFOOD_MERCHANT_UNLINKED' : 'IFOOD_MERCHANT_UPDATED',
          targetType: 'Restaurant', targetId: updated._id, metadata: binding,
        }], { session });
        return { restaurantId, ...binding };
      });
    } catch (error) {
      if ((error as { code?: number }).code === 11000) {
        throw new ConflictException('Esse estabelecimento do iFood já está vinculado a outra loja do Menu Flow.');
      }
      throw error;
    }
  }

  async rappidexIntegrations(): Promise<Array<Record<string, unknown>>> {
    const restaurants = await this.restaurants.find().select('name tradeName city state open blocked logisticsMode +ifoodWidgetMerchantId').sort({ tradeName: 1, name: 1 }).lean();
    const restaurantIds = restaurants.map((restaurant) => restaurant._id);
    const settings = await this.settings.find({ restaurantId: { $in: restaurantIds } }).select('restaurantId deliveryEnabled rappidexEnabled').lean();
    const settingsByRestaurant = new Map(settings.map((item) => [item.restaurantId.toString(), item]));
    const bindings=await readBindings(restaurants.map(s=>({restaurantId:String(s._id),merchantId:s.ifoodWidgetMerchantId})));
    const remoteByRestaurant=new Map(bindings.map(b=>[b.restaurantId,b]));
    return restaurants.map((restaurant) => {
      const storeSettings = settingsByRestaurant.get(restaurant._id.toString());
      return {
        restaurantId: restaurant._id.toString(),
        name: restaurant.tradeName || restaurant.name,
        legalName: restaurant.name,
        city: restaurant.city ?? '',
        state: restaurant.state ?? '',
        open: restaurant.open,
        blocked: restaurant.blocked,
        deliveryEnabled: storeSettings?.deliveryEnabled ?? false,
        ifoodMerchantId: restaurant.ifoodWidgetMerchantId??null,
        logisticsMode:restaurant.logisticsMode,
        rappidexEnabled: remoteByRestaurant.get(String(restaurant._id))?.menuFlow==='ENABLED',
        rappidexState: remoteByRestaurant.get(String(restaurant._id))?.menuFlow??'UNKNOWN',
        ifoodRappidexState:remoteByRestaurant.get(String(restaurant._id))?.ifood??'UNKNOWN',
        rappidexCheckedAt:remoteByRestaurant.get(String(restaurant._id))?.checkedAt??null,
      };
    });
  }

  async updateRappidexIntegration(restaurantId: string, enabled: boolean) {
    await this.ensureRestaurant(restaurantId);
    const settings = await this.updateSettings(restaurantId, { rappidexEnabled: enabled });
    return { restaurantId, rappidexEnabled: settings?.rappidexEnabled ?? enabled };
  }

  async memberContext(restaurantId: string) {
    await this.ensureRestaurant(restaurantId);
    const establishment = await this.restaurants.findById(restaurantId).select('name tradeName slug open').lean();
    return { establishment };
  }

  async updateWithOwner(restaurantId: string, establishment: RestaurantInput, owner: undefined | { userId: string; name?: string; email?: string; phone?: string; reportWhatsapp?: string; active?: boolean; password?: string },actorId:string) {
    await this.ensureRestaurant(restaurantId);
    if (establishment.establishmentTypeId) {
      establishment.establishmentTypeId = this.normalizeEstablishmentTypeId(establishment.establishmentTypeId);
      await this.requireActiveType(establishment.establishmentTypeId);
    }
    const currentRestaurant = await this.restaurants.findById(restaurantId).lean();
    if (!currentRestaurant) throw new NotFoundException('Estabelecimento não encontrado.');
    const locationChanges = await validatedLocationEdit(this.locations, currentRestaurant, establishment);
    // Do not rewrite unchanged location fields from an older form during unrelated edits.
    delete establishment.state; delete establishment.city;
    Object.assign(establishment, locationChanges);
    if (establishment.slug !== undefined) {
      establishment.slug = normalizeRestaurantSlug(String(establishment.slug || establishment.name || currentRestaurant.name));
      if (!establishment.slug) throw new BadRequestException('Não foi possível gerar um endereço público válido para o estabelecimento.');
      if (await this.restaurants.exists({ slug: establishment.slug, _id: { $ne: currentRestaurant._id } })) throw new ConflictException('Já existe um estabelecimento com este slug.');
    }
    let currentOwner: UserDocument | null = null;
    if (owner) {
      if (!Types.ObjectId.isValid(owner.userId)) throw new NotFoundException('Lojista não encontrado.');
      currentOwner = await this.users.findOne({ _id: owner.userId, restaurantId: new Types.ObjectId(restaurantId), role: Role.RESTAURANT_ADMIN });
      if (!currentOwner) throw new NotFoundException('Lojista responsável não encontrado neste estabelecimento.');
      if (owner.email) {
        const email = owner.email.trim().toLowerCase();
        if (await this.users.exists({ email, _id: { $ne: currentOwner._id } })) throw new ConflictException('Já existe um usuário cadastrado com este e-mail.');
      }
    }
    if (establishment.orderWhatsapp !== undefined) establishment.orderWhatsapp = normalizeBrazilianWhatsApp(establishment.orderWhatsapp) ?? '';
    const restaurantChanges = updateDocument(establishment, ['name', 'slug', 'tradeName', 'cnpj', 'email', 'phone', 'whatsapp', 'orderWhatsapp', 'instagram', 'address', 'state', 'city', 'description', 'logoUrl', 'bannerUrl', 'bannerDesktopUrl', 'bannerMobileUrl', 'mapUrl', 'pickupInstructions']);
    try {
      const updatedRestaurant = await this.restaurants.findByIdAndUpdate(restaurantId, restaurantChanges, { new: true, runValidators: true });
      if (!updatedRestaurant) throw new NotFoundException('Estabelecimento não encontrado.');
      let updatedOwner: ReturnType<typeof storeUserSummary> | null = null;
      if (owner && currentOwner) updatedOwner = await this.applyStoreUserUpdate(currentOwner, restaurantId, owner,actorId);
      const [resolvedRestaurant] = await this.resolveTypes([updatedRestaurant.toObject()]);
      return { establishment: withResolvedType(resolvedRestaurant), owner: updatedOwner };
    } catch (error) {
      // Restore the establishment if the linked owner update fails.
      await this.restaurants.replaceOne({ _id: restaurantId }, currentRestaurant);
      throw error;
    }
  }

  async list(): Promise<Array<Record<string, unknown>>> {
    const fields = 'name slug tradeName cnpj email phone whatsapp orderWhatsapp instagram address state city description logoUrl bannerUrl bannerDesktopUrl bannerMobileUrl establishmentType establishmentTypeId restaurantCategories open blocked timezone createdAt';
    const restaurants = (await this.resolveTypes(await this.restaurants.find().select(fields).sort({ createdAt: -1 }).lean())).map(withResolvedType);
    const restaurantIds = restaurants.map((item) => item._id);
    const [owners, employeeCounts] = await Promise.all([
      this.users.find({ role: Role.RESTAURANT_ADMIN, restaurantId: { $in: restaurantIds }, deletedAt: null }).select('name email phone reportWhatsapp active restaurantId').sort({ createdAt: 1 }).lean(),
      this.users.aggregate<{ _id: Types.ObjectId; count: number }>([{ $match: { role: Role.EMPLOYEE, restaurantId: { $in: restaurantIds }, deletedAt: null } }, { $group: { _id: '$restaurantId', count: { $sum: 1 } } }]),
    ]);
    const ownerByRestaurant = new Map(owners.map((owner) => [owner.restaurantId?.toString(), ownerSummary(owner)]));
    const employeesByRestaurant = new Map(employeeCounts.map((item) => [item._id.toString(), item.count]));
    return restaurants.map((restaurant) => ({ ...restaurant, owner: ownerByRestaurant.get(restaurant._id.toString()) ?? null, employeeCount: employeesByRestaurant.get(restaurant._id.toString()) ?? 0 })) as Array<Record<string, unknown>>;
  }

  async addOwner(restaurantId: string, owner: { name: string; email: string; phone?: string; reportWhatsapp: string; password: string }) {
    if (!Types.ObjectId.isValid(restaurantId) || !(await this.restaurants.exists({ _id: restaurantId }))) throw new NotFoundException('Estabelecimento não encontrado.');
    if (await this.hasOwnerIncludingLegacyString(restaurantId)) throw new ConflictException('Este estabelecimento já possui um lojista responsável.');
    try { return await this.auth.create(owner.name, owner.email, owner.password, Role.RESTAURANT_ADMIN, restaurantId, owner.phone, owner.reportWhatsapp); }
    catch (error) { if (error instanceof ConflictException) throw new ConflictException('Já existe um usuário cadastrado com este e-mail.'); throw error; }
  }

  private async tablesEnabled(id:string){
    return !!await this.settings.exists({restaurantId:new Types.ObjectId(id),tableServiceEnabled:true,waiterAppEnabled:true});
  }
  async accessOptions(id:string){return permissionOptions(await this.tablesEnabled(id));}

  async addEmployee(restaurantId: string, employee: { courier?:CourierProfile; active?:boolean; name: string; email: string; phone?: string; password: string; employeePosition?: string; permissions?: string[] }, actorId:string) {
    await this.ensureRestaurant(restaurantId);
    const permissions=grants(employee.employeePosition??'OTHER',employee.permissions,await this.tablesEnabled(restaurantId));
    try { return await this.users.db.transaction(async session=>{
      const created=await this.auth.create(employee.name, employee.email, employee.password, Role.EMPLOYEE, restaurantId, employee.phone, undefined, employee.employeePosition, permissions,
      employee.employeePosition==='COURIER'?validateProfile(employee.courier):undefined, employee.active!==false,session);
      await this.audits.create([{actorId:new Types.ObjectId(actorId),action:'EMPLOYEE_CREATED',targetType:'User',
        targetId:new Types.ObjectId(created.id),metadata:{restaurantId,position:created.employeePosition,permissions}}],{session});
      return created;
    }); }
    catch (error) { if (error instanceof ConflictException) throw new ConflictException('Já existe um usuário cadastrado com este e-mail.'); throw error; }
  }

  async updateStoreUser(restaurantId: string, userId: string, input: { courier?:CourierProfile; name?: string; email?: string; phone?: string; reportWhatsapp?: string; active?: boolean; password?: string; employeePosition?: string; permissions?: string[] }, actorId:string) {
    await this.ensureRestaurant(restaurantId);
    if (!Types.ObjectId.isValid(userId)) throw new NotFoundException('Usuário não encontrado.');
    const user = await this.users.findOne({ _id: userId, restaurantId: new Types.ObjectId(restaurantId), role: { $in: [Role.RESTAURANT_ADMIN, Role.EMPLOYEE] }, deletedAt: null });
    if (!user) throw new NotFoundException('Usuário não encontrado neste estabelecimento.');
    return this.applyStoreUserUpdate(user, restaurantId, input, actorId);
  }

  private async applyStoreUserUpdate(user: UserDocument, restaurantId: string, input: { courier?:CourierProfile; name?: string; email?: string; phone?: string; reportWhatsapp?: string; active?: boolean; password?: string; employeePosition?: string; permissions?: string[] }, actorId:string) {
    const changes: Record<string, unknown> = {};
    if (input.name !== undefined) changes.name = input.name.trim();
    if (input.phone !== undefined) changes.phone = input.phone.trim();
    if (input.reportWhatsapp !== undefined && user.role === Role.RESTAURANT_ADMIN) changes.reportWhatsapp = normalizeReportWhatsapp(input.reportWhatsapp);
    if (input.active !== undefined) changes.active = input.active;
    if (user.role === Role.EMPLOYEE && input.employeePosition !== undefined) changes.employeePosition = input.employeePosition;

    if(input.employeePosition===null)throw new BadRequestException('Função inválida.');
    const positionChanged = user.role === Role.EMPLOYEE && !!input.employeePosition && input.employeePosition!==user.employeePosition;
    const revise = user.role===Role.EMPLOYEE && (positionChanged || input.permissions!==undefined);
    const previous=employeeAccess(user);
    if(revise){
      changes.permissions=grants(input.employeePosition??user.employeePosition??'OTHER',input.permissions,
        await this.tablesEnabled(restaurantId),positionChanged?[]:previous);
      changes.permissionVersion=1;
    }
    const wasCourier = user.employeePosition==='COURIER';
    if(user.role===Role.EMPLOYEE && (input.employeePosition??user.employeePosition)==='COURIER'){
      changes.permissions=[];
      if(input.courier || !wasCourier) changes.courier=validateProfile(input.courier);
    }
    if(positionChanged || input.active===false) changes.courierAvailable=false;
    if (input.email !== undefined) {
      const email = input.email.trim().toLowerCase();
      if (await this.users.exists({ email, _id: { $ne: user._id } })) throw new ConflictException('Já existe um usuário cadastrado com este e-mail.');
      changes.email = email;
    }
    if (input.password) changes.passwordHash = await bcrypt.hash(input.password, 12);
    const write=async (session?:import('mongoose').ClientSession)=>{
    const updated = await this.users.findOneAndUpdate({ _id: user._id, restaurantId: new Types.ObjectId(restaurantId), role: user.role, deletedAt:null, employeePosition:user.employeePosition??null,
      ...(revise?{$or:[{permissions:user.permissions??[]},...(!user.permissions?.length?[{permissions:{$exists:false}}]:[])],permissionVersion:user.permissionVersion??null}:{}),
      ...(wasCourier && (positionChanged || input.active===false) ? {'courierJobs.0':{$exists:false}}:{}) },
      { $set: changes, ...(positionChanged && wasCourier?{$unset:{courier:1}}:{}), ...(input.password || revise || input.active===false ? { $inc: { authVersion: 1 } } : {}) }, { session,new: true, runValidators: true }).select('name email phone reportWhatsapp role active restaurantId employeePosition permissions permissionVersion').lean();
    if (!updated) throw new ConflictException('Confira as entregas em andamento e atualize a lista.');
    if(revise||input.active!==undefined)await this.audits.create([{actorId:new Types.ObjectId(actorId),action:'STORE_ACCESS_CHANGED',
      targetType:'User',targetId:user._id,metadata:{restaurantId,previous,positionBefore:user.employeePosition,
        position:updated.employeePosition,permissions:updated.role===Role.EMPLOYEE?employeeAccess(updated):[],active:updated.active}}],{session});
    return storeUserSummary(updated);
    };
    return revise||input.active!==undefined ? this.users.db.transaction(write) : write();
  }

  async usersForRestaurant(restaurantId: string) {
    if (!Types.ObjectId.isValid(restaurantId) || !(await this.restaurants.exists({ _id: restaurantId }))) throw new NotFoundException('Estabelecimento não encontrado.');
    return (await this.users.find({ restaurantId, role: { $in: [Role.RESTAURANT_ADMIN, Role.EMPLOYEE] }, deletedAt: null }).select('name email phone reportWhatsapp role active employeePosition permissions permissionVersion').sort({ createdAt: 1 }).lean()).map((user) => ({ id: user._id.toString(), name: user.name, email: user.email, phone: user.phone, reportWhatsapp: user.reportWhatsapp, role: user.role, active: user.active, employeePosition: user.employeePosition, permissions: user.role===Role.EMPLOYEE?employeeAccess(user):[] }));
  }

  async employeesForRestaurant(restaurantId: string) {
    await this.ensureRestaurant(restaurantId);
    return (await this.users.find({ restaurantId: new Types.ObjectId(restaurantId), role: Role.EMPLOYEE, deletedAt: null }).select('name email phone reportWhatsapp role active employeePosition permissions permissionVersion +courier courierAvailable').sort({ createdAt: 1 }).lean()).map(storeUserSummary);
  }

  async updateEmployee(restaurantId: string, userId: string, input: { courier?:CourierProfile; name?: string; email?: string; phone?: string; reportWhatsapp?: string; active?: boolean; password?: string; employeePosition?: string; permissions?: string[] }, actorId:string) {
    await this.ensureRestaurant(restaurantId);
    if (!Types.ObjectId.isValid(userId)) throw new NotFoundException('Funcionário não encontrado.');
    const user = await this.users.findOne({ _id: userId, restaurantId: new Types.ObjectId(restaurantId), role: Role.EMPLOYEE, deletedAt: null });
    if (!user) throw new NotFoundException('Funcionário não encontrado neste estabelecimento.');
    return this.applyStoreUserUpdate(user, restaurantId, input, actorId);
  }

  async deleteEmployee(restaurantId: string, userId: string) {
    await this.ensureRestaurant(restaurantId);
    if (!Types.ObjectId.isValid(userId)) throw new NotFoundException('Funcionário não encontrado.');
    const employee = await this.users.findOneAndUpdate(
      { _id: userId, restaurantId: new Types.ObjectId(restaurantId), role: Role.EMPLOYEE, deletedAt: null, 'courierJobs.0':{$exists:false} },
      { $set: { active: false, deletedAt: new Date() } },
      { new: true },
    ).select('name email phone reportWhatsapp role active').lean();
    if (!employee) throw new NotFoundException('Funcionário não encontrado neste estabelecimento.');
    return { message: 'Funcionário excluído; o histórico foi preservado.' };
  }

  ownerIntegrityDiagnostic() {
    return this.users.aggregate<{ restaurantId: Types.ObjectId; ownerCount: number }>([
      { $match: { role: Role.RESTAURANT_ADMIN } },
      { $group: { _id: '$restaurantId', ownerCount: { $sum: 1 } } },
      { $match: { ownerCount: { $gt: 1 } } },
      { $project: { _id: 0, restaurantId: { $toString: '$_id' }, ownerCount: 1 } },
      { $sort: { restaurantId: 1 } },
    ]);
  }

  publicCities() {
    return this.restaurants.aggregate<{ city: string; state: string; count: number; restaurants: number }>([
      { $match: { blocked: false, city: { $type: 'string', $ne: '' }, state: { $type: 'string', $ne: '' } } },
      { $group: { _id: { city: '$city', state: '$state' }, count: { $sum: 1 } } },
      { $project: { _id: 0, city: '$_id.city', state: '$_id.state', count: 1, restaurants: '$count' } },
      { $sort: { city: 1, state: 1 } },
    ]);
  }

  async publicList(query: { city?: string; state?: string; search?: string; type?: string; open?: boolean; page: number; limit: number }): Promise<Record<string, unknown>> {
    const filter: QueryFilter<Restaurant> = { blocked: false };
    if (query.city) filter.city = new RegExp(`^${escapeRegExp(query.city.trim())}$`, 'i');
    if (query.state) filter.state = new RegExp(`^${escapeRegExp(query.state.trim())}$`, 'i');
    if (query.type) {
      const selectedType = await this.establishmentTypes.findOne({ slug: query.type, active: true }).select('_id slug').lean();
      if (!selectedType) return { items: [], pagination: { page: query.page, limit: query.limit, total: 0, pages: 0 } };
      const legacy = legacyTypeForSlug(selectedType.slug);
      // The indexed ObjectId comparison is canonical. The expression only keeps
      // legacy BSON strings visible until the idempotent migration is applied.
      filter.$and = [{ $or: [
        { establishmentTypeId: selectedType._id },
        { $expr: { $and: [{ $eq: [{ $type: '$establishmentTypeId' }, 'string'] }, { $eq: ['$establishmentTypeId', selectedType._id.toString()] }] } },
        ...(legacy ? [{ establishmentType: legacy, establishmentTypeId: { $exists: false } }] : []),
      ] }];
    }
    if (query.search?.trim()) {
      const search = new RegExp(escapeRegExp(query.search.trim()), 'i');
      const inferredType = typeForSearch(query.search);
      filter.$or = [{ name: search }, { tradeName: search }, { description: search }, { restaurantCategories: search }, ...(inferredType ? [{ establishmentType: inferredType }] : [])];
    }
    const select = 'name slug tradeName city state address mapUrl logoUrl bannerUrl bannerDesktopUrl bannerMobileUrl description establishmentType establishmentTypeId restaurantCategories timezone open blocked';
    const restaurants = await this.resolveTypes(await this.restaurants.find(filter).select(select).sort({ name: 1 }).lean());
    const settings = await this.settings.find({ restaurantId: { $in: restaurants.map((restaurant) => restaurant._id) } }).select('restaurantId openingHours').lean();
    const hoursByRestaurant = new Map(settings.map((item) => [item.restaurantId.toString(), item.openingHours ?? []]));
    const withAvailability = restaurants.map((restaurant) => {
      const businessHours = hoursByRestaurant.get(restaurant._id.toString()) ?? [];
      return { ...withResolvedType(restaurant), ...restaurantAvailability(businessHours, restaurant.timezone, restaurant.open, restaurant.blocked) };
    });
    const filtered = query.open === undefined ? withAvailability : withAvailability.filter((restaurant) => restaurant.isOpenNow === query.open);
    const total = filtered.length;
    const start = (query.page - 1) * query.limit;
    return { items: filtered.slice(start, start + query.limit), pagination: { page: query.page, limit: query.limit, total, pages: Math.ceil(total / query.limit) } };
  }

  async bySlug(slug: string): Promise<Record<string, unknown>> {
    const restaurant = await this.restaurants.findOne({ slug, blocked: false })
      .select('name slug tradeName address city state mapUrl pickupInstructions logoUrl bannerUrl bannerDesktopUrl bannerMobileUrl description phone orderWhatsapp instagram establishmentType establishmentTypeId restaurantCategories timezone open blocked')
      .lean();
    if (!restaurant) throw new NotFoundException('Establishment not found');

    const [[resolvedRestaurant], settings, deliveryZones, paymentMethods, developmentFeeCents] = await Promise.all([
      this.resolveTypes([restaurant]),
      this.settings.findOne({ restaurantId: restaurant._id }).select('openingHours minimumOrder minimumOrderCents pickupEnabled deliveryEnabled').lean(),
      this.deliveryZones.find({ restaurantId: restaurant._id, active: true }).select('name coverageType fee feeCents active').sort({ name: 1 }).lean(),
      this.payments.find({ restaurantId: restaurant._id, active: true }).select('name method active').sort({ method: 1 }).lean(),
      this.developmentFee.getOrderFeeCents(restaurant._id, 'WEB'),
    ]);
    const businessHours = settings?.openingHours ?? [];
    const delivery = deliveryAvailability(settings?.deliveryEnabled ?? false, deliveryZones.length);
    return {
      ...withResolvedType(resolvedRestaurant),
      timezone: restaurant.timezone || DEFAULT_TIMEZONE,
      deliveryZones,
      paymentMethods,
      pickupEnabled: settings?.pickupEnabled ?? true,
      ...delivery,
      minimumOrderCents: settings?.minimumOrderCents ?? Math.round((settings?.minimumOrder ?? 0) * 100),
      customerServiceFeeCents: MENU_FLOW_ORDER_SERVICE_FEE_CENTS,
      developmentFeeCents,
      ...restaurantAvailability(businessHours, restaurant.timezone, restaurant.open, restaurant.blocked),
    };
  }
  async ensureAcceptingOrders(restaurantId: string) { if (!Types.ObjectId.isValid(restaurantId)) throw new NotFoundException('Restaurant not found'); const restaurant = await this.restaurants.findOne({ _id: restaurantId, blocked: false }).lean(); if (!restaurant) throw new NotFoundException('Restaurant not found'); const settings = await this.settings.findOne({ restaurantId: restaurant._id }).lean(); return { restaurant, settings }; }
  async update(id: string, input: RestaurantInput, actorRole: Role) {
    if (input.orderWhatsapp !== undefined) input.orderWhatsapp = normalizeBrazilianWhatsApp(input.orderWhatsapp) ?? '';
    if (actorRole !== Role.SUPER_ADMIN && (input.blocked !== undefined || input.establishmentTypeId !== undefined || input.establishmentType !== undefined || input.slug !== undefined)) throw new ForbiddenException('Somente administradores da plataforma podem alterar este campo.');
    if (input.establishmentTypeId) {
      input.establishmentTypeId = this.normalizeEstablishmentTypeId(input.establishmentTypeId);
      await this.requireActiveType(input.establishmentTypeId);
    }
    if (input.slug !== undefined) {
      input.slug = normalizeRestaurantSlug(String(input.slug || input.name || ''));
      if (!input.slug) throw new BadRequestException('Não foi possível gerar um endereço público válido para o estabelecimento.');
      if (await this.restaurants.exists({ slug: input.slug, _id: { $ne: id } })) throw new ConflictException('Já existe um estabelecimento com este slug.');
    }
    if (input.state !== undefined || input.city !== undefined) {
      const current = await this.restaurants.findById(id).select('state city').lean();
      if (!current) throw new NotFoundException('Estabelecimento não encontrado.');
      const locationChanges = await validatedLocationEdit(this.locations, current, input);
      delete input.state; delete input.city;
      Object.assign(input, locationChanges);
    }
    const restaurant = await this.restaurants.findByIdAndUpdate(id, updateDocument(input, ['name', 'slug', 'tradeName', 'cnpj', 'email', 'phone', 'whatsapp', 'orderWhatsapp', 'instagram', 'address', 'state', 'city', 'description', 'logoUrl', 'bannerUrl', 'bannerDesktopUrl', 'bannerMobileUrl', 'mapUrl', 'pickupInstructions']), { new: true, runValidators: true });
    if (!restaurant) throw new NotFoundException('Establishment not found');
    return restaurant;
  }
  async updateSettings(id: string, input: Partial<RestaurantSettings>) {
    await this.ensureRestaurant(id);
    const restaurantId = new Types.ObjectId(id);
    const normalized = {
      ...input,
      ...(input.minimumOrder !== undefined ? { minimumOrderCents: Math.round(input.minimumOrder * 100) } : {}),
      ...(input.tableServiceEnabled === false ? { waiterAppEnabled: false, qrOrderingEnabled: false } : {}),
    };
    const existing = await this.settings.findOne({ restaurantId });
    if(typeof input.rappidexEnabled==='boolean'){
      if(automaticRouting())throw new ConflictException('A habilitação da integração é sincronizada com a Rappidex. Altere o vínculo na Rappidex e as preferências em Admin > Entregadores.');
      // Preserve the existing super-admin switch without allowing divergent
      // configuration between settings, retailer and the dispatch workers.
      return this.restaurants.db.transaction(async session=>{
        const store=await this.restaurants.findById(restaurantId).select('logisticsMode').session(session);
        if(!store)throw new NotFoundException();
        const next=input.rappidexEnabled?'RAPPIDEX':store.logisticsMode==='OWN'?'OWN':'MANUAL';
        if(store.logisticsMode!==next){
          await this.restaurants.updateOne({_id:restaurantId},{$set:{logisticsMode:next},$inc:{logisticsRevision:1}},{session});
          const db=this.restaurants.db;
          await db.model('Order').updateMany({restaurantId,fulfillment:'DELIVERY',status:{$in:['ACCEPTED','PREPARING','READY']}},{$set:{courierDue:new Date()}},{session,timestamps:false});
          await db.model('IfoodOrder').updateMany({restaurantId,deliveredBy:'MERCHANT',orderType:'DELIVERY',status:'Pronto para retirada'},{$set:{courierDue:new Date()}},{session,timestamps:false});
        }
        const record=existing??await this.settings.collection.findOne({restaurantId:id},{session});
        return this.settings.findOneAndUpdate(record?{_id:record._id}:{restaurantId},{$set:{restaurantId,...normalized}},{new:true,upsert:true,runValidators:true,session});
      });
    }
    if (existing) return this.settings.findByIdAndUpdate(existing._id, { $set: normalized }, { new: true, runValidators: true });
    const legacy = await this.settings.collection.findOne({ restaurantId: id });
    if (legacy) {
      await this.settings.collection.updateOne({ _id: legacy._id, restaurantId: id }, { $set: { restaurantId, ...normalized } });
      return this.settings.findById(legacy._id).lean();
    }
    return this.settings.create({ restaurantId, ...normalized });
  }

  async updateDevelopmentSettings(id: string, { developmentFeeEnabled, developmentFeeMode, aiEnabled }: DevelopmentSettings) {
    await this.ensureRestaurant(id);
    const values = { developmentFeeEnabled, developmentFeeMode, aiEnabled };
    await this.restaurantDevelopmentSettings.updateOne(
      { _id: new Types.ObjectId(id) },
      { $set: values },
      { runValidators: true, upsert: true },
    );
    return { ...values, developmentFeeCents: await this.developmentFee.getAmountCents() };
  }

  private async getDevelopmentSettings(restaurantId: Types.ObjectId) {
    const [settings, developmentFeeCents] = await Promise.all([
      this.restaurantDevelopmentSettings.findById(restaurantId).lean(),
      this.developmentFee.getAmountCents(),
    ]);
    return {
      developmentFeeEnabled: settings?.developmentFeeEnabled ?? false,
      developmentFeeMode: settings?.developmentFeeMode ?? DevelopmentFeeMode.ALL_DIGITAL,
      aiEnabled: settings?.aiEnabled ?? false,
      developmentFeeCents,
    };
  }

  async businessHours(id: string): Promise<Record<string, unknown>> {
    await this.ensureRestaurant(id);
    const restaurantId = new Types.ObjectId(id);
    const [restaurant, settings] = await Promise.all([
      this.restaurants.findById(restaurantId).select('name timezone').lean(),
      this.settings.findOne({ restaurantId }).lean(),
    ]);
    const days = Array.isArray(settings?.openingHours) ? settings.openingHours : [];
    return { restaurantId: id, restaurantName: restaurant!.name, timezone: restaurant!.timezone || DEFAULT_TIMEZONE, configured: days.length > 0, days };
  }
  async updateBusinessHours(id: string, days: BusinessDay[], actorId: string, admin: boolean): Promise<Record<string, unknown>> {
    await this.ensureRestaurant(id);
    const restaurantId = new Types.ObjectId(id);
    const normalized = validateBusinessHours(days);
    try {
      // Do not combine the equality filter and $setOnInsert for restaurantId. Besides
      // triggering conflicting-update errors on some deployed MongoDB/Mongoose
      // combinations, that upsert silently creates a second settings document when
      // an old installation stored restaurantId as a BSON string.
      let settings = await this.settings.findOne({ restaurantId });
      if (!settings) {
        const legacy = await this.settings.collection.findOne({ restaurantId: id });
        if (legacy) {
          await this.settings.collection.updateOne(
            { _id: legacy._id, restaurantId: id },
            { $set: { restaurantId, openingHours: normalized } },
          );
          settings = await this.settings.findById(legacy._id);
        } else {
          try { settings = await this.settings.create({ restaurantId, openingHours: normalized }); }
          catch (error) {
            // A concurrent first save may win the unique index race.
            if ((error as { code?: number }).code !== 11000) throw error;
            settings = await this.settings.findOne({ restaurantId });
            if (!settings) throw error;
            settings.openingHours = normalized;
            await settings.save();
          }
        }
      } else {
        settings.openingHours = normalized;
        await settings.save();
      }
      if (!settings) throw new Error('RestaurantSettings was not readable after persistence');
      if (admin) await this.audits.create({ actorId: new Types.ObjectId(actorId), action: 'BUSINESS_HOURS_UPDATED', targetType: 'Restaurant', targetId: restaurantId, metadata: { periods: normalized.reduce((sum, day) => sum + day.periods.length, 0) } });
      const restaurant = await this.restaurants.findById(restaurantId).select('timezone').lean();
      return { restaurantId: id, timezone: restaurant?.timezone || DEFAULT_TIMEZONE, configured: true, days: settings.openingHours };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.logger.error(`Business-hours persistence failed (restaurantId=${id}, days=${normalized.length}): ${detail}`, error instanceof Error ? error.stack : undefined);
      throw new InternalServerErrorException('Não foi possível salvar os horários de funcionamento. Tente novamente.');
    }
  }

  async operationalSettings(restaurantId: string) {
    await this.ensureRestaurant(restaurantId);
    const rid = new Types.ObjectId(restaurantId);
    const [deliveryZones, paymentMethods] = await Promise.all([
      this.deliveryZones.find({ restaurantId: rid }).sort({ name: 1 }).lean(),
      this.payments.find({ restaurantId: rid }).sort({ method: 1 }).lean(),
    ]);
    const settings = await this.settings.findOne({ restaurantId: rid }).select('pickupEnabled deliveryEnabled').lean();
    return { deliveryZones, paymentMethods, pickupEnabled: settings?.pickupEnabled ?? true, ...deliveryAvailability(settings?.deliveryEnabled ?? false, deliveryZones.filter((zone) => zone.active).length) };
  }

  async saveDeliveryZone(restaurantId: string, input: { id?: string; coverageType: 'ALL' | 'SPECIFIC'; name?: string; fee: number; active?: boolean }) {
    await this.ensureRestaurant(restaurantId);
    const rid = new Types.ObjectId(restaurantId);
    if (input.id && !Types.ObjectId.isValid(input.id)) throw new NotFoundException('Região de entrega não encontrada.');
    const name = input.coverageType === 'ALL' ? 'Todos os bairros' : input.name?.trim();
    if (!name) throw new BadRequestException('Informe o bairro atendido.');
    const coverageType = input.coverageType === 'ALL' ? DeliveryCoverageType.ALL : DeliveryCoverageType.SPECIFIC;
    const duplicateFilter = { coverageType, ...(coverageType === DeliveryCoverageType.SPECIFIC && { name: new RegExp(`^${escapeRegExp(name)}$`, 'i') }) };
    const filter = input.id ? { _id: new Types.ObjectId(input.id), restaurantId: rid } : { restaurantId: rid, ...duplicateFilter };
    const duplicate = await this.deliveryZones.exists({ restaurantId: rid, ...duplicateFilter, ...(input.id ? { _id: { $ne: new Types.ObjectId(input.id) } } : {}) });
    if (duplicate) throw new ConflictException('Já existe uma região de entrega com esse nome.');
    if (input.active ?? true) await this.deliveryZones.updateMany({ restaurantId: rid, coverageType: { $ne: coverageType }, active: true }, { $set: { active: false } });
    const zone = await this.deliveryZones.findOneAndUpdate(filter, { $set: { name, coverageType, fee: input.fee, feeCents: Math.round(input.fee * 100), active: input.active ?? true } }, { new: true, upsert: !input.id, runValidators: true }).lean();
    if (!zone) throw new NotFoundException('Região de entrega não encontrada.');
    return zone;
  }

  async savePaymentMethod(restaurantId: string, input: { method: string; name: string; active: boolean }) {
    await this.ensureRestaurant(restaurantId);
    return this.payments.findOneAndUpdate(
      { restaurantId: new Types.ObjectId(restaurantId), method: input.method },
      { $set: { name: input.name.trim(), active: input.active } },
      { new: true, upsert: true, runValidators: true },
    ).lean();
  }

  private async resolveTypes<T extends Record<string, any>>(items: T[]): Promise<T[]> { if (!this.establishmentTypes) return items; const ids = items.map(item => item.establishmentTypeId).filter(Boolean); if (!ids.length) return items; const definitions = await this.establishmentTypes.find({ _id: { $in: ids } }).select('name slug active').lean(); const byId = new Map(definitions.map(item => [item._id.toString(), item])); return items.map(item => ({ ...item, establishmentTypeId: byId.get(item.establishmentTypeId?.toString()) ?? item.establishmentTypeId })); }

  private normalizeEstablishmentTypeId(value: string | Types.ObjectId): Types.ObjectId {
    const id = value.toString();
    if (!Types.ObjectId.isValid(id)) throw new BadRequestException('O tipo selecionado possui um identificador inválido.');
    return new Types.ObjectId(id);
  }

  private async requireActiveType(id: Types.ObjectId) { if (!(await this.establishmentTypes.exists({ _id: id, active: true }))) throw new BadRequestException('O tipo selecionado não existe ou está desativado.'); }

  private async ensureRestaurant(restaurantId: string) {
    if (!Types.ObjectId.isValid(restaurantId) || !(await this.restaurants.exists({ _id: new Types.ObjectId(restaurantId) }))) throw new NotFoundException('Estabelecimento não encontrado.');
  }

  private async hasOwnerIncludingLegacyString(restaurantId: string) {
    return Boolean(await this.users.collection.findOne({
      role: Role.RESTAURANT_ADMIN,
      $expr: { $eq: [{ $convert: { input: '$restaurantId', to: 'objectId', onError: null, onNull: null } }, new Types.ObjectId(restaurantId)] },
    }, { projection: { _id: 1 } }));
  }
}

function publicRestaurant(restaurant: RestaurantDocument) { return { id: restaurant.id, name: restaurant.name, slug: restaurant.slug, city: restaurant.city, state: restaurant.state, establishmentType: restaurant.establishmentType }; }
function publicRestaurantDetail(restaurant: RestaurantDocument) { const value = restaurant.toObject(); delete (value as { __v?: number }).__v; return withDefaultType(value); }
function ownerSummary(owner: { _id: Types.ObjectId; name: string; email: string; phone?: string; reportWhatsapp?: string; active: boolean }) { return { id: owner._id.toString(), name: owner.name, email: owner.email, phone: owner.phone, reportWhatsapp: owner.reportWhatsapp, active: owner.active }; }
function withoutAdminIntegrationSettings<T extends { rappidexEnabled?: boolean }>(settings: T): Omit<T, 'rappidexEnabled'> {
  const { rappidexEnabled: _rappidexEnabled, ...ownerVisible } = settings;
  return ownerVisible;
}

function storeUserSummary(user: { courier?:CourierProfile; courierAvailable?:boolean; _id: Types.ObjectId; name: string; email: string; phone?: string; reportWhatsapp?: string; role: Role; active: boolean; employeePosition?: string; permissions?: string[];permissionVersion?:number }) { return { courier:user.courier, courierAvailable:user.courierAvailable, id: user._id.toString(), name: user.name, email: user.email, phone: user.phone, reportWhatsapp: user.reportWhatsapp, role: user.role, active: user.active, employeePosition: user.employeePosition, permissions: user.role===Role.EMPLOYEE?employeeAccess(user):[] }; }

function escapeRegExp(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
function withResolvedType<T extends Record<string, any>>(item: T): T & { establishmentTypeName?: string; establishmentTypeSlug?: string } { const related = item.establishmentTypeId && typeof item.establishmentTypeId === 'object' && 'name' in item.establishmentTypeId ? item.establishmentTypeId : undefined; return { ...withDefaultType(item), establishmentTypeId: related?._id?.toString(), establishmentTypeName: related?.name ?? legacyTypeName(item.establishmentType), establishmentTypeSlug: related?.slug ?? legacyTypeSlug(item.establishmentType) }; }
function legacyTypeName(value?: EstablishmentType) { return ({ RESTAURANT: 'Restaurante', PHARMACY: 'Farmácia', CLOTHING: 'Loja de roupas', OTHER: 'Loja' } as Record<string,string>)[value ?? 'RESTAURANT']; }
function legacyTypeSlug(value?: EstablishmentType) { return ({ RESTAURANT: 'restaurante', PHARMACY: 'farmacia', CLOTHING: 'loja-de-roupas', OTHER: 'loja' } as Record<string,string>)[value ?? 'RESTAURANT']; }
function legacyTypeForSlug(slug: string) { return ({ restaurante: EstablishmentType.RESTAURANT, farmacia: EstablishmentType.PHARMACY, 'loja-de-roupas': EstablishmentType.CLOTHING, loja: EstablishmentType.OTHER } as Record<string,EstablishmentType>)[slug]; }
function withDefaultType<T extends { establishmentType?: EstablishmentType }>(item: T): T & { establishmentType: EstablishmentType } { return { ...item, establishmentType: item.establishmentType ?? EstablishmentType.RESTAURANT }; }
function typeForSearch(value: string) { const normalized = value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); if (/farmacia/.test(normalized)) return EstablishmentType.PHARMACY; if (/roupa|vestuario/.test(normalized)) return EstablishmentType.CLOTHING; if (/restaurante/.test(normalized)) return EstablishmentType.RESTAURANT; return undefined; }

function restaurantAvailability(businessHours: BusinessDay[], timezone?: string, acceptingOrders = true, blocked = false) {
  const availability = canAcceptOrdersNow({ blocked, acceptingOrders, openingHours: businessHours, timezone });
  const current = availability.openingStatus;
  return {
    businessHours,
    businessHoursConfigured: current.status !== 'UNCONFIGURED',
    isOpenNow: availability.canAcceptOrdersNow,
    canAcceptOrdersNow: availability.canAcceptOrdersNow,
    acceptingOrders,
    openingStatus: current,
  };
}

function updateDocument(input: RestaurantInput, clearable: Array<keyof Restaurant>) {
  const set: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  for (const [key, value] of Object.entries(input)) {
    if (clearable.includes(key as keyof Restaurant) && value === '') unset[key] = 1;
    else if (value !== undefined) set[key] = value;
  }
  return { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) };
}

export function deliveryAvailability(deliveryEnabled: boolean, activeZoneCount: number) {
  const deliveryAvailable = deliveryEnabled && activeZoneCount > 0;
  return {
    deliveryEnabled,
    deliveryAvailable,
    ...(deliveryEnabled && !deliveryAvailable ? { deliveryUnavailableReason: 'Nenhuma região de entrega ativa.' } : {}),
  };
}
