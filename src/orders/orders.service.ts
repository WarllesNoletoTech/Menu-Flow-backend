import { checkoutFingerprint } from './checkout-fingerprint';
import { CustomersService } from '../customers/customers.service';
import { markCheckoutPrewriteRejection } from './checkout-prewrite';
import { PrinterService } from '../printer/printer.service';
import { safeDeliveryMap } from '../common/delivery-map';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import { ConfigService } from "@nestjs/config";
import { createHash, randomBytes } from "crypto";
import { nextOrderNumber } from "./order-number";
import { ClientSession, HydratedDocument, Model, Types } from "mongoose";
import {
  Category,
  Coupon,
  Customer,
  DeliveryCoverageType,
  DeliveryZone,
  Order,
  Payment,
  Product,
  Restaurant,
  RestaurantSettings,
  TableSession,
  TableEvent,
} from "../common/schemas";
import { applyTableTotals, billableSubtotal, nonBillableStatuses } from '../common/table-totals';
import { canAcceptOrdersNow } from "../restaurants/business-hours";
import { OrdersGateway } from "./orders.gateway";
import { MENU_FLOW_ORDER_SERVICE_FEE_CENTS } from "../billing/billing-rules";
import { zonedDateRange, type ZonedRange } from "../common/date-range";
import { RappidexIntegrationService } from "../integrations/rappidex.service";
import { applyAddonPricing } from "./addon-pricing";
import { NotificationsService } from "../notifications/notifications.service";
import { DevelopmentFeeService } from "../development-fee/development-fee.service";

export type CheckoutItem = {
  productId: string;
  quantity: number;
  addons?: Array<{ groupId: string; addonId: string }>;
  addonNames?: string[];
  observation?: string;
};
type CheckoutPricingInput = {
  fulfillment: "DELIVERY" | "PICKUP";
  paymentMethod?: string;
  deliveryZoneId?: string;
  address?: Record<string, string>;
  couponCode?: string;
  items: CheckoutItem[];
};
type CheckoutSource = 'WEB' | 'AI' | 'POS';
export type CheckoutInput = CheckoutPricingInput & {
  customerName: string;
  phone: string;
  paymentMethod: string;
  needsChange?: boolean;
  changeForCents?: number;
  aiSuggestedProductId?: string; // Internal attribution only; never used to compute price.
  confirmedPricing?: { developmentFeeCents: number; totalCents: number };
};
export type TableOrderInput = {
  tableId: string;
  tableSessionId: string;
  waiterId?: string;
  tableName: string;
  items: CheckoutItem[];
};
type TableQrCheckout = {
  session: ClientSession;
  idempotencyKey: string;
  requiresApproval: boolean;
  confirmedSubtotalCents?: number;
  fingerprint?: string;
  customerId?: string;
};
export const transitions: Record<string, string[]> = {
  PENDING: ["ACCEPTED", "REJECTED", "CANCELLED"],
  PENDING_TABLE_APPROVAL: ["CANCELLED"],
  ACCEPTED: ["PREPARING", "CANCELLED"],
  PREPARING: ["READY", "CANCELLED"],
  READY: ["DELIVERED_TO_TABLE", "OUT_FOR_DELIVERY", "COMPLETED", "CANCELLED"],
  DELIVERED_TO_TABLE: ["COMPLETED", "CANCELLED"],
  OUT_FOR_DELIVERY: ["COMPLETED", "CANCELLED"],
  COMPLETED: [],
  REJECTED: [],
  CANCELLED: [],
};
export const orderGroups: Record<string, string[]> = {
  pending: ["PENDING"],
  in_progress: ["ACCEPTED", "PREPARING", "READY", "DELIVERED_TO_TABLE", "OUT_FOR_DELIVERY"],
  completed: ["COMPLETED"],
  cancelled: ["REJECTED", "CANCELLED"],
};
const cents = (modern: number | undefined, legacy: number | undefined) =>
  modern ?? Math.round((legacy ?? 0) * 100);
export function expectedChangeCents(
  paymentMethod: string,
  needsChange: boolean | undefined,
  changeForCents: number | undefined,
  totalCents: number,
) {
  if (paymentMethod !== "CASH") {
    if (needsChange || changeForCents !== undefined)
      throw new BadRequestException(
        "Troco só está disponível para pagamento em dinheiro.",
      );
    return undefined;
  }
  if (!needsChange) return undefined;
  if (!Number.isSafeInteger(changeForCents) || changeForCents! < totalCents)
    throw new BadRequestException(
      "O valor para troco não pode ser menor que o total do pedido.",
    );
  return changeForCents! - totalCents;
}

export function calculateOrderTotalCents(
  subtotalCents: number,
  deliveryFeeCents: number,
  discountCents: number,
  customerServiceFeeCents: number,
  developmentFeeCents = 0,
) {
  return (
    subtotalCents -
    discountCents +
    deliveryFeeCents +
    customerServiceFeeCents +
    developmentFeeCents
  );
}

export function deliveryAddressSnapshot(
  address: Record<string, string>,
  restaurant: { city?: string; state?: string },
) {
  const clean = (field: string, max: number) =>
    String(address[field] ?? "")
      .trim()
      .slice(0, max);
  return {
    zipCode: clean("zipCode", 10),
    street: clean("street", 160),
    number: clean("number", 30),
    neighborhood: clean("neighborhood", 100),
    complement: clean("complement", 160),
    city: String(restaurant.city ?? "").trim(),
    state: String(restaurant.state ?? "")
      .trim()
      .toUpperCase(),
    reference: clean("reference", 160),
    ...(safeDeliveryMap(address.mapUrl) ? { mapUrl: safeDeliveryMap(address.mapUrl)! } : {}),
  };
}

export function zoneMatchesNeighborhood(
  zone: { coverageType?: string; name: string },
  neighborhood: string,
) {
  return (
    zone.coverageType === DeliveryCoverageType.ALL ||
    (zone.coverageType !== DeliveryCoverageType.ALL &&
      zone.name.localeCompare(neighborhood, "pt-BR", {
        sensitivity: "base",
      }) === 0)
  );
}

export function deliveryFeeForZone(
  zone: {
    coverageType?: string;
    name: string;
    fee?: number;
    feeCents?: number;
  },
  neighborhood: string,
) {
  return zoneMatchesNeighborhood(zone, neighborhood)
    ? cents(zone.feeCents, zone.fee)
    : undefined;
}

export function addressBelongsToRestaurant(
  address: Record<string, string>,
  restaurant: { city?: string; state?: string },
) {
  const city = typeof address.city === "string" ? address.city.trim() : "";
  const state =
    typeof address.state === "string" ? address.state.trim().toUpperCase() : "";
  return (
    (!city ||
      city.localeCompare(restaurant.city ?? "", "pt-BR", {
        sensitivity: "base",
      }) === 0) &&
    (!state || state === restaurant.state?.trim().toUpperCase())
  );
}

class CheckoutCouponUnavailableException extends BadRequestException {}

@Injectable()
export class OrdersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OrdersService.name);
  private checkoutNoticeTimer?: NodeJS.Timeout;
  constructor(
    @InjectModel(Order.name) private readonly orders: Model<Order>,
    @InjectModel(Product.name) private readonly products: Model<Product>,
    @InjectModel(Category.name) private readonly categories: Model<Category>,
    @InjectModel(Customer.name) private readonly customers: Model<Customer>,
    @InjectModel(DeliveryZone.name) private readonly zones: Model<DeliveryZone>,
    @InjectModel(Restaurant.name)
    private readonly restaurants: Model<Restaurant>,
    @InjectModel(RestaurantSettings.name)
    private readonly settings: Model<RestaurantSettings>,
    @InjectModel(Coupon.name) private readonly coupons: Model<Coupon>,
    @InjectModel(Payment.name) private readonly payments: Model<Payment>,
    private readonly gateway: OrdersGateway,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
    @Optional()
    @Inject(RappidexIntegrationService)
    private readonly rappidex: RappidexIntegrationService | undefined,
    private readonly developmentFee: DevelopmentFeeService,
    @Optional() private readonly printer: PrinterService | undefined,
    private readonly customerAccounts: CustomersService,
  ) {}

  async quote(restaurantId: string, input: CheckoutPricingInput, source: CheckoutSource = 'WEB') {
    const rid = this.objectId(restaurantId, "Estabelecimento não encontrado.", true);
    return (await this.priceCheckout(rid, input, source)).pricing;
  }

  private async priceCheckout(rid: Types.ObjectId, input: CheckoutPricingInput, source: CheckoutSource) {
    const [restaurant, settings] = await Promise.all([
      this.restaurants.findById(rid).lean(),
      this.settings.findOne({ restaurantId: rid }).lean(),
    ]);
    if (!restaurant || restaurant.blocked)
      throw new NotFoundException("Estabelecimento não encontrado.");
    const availability = canAcceptOrdersNow({
      blocked: restaurant.blocked,
      acceptingOrders: restaurant.open,
      openingHours: settings?.openingHours ?? [],
      timezone: restaurant.timezone,
    });
    if (!availability.canAcceptOrdersNow)
      throw new BadRequestException(
        "Este estabelecimento não está recebendo pedidos agora.",
      );
    if (input.fulfillment === "PICKUP" && settings?.pickupEnabled === false)
      throw new BadRequestException("Retirada no local não está disponível.");
    if (input.fulfillment === "DELIVERY" && !settings?.deliveryEnabled)
      throw new BadRequestException("Entrega não está disponível.");
    if (
      input.paymentMethod !== undefined && !(await this.payments.exists({
        restaurantId: rid,
        method: input.paymentMethod,
        active: true,
      }))
    )
      throw new BadRequestException("Forma de pagamento indisponível.");
    let neighborhood: string | undefined;
    if (input.fulfillment === "DELIVERY") {
      if (!restaurant.city?.trim() || !restaurant.state?.trim())
        throw new BadRequestException(
          "A cidade e a UF do estabelecimento precisam estar configuradas para entrega.",
        );
      if (input.address) {
        const value = input.address.neighborhood;
        if (typeof value !== "string" || !value.trim() || value.trim().length > 100)
          throw new BadRequestException("Informe um bairro válido para a entrega.");
        if (!addressBelongsToRestaurant(input.address, restaurant))
          throw new BadRequestException(
            `Este estabelecimento realiza entregas somente em ${restaurant.city} - ${restaurant.state.toUpperCase()}.`,
          );
        neighborhood = value.trim();
      } else if (!input.deliveryZoneId) {
        throw new BadRequestException("Informe o bairro ou selecione uma região de entrega.");
      }
    }

    const productIds = input.items.map(({ productId }) => productId);
    if (
      !input.items.length ||
      productIds.some((id) => !Types.ObjectId.isValid(id))
    )
      throw new BadRequestException("Pedido sem produtos válidos.");
    const products = await this.products
      .find({
        _id: { $in: productIds },
        restaurantId: rid,
        available: true,
        archivedAt: { $exists: false },
      })
      .lean();
    if (products.length !== new Set(productIds).size)
      throw new BadRequestException("Um ou mais produtos estão indisponíveis.");
    const categoryIds = [
      ...new Set(products.map((p) => p.categoryId.toString())),
    ].map((id) => new Types.ObjectId(id));
    if (
      (await this.categories.countDocuments({
        _id: { $in: categoryIds },
        restaurantId: rid,
        archivedAt: { $exists: false },
        active: true,
      })) !== categoryIds.length
    )
      throw new BadRequestException(
        "Um produto pertence a uma categoria indisponível.",
      );
    const productById = new Map(
      products.map((product) => [product._id.toString(), product]),
    );
    const items = input.items.map((item) => {
      const product = productById.get(item.productId);
      if (!product || !Number.isInteger(item.quantity) || item.quantity < 1)
        throw new BadRequestException("Item inválido.");
      const selections =
        item.addons ?? this.legacySelections(product, item.addonNames ?? []);
      const unique = new Set(
        selections.map(
          (selection) => `${selection.groupId}:${selection.addonId}`,
        ),
      );
      if (unique.size !== selections.length)
        throw new BadRequestException(
          "Um adicional só pode ser selecionado uma vez.",
        );
      const selected = selections.map((selection) => {
        const group = product.addonGroups.find(
          (candidate: any) => candidate._id?.toString() === selection.groupId,
        );
        const addon = group?.addons.find(
          (candidate: any) => candidate._id?.toString() === selection.addonId,
        );
        if (!group || !addon)
          throw new BadRequestException(
            "Adicional inválido ou desatualizado. Atualize o cardápio.",
          );
        const priceCents = cents(addon.priceCents, addon.price);
        return {
          groupId: group._id.toString(),
          addonId: addon._id.toString(),
          groupName: group.name,
          name: addon.name,
          price: priceCents / 100,
          priceCents,
        };
      });
      for (const group of product.addonGroups as any[]) {
        const count = selected.filter(
          (addon) => addon.groupId === group._id.toString(),
        ).length;
        const minimum = group.required
          ? Math.max(1, group.min ?? 1)
          : (group.min ?? 0);
        if (count < minimum || count > (group.max ?? 1))
          throw new BadRequestException(
            `Seleção inválida no grupo ${group.name}.`,
          );
      }
      const pricedAddons = applyAddonPricing(product.addonGroups as any[], selected);
      const unitPriceCents = cents(
        product.promotionalPriceCents,
        product.promotionalPrice ?? product.price,
      );
      return {
        productId: product._id,
        productName: product.name,
        unitPrice: unitPriceCents / 100,
        unitPriceCents,
        quantity: item.quantity,
        addons: pricedAddons,
        observation: item.observation?.trim(),
      };
    });
    const subtotalCents = items.reduce(
      (sum, item) =>
        sum +
        item.quantity *
          (item.unitPriceCents +
            item.addons.reduce((n, addon) => n + addon.priceCents, 0)),
      0,
    );
    const minimumOrderCents = cents(
      settings?.minimumOrderCents,
      settings?.minimumOrder,
    );
    if (subtotalCents < minimumOrderCents)
      throw new BadRequestException(
        `O pedido mínimo é ${(minimumOrderCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}.`,
      );
    let deliveryFeeCents = 0;
    if (input.fulfillment === "DELIVERY") {
      const neighborhoodPattern = new RegExp(`^${escapeRegex(neighborhood ?? "")}$`, "i");
      const zone = input.deliveryZoneId
        ? await this.zones
            .findOne({
              _id: input.deliveryZoneId,
              restaurantId: rid,
              active: true,
            })
            .lean()
        : await this.zones
            .findOne({
              restaurantId: rid,
              active: true,
              $or: [
                { coverageType: DeliveryCoverageType.ALL },
                {
                  coverageType: DeliveryCoverageType.SPECIFIC,
                  name: neighborhoodPattern,
                },
                {
                  coverageType: { $exists: false },
                  name: neighborhoodPattern,
                },
              ],
            })
            .lean();
      if (!zone)
        throw new BadRequestException(
          "Este endereço está fora da área de entrega deste estabelecimento.",
        );
      if (neighborhood !== undefined && !zoneMatchesNeighborhood(zone, neighborhood))
        throw new BadRequestException(
          "A região selecionada não corresponde ao bairro informado.",
        );
      deliveryFeeCents = cents(zone.feeCents, zone.fee);
    }
    let discountCents = 0;
    let couponId: Types.ObjectId | undefined;
    if (input.couponCode) {
      const coupon = await this.validCoupon(
        rid,
        input.couponCode,
        subtotalCents,
      );
      discountCents =
        coupon.type === "PERCENTAGE"
          ? Math.round((subtotalCents * coupon.value) / 100)
          : Math.round(coupon.value * 100);
      discountCents = Math.min(discountCents, subtotalCents);
      couponId = coupon._id;
    }
    const customerServiceFeeCents = MENU_FLOW_ORDER_SERVICE_FEE_CENTS;
    const developmentFeeCents = await this.developmentFee.getOrderFeeCents(rid, source);
    const totalCents = calculateOrderTotalCents(
      subtotalCents,
      deliveryFeeCents,
      discountCents,
      customerServiceFeeCents,
      developmentFeeCents,
    );

    const pricing = { subtotalCents, deliveryFeeCents, discountCents, customerServiceFeeCents, developmentFeeCents, totalCents };
    if (Object.values(pricing).some(amount => !Number.isSafeInteger(amount) || amount < 0))
      throw new BadRequestException("Não foi possível calcular um total válido para este pedido.");
    return { restaurant, items, couponId, pricing };
  }

  onModuleInit() {
    this.checkoutNoticeTimer = setInterval(() => {
      void this.flushCheckoutNotices().catch(error => this.logger.warn(`Falha na fila de avisos de pedidos: ${error instanceof Error ? error.name : 'erro'}`));
    }, 15_000);
    this.checkoutNoticeTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.checkoutNoticeTimer) clearInterval(this.checkoutNoticeTimer);
  }

  async create(
    restaurantId: string,
    input: CheckoutInput,
    customerId?: string,
    idempotencyKey?: string,
    source: CheckoutSource = 'WEB',
  ) {
    const rid = this.objectId(restaurantId, "Estabelecimento não encontrado.", true);
    const authenticatedCustomerId = customerId ? this.objectId(customerId, "Cliente autenticado inválido.") : undefined;
    // Older clients submitted neither a key nor a price snapshot. Coalesce
    // identical retries for two minutes, scoped to one account and store.
    // Anchor each new attempt to the previous order instead of a clock bucket
    // so simultaneous first writes race on the same unique index.
    if (source === 'WEB' && authenticatedCustomerId && !idempotencyKey && !input.confirmedPricing) {
      const digest = checkoutFingerprint(input, source);
      const last = await this.orders.findOne({
        restaurantId: rid, customerId: authenticatedCustomerId, checkoutSource: source,
        checkoutRequestFingerprint: digest, idempotencyKey: /^legacy-web:/,
      }).select('idempotencyKey createdAt').sort({ createdAt: -1 }).lean<{ _id: Types.ObjectId; createdAt: Date; idempotencyKey: string }>();
      idempotencyKey = last && last.createdAt.getTime() > Date.now() - 120_000
        ? last.idempotencyKey
        : 'legacy-web:' + createHash('sha256').update([rid, authenticatedCustomerId, digest, last?._id].join(':')).digest('hex');
    }
    const retryFilter = idempotencyKey ? {
      restaurantId: rid,
      idempotencyKey,
      customerId: authenticatedCustomerId ? { $in: [authenticatedCustomerId, authenticatedCustomerId.toHexString()] } : null,
    } : undefined;
    const fingerprint = idempotencyKey ? checkoutFingerprint(input, source) : undefined;
    if (retryFilter) {
      const existing = await this.orders.findOne(retryFilter).select('+checkoutRequestFingerprint').lean();
      if (existing) {
        this.assertCheckoutRetry(existing, input, source);
        const restaurant = await this.restaurants.findById(rid).lean();
        if (!restaurant) throw new NotFoundException("Estabelecimento não encontrado.");
        this.queueCheckoutNotice(existing._id, restaurant.tradeName || restaurant.name);
        return this.checkoutResponse(existing, restaurant);
      }
    }
    if (!input.customerName?.trim() || !input.phone?.trim())
      throw markCheckoutPrewriteRejection(new BadRequestException("Nome e telefone são obrigatórios."));
    if (input.fulfillment === "DELIVERY") {
      try { this.validateAddress(input.address, source); } catch (error) {
        if (error instanceof BadRequestException) markCheckoutPrewriteRejection(error);
        throw error;
      }
    }

    try {
      const { restaurant, items, couponId, pricing } = await this.priceCheckout(rid, input, source).catch((error: unknown) => {
        if (error instanceof BadRequestException || error instanceof NotFoundException || error instanceof ConflictException) markCheckoutPrewriteRejection(error);
        throw error;
      });
      const { subtotalCents, deliveryFeeCents, discountCents, customerServiceFeeCents, developmentFeeCents, totalCents } = pricing;
      const confirmation = input.confirmedPricing;
      if (confirmation ? confirmation.developmentFeeCents !== developmentFeeCents || confirmation.totalCents !== totalCents : developmentFeeCents > 0)
        throw markCheckoutPrewriteRejection(new ConflictException({
          code: "CHECKOUT_QUOTE_CHANGED",
          message: "Revise o resumo atualizado e confirme o pedido novamente.",
          quote: pricing,
        }));

      // Keep the existing 409 quote review for older clients, but require a
      // stable key before an authenticated web checkout can commit anything.
      if (source === "WEB" && authenticatedCustomerId && !idempotencyKey?.trim())
        throw markCheckoutPrewriteRejection(new BadRequestException("Chave de confirmação inválida."));

      const deliveryAddress = input.fulfillment === "DELIVERY" ? deliveryAddressSnapshot(input.address!, restaurant) : undefined;
      const customerAddress = deliveryAddress && Object.fromEntries(Object.entries(deliveryAddress).filter(([key]) => key !== "mapUrl"));
      const needsChange =
        input.paymentMethod === "CASH" && Boolean(input.needsChange);
      const calculatedChangeCents = expectedChangeCents(
        input.paymentMethod,
        input.needsChange,
        input.changeForCents,
        totalCents,
      );
      const publicToken = randomBytes(32).toString("base64url");
      // customerId links "Meus pedidos" to the authenticated User CUSTOMER.
      // The restaurant-scoped Customer document below remains CRM data and must not replace it.
      let order;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          const values = {
            restaurantId: rid,
            ...(authenticatedCustomerId ? { customerId: authenticatedCustomerId } : {}),
            idempotencyKey,
            ...(fingerprint ? { checkoutRequestFingerprint: fingerprint } : {}),
            publicToken,
            orderNumber: await this.newOrderNumber(),
            customerName: input.customerName.trim(),
            phone: input.phone.trim(),
            fulfillment: input.fulfillment,
            address: deliveryAddress,
            paymentMethod: input.paymentMethod,
            needsChange,
            changeForCents: needsChange ? input.changeForCents : undefined,
            changeFor: needsChange ? input.changeForCents! / 100 : undefined,
            expectedChangeCents: calculatedChangeCents,
            items,
            subtotal: subtotalCents / 100,
            subtotalCents,
            deliveryFee: deliveryFeeCents / 100,
            deliveryFeeCents,
            customerServiceFeeCents,
            developmentFeeCents,
            checkoutSource: source,
            ...(source==='AI'&&input.aiSuggestedProductId&&items.some(item=>String(item.productId)===input.aiSuggestedProductId)?{aiSuggestedProductId:input.aiSuggestedProductId}:{}),
            discount: discountCents / 100,
            discountCents,
            total: totalCents / 100,
            totalCents,
            // A entrega só é enviada para a Rappidex depois que o lojista aceita o pedido.
            rappidexSyncRequested: false,
            rappidexSyncStatus:
              input.fulfillment === "DELIVERY" ? "WAITING_ACCEPTANCE" : undefined,
            rappidexSyncAttempts: 0,
            rappidexReleaseRequested: false,
            rappidexCancelRequested: false,
            status: "PENDING",
            checkoutNoticePending: true,
            statusHistory: [
              {
                status: "PENDING",
                changedAt: new Date(),
                ...(authenticatedCustomerId
                  ? { changedBy: authenticatedCustomerId }
                  : {}),
              },
            ],
          };
          order = await this.orders.db.transaction(async (session) => {
            const [created] = await this.orders.create([values], { session });
            if (couponId) await this.consumeCoupon(couponId, session);
            await this.customers.findOneAndUpdate(
              { restaurantId: rid, phone: input.phone.trim() },
              {
                $set: { name: input.customerName.trim() },
                $max: { lastOrderAt: new Date() },
                ...(customerAddress ? { $addToSet: { addresses: customerAddress } } : {}),
                $inc: { orderCount: 1, totalSpent: totalCents / 100 },
              },
              { upsert: true, session },
            );
            if (source === 'WEB' && authenticatedCustomerId && customerAddress)
              await this.customerAccounts.saveCheckoutAddress(authenticatedCustomerId.toHexString(), customerAddress, session);
            return created;
          });
          break;
        } catch (error) {
          const mongo = error as { code?: number; keyPattern?: Record<string, number> };
          if (mongo.code !== 11000 || attempt === 4 ||
              !(mongo.keyPattern?.orderNumber === 1 || (mongo.keyPattern?.restaurantId === 1 && mongo.keyPattern?.phone === 1)))
            throw error;
        }
      }
      if (!order)
        throw new ConflictException(
          "Não foi possível gerar um código único para o pedido.",
        );
      this.queueCheckoutNotice(order._id, restaurant.tradeName || restaurant.name);
      const { checkoutNoticePending, ...snapshot } = order.toObject();
      return this.checkoutResponse(snapshot, restaurant);
    } catch (error) {
      const mongoError = error as { code?: number; keyPattern?: Record<string, number> };
      if (retryFilter && (mongoError.code === 11000 || error instanceof CheckoutCouponUnavailableException)) {
        const existing = await this.orders.findOne(retryFilter).select('+checkoutRequestFingerprint').lean();
        if (existing) {
          this.assertCheckoutRetry(existing, input, source);
          const restaurant = await this.restaurants.findById(rid).lean();
          if (!restaurant) throw new NotFoundException("Estabelecimento não encontrado.");
          this.queueCheckoutNotice(existing._id, restaurant.tradeName || restaurant.name);
          return this.checkoutResponse(existing, restaurant);
        }
        if (mongoError.keyPattern?.idempotencyKey === 1)
          throw new ConflictException({ code: 'CHECKOUT_KEY_CONFLICT', message: 'Esta chave já está associada a uma confirmação anterior. Verifique se o pedido foi registrado antes de iniciar outro.' });
      }
      throw error;
    }
  }

  private queueCheckoutNotice(orderId: Types.ObjectId, restaurantName: string) {
    void this.dispatchCheckoutNotice(orderId, restaurantName).catch(error =>
      this.logger.warn(`Aviso do pedido ${orderId} pendente de nova tentativa: ${error instanceof Error ? error.name : 'erro'}`),
    );
  }

  private async flushCheckoutNotices() {
    const pending = await this.orders.find({
      checkoutNoticePending: true,
      $or: [{ checkoutNoticeNextAttemptAt: null }, { checkoutNoticeNextAttemptAt: { $lte: new Date() } }],
    }).select('_id').sort({ checkoutNoticeNextAttemptAt: 1, createdAt: 1 }).limit(20).lean();
    await Promise.allSettled(pending.map(order => this.dispatchCheckoutNotice(order._id)));
  }

  private async dispatchCheckoutNotice(orderId: Types.ObjectId, restaurantName?: string) {
    const now = new Date();
    const retryAt = new Date(now.getTime() + 60_000);
    const order = await this.orders.findOneAndUpdate(
      {
        _id: orderId,
        checkoutNoticePending: true,
        $or: [{ checkoutNoticeNextAttemptAt: null }, { checkoutNoticeNextAttemptAt: { $lte: now } }],
      },
      { $set: { checkoutNoticeNextAttemptAt: retryAt } },
      { new: true, timestamps: false },
    ).select('+checkoutNoticePublishedAt').lean();
    if (!order) return;
    if (order.status === 'PENDING') {
      if (!restaurantName) {
        const restaurant = await this.restaurants.findById(order.restaurantId).select('name tradeName').lean();
        restaurantName = restaurant?.tradeName || restaurant?.name || 'Menu Flow';
      }
      if (!order.checkoutNoticePublishedAt) {
        const { checkoutNoticePublishedAt, ...snapshot } = order;
        this.gateway.publishNewOrder(String(order.restaurantId), { ...snapshot, restaurantName });
        await this.orders.updateOne(
          { _id: orderId, checkoutNoticeNextAttemptAt: retryAt },
          { $set: { checkoutNoticePublishedAt: now } },
          { timestamps: false },
        );
      }
      await this.notifications.notifyNewOrder({
        restaurantId: String(order.restaurantId),
        restaurantName,
        orderNumber: order.orderNumber,
        totalCents: order.totalCents,
        fulfillment: order.fulfillment,
        deliveryKey: String(order._id),
      });
    }
    await this.orders.updateOne(
      { _id: orderId, checkoutNoticeNextAttemptAt: retryAt },
      { $unset: { checkoutNoticePending: 1, checkoutNoticeNextAttemptAt: 1, checkoutNoticePublishedAt: 1 } },
      { timestamps: false },
    );
  }

  async createTableOrder(restaurantId: string, input: TableOrderInput, actorId?: string, qr?: TableQrCheckout) {
    const rid = this.objectId(restaurantId, "Estabelecimento inválido.");
    const tableId = this.objectId(input.tableId, "Mesa inválida.");
    const tableSessionId = this.objectId(input.tableSessionId, "Comanda inválida.");
    const actor = actorId ? this.objectId(actorId, "Responsável inválido.") : undefined;
    const customer = qr?.customerId ? this.objectId(qr.customerId, "Cliente autenticado inválido.") : undefined;
    const waiter = input.waiterId ? this.objectId(input.waiterId, "Garçom inválido.") : actor;
    const restaurantQuery = this.restaurants.findById(rid);
    if (qr) restaurantQuery.session(qr.session);
    const restaurant = await restaurantQuery.lean();
    if (!restaurant || restaurant.blocked) throw new NotFoundException("Estabelecimento não encontrado.");
    const items = await this.priceItemsForRestaurant(rid, input.items, qr?.session);
    const subtotalCents = items.reduce(
      (sum, item) => sum + item.quantity * (item.unitPriceCents + item.addons.reduce((n, addon) => n + addon.priceCents, 0)),
      0,
    );
    if (!Number.isSafeInteger(subtotalCents) || subtotalCents < 0)
      throw new BadRequestException("Não foi possível calcular o total do pedido.");
    if (qr?.confirmedSubtotalCents !== undefined && qr.confirmedSubtotalCents !== subtotalCents)
      throw new ConflictException("Os preços mudaram. Atualize o cardápio e confira o carrinho.");
    const productionSectors = [...new Set(items.map((item: any) => item.productionSector).filter((sector: string) => sector === 'KITCHEN' || sector === 'BAR'))] as Array<'KITCHEN' | 'BAR'>;
    const hasProduction = productionSectors.length > 0;
    const orderStatus = qr?.requiresApproval ? "PENDING_TABLE_APPROVAL" : hasProduction ? "PREPARING" : "READY";
    let order;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const values = {
          restaurantId: rid,
          ...(customer ? { customerId: customer } : {}),
          orderNumber: await this.newOrderNumber(),
          publicToken: randomBytes(32).toString("base64url"),
          customerName: input.tableName,
          phone: "SALAO",
          fulfillment: "TABLE",
          tableId,
          tableSessionId,
          ...(qr ? { idempotencyKey: qr.idempotencyKey } : {}),
          ...(qr?.fingerprint ? { tableRequestFingerprint: qr.fingerprint } : {}),
          waiterId: waiter,
          paymentMethod: "TABLE",
          needsChange: false,
          items,
          productionStates: qr?.requiresApproval ? [] : productionSectors.map((sector) => ({ sector, status: 'PREPARING' as const })),
          subtotal: subtotalCents / 100,
          subtotalCents,
          deliveryFee: 0,
          deliveryFeeCents: 0,
          customerServiceFeeCents: 0,
          developmentFeeCents: 0,
          discount: 0,
          discountCents: 0,
          total: subtotalCents / 100,
          totalCents: subtotalCents,
          rappidexSyncRequested: false,
          rappidexSyncAttempts: 0,
          rappidexReleaseRequested: false,
          rappidexCancelRequested: false,
          status: orderStatus,
          ...(orderStatus === 'PREPARING' ? { printerAutoPending: true } : {}),
          preparingAt: orderStatus === "PREPARING" ? new Date() : undefined,
          readyAt: orderStatus === "READY" ? new Date() : undefined,
          statusHistory: [{ status: orderStatus, changedAt: new Date(), ...((actor || customer) ? { changedBy: actor || customer } : {}) }],
        };
        if (qr) [order] = await this.orders.create([values], { session: qr.session });
        else order = await this.orders.create(values);
        break;
      } catch (error) {
        if (qr || (error as any).code !== 11000 || (error as any).keyPattern?.orderNumber !== 1 || attempt === 4) throw error;
      }
    }
    if (!order) throw new ConflictException("Não foi possível gerar um código único para o pedido.");
    if (!qr) this.announceTableOrder(rid.toHexString(), restaurant.tradeName || restaurant.name, order.toJSON());
    return order.toObject();
  }

  announceTableOrder(restaurantId: string, restaurantName: string, order: Order) {
    this.gateway.publishNewOrder(restaurantId, { ...order, restaurantName });
    void this.notifications.notifyNewOrder({
      restaurantId,
      restaurantName,
      orderNumber: order.orderNumber,
      totalCents: order.totalCents,
      fulfillment: order.fulfillment,
    }).catch(() => undefined);
  }

  publishTableOrderUpdate(restaurantId: string, order: Order) {
    this.gateway.publishOrderUpdated(restaurantId, order.customerId?.toString(), order);
  }

  async list(restaurantId: string) {
    const rid = this.objectId(restaurantId, "Estabelecimento inválido.");
    const terminal = ['COMPLETED', 'REJECTED', 'CANCELLED'];
    const [active, recentHistory] = await Promise.all([
      this.orders.find({ restaurantId: rid, status: { $nin: terminal } }).sort({ createdAt: -1, _id: -1 }).lean(),
      this.orders.find({ restaurantId: rid, status: { $in: terminal } }).sort({ createdAt: -1, _id: -1 }).limit(200).lean(),
    ]);
    // Preserve the legacy array contract and prioritize the complete operational queue.
    const activeIds = new Set(active.map(order => String(order._id)));
    return [...active, ...recentHistory.filter(order => !activeIds.has(String(order._id)))];
  }
  async listEmployeeGrouped(restaurantId: string, group: string, page = 1, limit = 25) {
    return this.listGrouped(restaurantId, group, page, limit);
  }
  async listGrouped(restaurantId: string, group: string, requestedPage = 1, requestedLimit = 10, startDate?: string, endDate?: string) {
    const rid = this.objectId(restaurantId, "Estabelecimento inválido.");
    const page = Math.max(1, requestedPage);
    const limit = Math.min(50, Math.max(1, requestedLimit));
    const statuses = orderGroups[group];
    if (!statuses) throw new BadRequestException("Grupo de pedidos inválido.");
    const range = await this.restaurantRange(rid, startDate, endDate);
    const base = { restaurantId: rid };
    const filter = this.groupFilter(base, group, range);
    const [items, total, pending, inProgress, completed, cancelled] = await Promise.all([
      this.orders.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.orders.countDocuments(filter),
      this.orders.countDocuments(this.groupFilter(base, 'pending', range)),
      this.orders.countDocuments(this.groupFilter(base, 'in_progress', range)),
      this.orders.countDocuments(this.groupFilter(base, 'completed', range)),
      this.orders.countDocuments(this.groupFilter(base, 'cancelled', range)),
    ]);
    return { items, page, limit, total, hasMore: page * limit < total, counts: { pending, inProgress, completed, cancelled } };
  }

  async listAdminGrouped(group: string, requestedPage = 1, requestedLimit = 10, startDate?: string, endDate?: string, city?: string, state?: string) {
    const page = Math.max(1, requestedPage);
    const limit = Math.min(50, Math.max(1, requestedLimit));
    if (!orderGroups[group]) throw new BadRequestException("Grupo de pedidos inválido.");
    this.assertCompleteRange(startDate, endDate);
    const restaurantQuery: Record<string, unknown> = { blocked: false };
    if (city?.trim()) restaurantQuery.city = city.trim();
    if (state?.trim()) restaurantQuery.state = state.trim().toUpperCase();
    const restaurants = await this.restaurants.find(restaurantQuery).select('_id timezone').lean();
    if (!restaurants.length) return { items: [], page, limit, total: 0, hasMore: false, counts: { pending: 0, inProgress: 0, completed: 0, cancelled: 0 } };
    const rangeByTimezone = new Map<string, ZonedRange>();
    if (startDate && endDate) {
      for (const restaurant of restaurants) {
        const timezone = restaurant.timezone || 'America/Sao_Paulo';
        if (!rangeByTimezone.has(timezone)) rangeByTimezone.set(timezone, zonedDateRange(startDate, endDate, timezone));
      }
    }
    const filterFor = (targetGroup: string) => this.adminGroupFilter(restaurants, targetGroup, rangeByTimezone);
    const filter = filterFor(group);
    const [items, total, pending, inProgress, completed, cancelled] = await Promise.all([
      this.orders.find(filter).populate('restaurantId', 'name tradeName city state blocked').sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.orders.countDocuments(filter),
      this.orders.countDocuments(filterFor('pending')),
      this.orders.countDocuments(filterFor('in_progress')),
      this.orders.countDocuments(filterFor('completed')),
      this.orders.countDocuments(filterFor('cancelled')),
    ]);
    return { items, page, limit, total, hasMore: page * limit < total, counts: { pending, inProgress, completed, cancelled } };
  }
  private assertCompleteRange(startDate?: string, endDate?: string) {
    if (Boolean(startDate) !== Boolean(endDate)) throw new BadRequestException("Informe a data inicial e a data final.");
  }

  private async restaurantRange(restaurantId: Types.ObjectId, startDate?: string, endDate?: string) {
    this.assertCompleteRange(startDate, endDate);
    if (!startDate || !endDate) return undefined;
    const restaurant = await this.restaurants.findById(restaurantId).select('timezone').lean();
    if (!restaurant) throw new NotFoundException("Estabelecimento não encontrado.");
    return zonedDateRange(startDate, endDate, restaurant.timezone || 'America/Sao_Paulo');
  }

  private groupFilter(base: Record<string, unknown>, group: string, range?: ZonedRange): Record<string, unknown> {
    const statuses = orderGroups[group];
    if (!statuses) throw new BadRequestException("Grupo de pedidos inválido.");
    if (!range || group === 'pending' || group === 'in_progress') return { ...base, status: { $in: statuses } };
    if (group === 'completed') return { ...base, status: 'COMPLETED', completedAt: { $gte: range.start, $lte: range.end } };
    return { ...base, $or: [
      { status: 'REJECTED', rejectedAt: { $gte: range.start, $lte: range.end } },
      { status: 'CANCELLED', cancelledAt: { $gte: range.start, $lte: range.end } },
    ] };
  }

  private adminGroupFilter(
    restaurants: Array<{ _id: Types.ObjectId; timezone?: string }>,
    group: string,
    rangeByTimezone: Map<string, ZonedRange>,
  ): Record<string, unknown> {
    const statuses = orderGroups[group];
    if (!statuses) throw new BadRequestException("Grupo de pedidos inválido.");
    const ids = restaurants.map((restaurant) => restaurant._id);
    if (!rangeByTimezone.size || group === 'pending' || group === 'in_progress') return { restaurantId: { $in: ids }, status: { $in: statuses } };
    const byTimezone = new Map<string, Types.ObjectId[]>();
    for (const restaurant of restaurants) {
      const timezone = restaurant.timezone || 'America/Sao_Paulo';
      const list = byTimezone.get(timezone) ?? [];
      list.push(restaurant._id);
      byTimezone.set(timezone, list);
    }
    const clauses: Record<string, unknown>[] = [];
    for (const [timezone, restaurantIds] of byTimezone) {
      const range = rangeByTimezone.get(timezone)!;
      if (group === 'completed') clauses.push({ restaurantId: { $in: restaurantIds }, status: 'COMPLETED', completedAt: { $gte: range.start, $lte: range.end } });
      else {
        clauses.push({ restaurantId: { $in: restaurantIds }, status: 'REJECTED', rejectedAt: { $gte: range.start, $lte: range.end } });
        clauses.push({ restaurantId: { $in: restaurantIds }, status: 'CANCELLED', cancelledAt: { $gte: range.start, $lte: range.end } });
      }
    }
    return { $or: clauses };
  }

  forCustomer(customerId: string) {
    const uid = this.objectId(customerId, "Cliente inválido.");
    return this.orders
      .find({ customerId: uid }).select("restaurantId orderNumber publicToken status createdAt total totalCents fulfillment courierStage items.productId items.productName items.quantity items.addons.name +deliveryCode")
      .populate("restaurantId", "name tradeName slug address mapUrl")
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
  }
  async publicOrder(orderNumber: string, token: string) {
    const order = await this.orders
      .findOne({ orderNumber, publicToken: token }).select([
        "restaurantId orderNumber createdAt fulfillment status statusHistory.status statusHistory.changedAt",
        "cancellationReason rejectionReason address paymentMethod needsChange changeForCents expectedChangeCents",
        "subtotalCents totalCents customerServiceFeeCents deliveryFeeCents developmentFeeCents discountCents",
        "items.productName items.quantity items.observation items.unitPrice items.unitPriceCents items.addons.name items.addons.priceCents",
        "rappidexStatus rappidexStatusLabel rappidexMotoboyName courierStage +deliveryCode",
      ].join(" "))
      .populate("restaurantId", "name tradeName slug address mapUrl")
      .lean();
    if (!order) throw new NotFoundException("Pedido não encontrado.");
    return order;
  }
  async updateStatusAsEmployee(restaurantId: string, id: string, status: string, actorId: string, reason?: string) {
    const rid = this.objectId(restaurantId, 'Pedido não encontrado.', true);
    const oid = this.objectId(id, 'Pedido não encontrado.', true);
    const order = await this.orders.findOne({ _id: oid, restaurantId: rid }).select('fulfillment').lean();
    if (!order) throw new NotFoundException('Pedido não encontrado.');
    if (order.fulfillment === 'TABLE') throw new ForbiddenException('Pedidos de mesa devem ser atualizados pelo módulo Mesas, respeitando as permissões do salão.');
    return this.updateStatus(restaurantId, id, status, actorId, reason);
  }

  // Also used by the general merchant orders endpoint: there must not be an
  // alternative cancellation path that bypasses the table/payment lock.
  async cancelTableOrder(restaurantId: string, id: string, actorId: string, reason?: string, sessionId?: string, terminalStatus: "CANCELLED" | "REJECTED" = "CANCELLED"): Promise<HydratedDocument<Order>> {
    const rid = this.objectId(restaurantId, 'Pedido não encontrado.', true);
    const oid = this.objectId(id, 'Pedido não encontrado.', true);
    const actor = this.objectId(actorId, 'Responsável inválido.');
    const sessions = this.orders.db.model<TableSession>(TableSession.name);
    const events = this.orders.db.model<TableEvent>(TableEvent.name);
    const cancelled = await this.orders.db.transaction(async (mongoSession) => {
      const original = await this.orders.findOne({ _id: oid, restaurantId: rid, fulfillment: 'TABLE', ...(sessionId ? { tableSessionId: this.objectId(sessionId, 'Comanda não encontrada.', true) } : {}) }).session(mongoSession);
      if (!original?.tableSessionId) throw new NotFoundException('Pedido de mesa não encontrado nesta comanda.');
      const fresh = await sessions.findOneAndUpdate({ _id: original.tableSessionId, restaurantId: rid, status: { $ne: 'CLOSED' } }, { $inc: { qrOrderVersion: 1 } }, { session: mongoSession, new: true });
      if (!fresh) throw new ConflictException('A comanda já está fechada.');
      if ((fresh.payments ?? []).some(payment => payment.amountCents > 0) || fresh.paidCents > 0)
        throw new ConflictException('Não é possível cancelar itens depois de registrar pagamentos nesta conta.');
      const order = await this.updateStatus(restaurantId, id, terminalStatus, actorId, reason, original.status, mongoSession);
      const orders = await this.orders.find({ restaurantId: rid, tableSessionId: fresh._id, status: { $nin: nonBillableStatuses } }).session(mongoSession).select('totalCents status').lean();
      applyTableTotals(fresh, billableSubtotal(orders));
      await fresh.save({ session: mongoSession });
      await events.create([{ restaurantId: rid, tableSessionId: fresh._id, tableId: order.tableId ?? fresh.primaryTableId, actorId: actor, action: 'ORDER_CANCELLED', metadata: { orderId: id, orderNumber: order.orderNumber, reason } }], { session: mongoSession });
      return order;
    });
    cancelled.$session(null);
    await this.announceStatusChange(rid, cancelled);
    return cancelled;
  }

  async updateStatus(
    restaurantId: string,
    id: string,
    status: string,
    actorId: string,
    reason?: string,
    expectedStatus?: string,
    mongoSession?: ClientSession,
    courierTransition = false,
  ): Promise<HydratedDocument<Order>> {
    const rid = this.objectId(restaurantId, "Pedido não encontrado.", true);
    const oid = this.objectId(id, "Pedido não encontrado.", true);
    const actor = this.objectId(
      actorId,
      "Responsável pela alteração inválido.",
    );
    const query = this.orders.findOne({ _id: oid, restaurantId: rid });
    const order = await (mongoSession ? query.session(mongoSession) : query);
    if (!order) throw new NotFoundException("Pedido não encontrado.");
    if (expectedStatus && order.status !== expectedStatus)
      throw new ConflictException("O pedido já foi atualizado. Entre em contato com o estabelecimento.");
    if (order.fulfillment === "TABLE" && (status === "CANCELLED" || status === "REJECTED") && !mongoSession)
      return this.cancelTableOrder(restaurantId, id, actorId, reason, undefined, status);
    if (!transitions[order.status]?.includes(status))
      throw new ConflictException("Transição de status inválida.");
    if (status === "REJECTED" && !reason?.trim())
      throw new BadRequestException("Informe o motivo da recusa.");
    if (order.fulfillment === "PICKUP" && status === "OUT_FOR_DELIVERY")
      throw new ConflictException(
        "Pedidos para retirada não saem para entrega.",
      );
    if (order.fulfillment === "TABLE" && status === "OUT_FOR_DELIVERY")
      throw new ConflictException("Pedidos de mesa não saem para entrega.");
    if (order.fulfillment === "TABLE" && status === "COMPLETED" && order.status !== "DELIVERED_TO_TABLE")
      throw new ConflictException("Entregue o pedido na mesa antes de concluí-lo.");
    if (order.fulfillment !== "TABLE" && status === "DELIVERED_TO_TABLE")
      throw new ConflictException("Este status é exclusivo de pedidos de mesa.");
    if (!(courierTransition && mongoSession) && order.fulfillment==='DELIVERY' && order.rappidexSyncStatus==='OWN' &&
        (['OUT_FOR_DELIVERY','COMPLETED'].includes(status) ||
         (status==='CANCELLED' && ['PICKED','OUT','ARRIVED'].includes(order.courierStage||''))))
      throw new ConflictException('Entrega própria em controle do entregador.');
    if(order.rappidexDetachAfter || order.rappidexSyncStatus==='DETACHED')throw new ConflictException('Aguarde a reconciliação da entrega.');
    const hasRappidexDelivery =
      order.fulfillment === "DELIVERY" && Boolean(order.rappidexDeliveryId);
    // Match the existing UI rule even when a client invokes the endpoint directly:
    // an uncertain remote creation may already have produced a courier delivery.
    const rappidexManaged = order.fulfillment === "DELIVERY" && (
      hasRappidexDelivery || Boolean(order.rappidexSyncRequested) ||
      ['SYNCED', 'PENDING', 'FAILED', 'RELEASE_PENDING', 'CANCEL_PENDING', 'OWN_PENDING'].includes(order.rappidexSyncStatus || '')
    );
    const rappidexAssigned = this.rappidex?.isDeliveryAssignedStatus(
      order.rappidexStatus,
    );
    if (rappidexManaged && status === "OUT_FOR_DELIVERY")
      throw new ConflictException(
        "O andamento da entrega é controlado pela Rappidex.",
      );
    if (rappidexManaged && status === "COMPLETED")
      throw new ConflictException(
        "A conclusão desta entrega será recebida automaticamente da Rappidex.",
      );
    if (hasRappidexDelivery && rappidexAssigned && status === "CANCELLED")
      throw new ConflictException(
        "A entrega já foi assumida por um motoboy. O cancelamento deve ser feito pela Rappidex.",
      );
    if (hasRappidexDelivery && status === "CANCELLED") {
      // A Rappidex precisa confirmar primeiro. Se ela já tiver atribuído um
      // motoboy (mesmo antes do webhook chegar), o cancelamento é recusado e
      // o Menu Flow mantém o pedido ativo.
      await this.rappidex?.cancelDeliveryBeforeMenuFlowCancel(
        order._id.toString(),
      );
    }
    const now = new Date();
    if(order.fulfillment==='DELIVERY' && !courierTransition) order.courierDue=now;
    order.status = status;
    if (!Array.isArray(order.statusHistory)) order.statusHistory = [];
    order.statusHistory.push({ status, changedAt: now, changedBy: actor });
    if (status === "ACCEPTED") {
      if(order.fulfillment!=='DELIVERY')order.logisticsOwner='NONE';
      order.acceptedAt = now;
      order.acceptedBy = actor;
      if (order.fulfillment === "DELIVERY" && !order.rappidexDeliveryId &&
          (!order.rappidexSyncStatus || order.rappidexSyncStatus === "WAITING_ACCEPTANCE")) {
        const store = await this.restaurants?.findById(rid).select('logisticsMode').lean();
        // Explicit tenant choices win. Legacy stores need their own integration setting.
        const linked=store?._id&&!store.logisticsMode
          ? await this.settings.collection.findOne({restaurantId:{$in:[store._id,String(store._id)]},rappidexEnabled:true},
              {projection:{_id:1}}):undefined;
        const mode=store?.logisticsMode??(linked?'RAPPIDEX':'MANUAL');
        order.logisticsOwner=mode;
        order.rappidexSyncRequested = mode==='RAPPIDEX';
        order.rappidexSyncStatus = mode==='RAPPIDEX' ? 'PENDING' : mode;
        if(order.rappidexSyncRequested) order.rappidexSyncNextAttemptAt=now;
      }
      if (order.fulfillment !== "TABLE" && this.printer) order.printerAutoPending = true;
    }
    if (status === "PREPARING") order.preparingAt = now;
    if (status === "READY") {
      order.readyAt = now;
      if (order.fulfillment === "DELIVERY" && (order.rappidexDeliveryId || order.rappidexSyncRequested) &&
          !order.rappidexCancelRequested && (!order.rappidexStatus || order.rappidexStatus === 'AGUARDANDO_LIBERACAO')) {
        order.rappidexReleaseRequested = true;
        order.rappidexReleaseNextAttemptAt = now;
      }
    }
    if (status === "DELIVERED_TO_TABLE") order.deliveredToTableAt = now;
    if (status === "OUT_FOR_DELIVERY") order.outForDeliveryAt = now;
    if (status === "COMPLETED") {
      order.completedAt = now;
      order.completedBy = actor;
    }
    if (status === "REJECTED") {
      order.rejectedAt = now;
      order.rejectedBy = actor;
      order.rejectionReason = reason!.trim();
    }
    if (status === "CANCELLED") {
      order.cancelledAt = now;
      order.cancellationReason = reason?.trim();
      if (order.fulfillment === 'DELIVERY' && !hasRappidexDelivery &&
          (order.rappidexSyncRequested || order.rappidexLastAttemptAt) &&
          ['PENDING', 'FAILED', 'CANCEL_PENDING'].includes(order.rappidexSyncStatus ?? '')) {
        order.rappidexCancelRequested = true;
        order.rappidexCancelNextAttemptAt = now;
      }
    }
    try {
      await order.save(mongoSession ? { session: mongoSession } : undefined);
    } catch (error) {
      if ((error as { name?: string }).name === "VersionError")
        throw new ConflictException("Este pedido já foi atualizado.");
      throw error;
    }
    if (!mongoSession) await this.announceStatusChange(rid, order);
    return order;
  }

  async announceStatusChange(rid: Types.ObjectId, order: HydratedDocument<Order>) {
    const status = order.status;
    this.gateway.publishOrderUpdated(
      rid.toHexString(),
      order.customerId?.toString(),
      order.toJSON(),
    );
    if (status === "CANCELLED" || status === "REJECTED") {
      void this.notifications.notifyOrderCancelled({
        restaurantId: rid.toHexString(),
        orderNumber: order.orderNumber,
        reason: status === "REJECTED" ? order.rejectionReason : order.cancellationReason,
      }).catch(() => undefined);
    } else {
      void this.notifications.notifyOrderStatus({
        restaurantId: rid.toHexString(),
        orderNumber: order.orderNumber,
        status,
      }).catch(() => undefined);
    }
    if (order.fulfillment === "TABLE" && status === "READY" && order.waiterId) {
      const tableName = order.customerName || "Mesa";
      void this.notifications.notifyTableOrderReady({
        restaurantId:order.restaurantId.toString(),
        waiterId: order.waiterId.toString(),
        tableName,
        orderNumber: order.orderNumber,
      }).catch(() => undefined);
    }
    if (status === "ACCEPTED" && order.fulfillment !== "TABLE" && this.printer) {
      try { await this.printer.flushDigitalOrder(rid.toHexString(), order._id.toString()); }
      catch (error) { new Logger(OrdersService.name).warn(`Falha ao enfileirar impressão automática do pedido ${order._id.toString()}: ${error instanceof Error ? error.name : "erro"}`); }
    }
    if(!['OWN','MANUAL'].includes(order.rappidexSyncStatus||'')) this.rappidex?.handleOrderStatusChange(order._id.toString(), status);
  }
  async cancelByCustomer(customerId: string, id: string, reason?: string) {
    const orderId = this.objectId(id, "Pedido não encontrado.", true);
    const ownerId = this.objectId(customerId, "Pedido não encontrado.", true);
    const order = await this.orders.findOne({
      _id: orderId,
      customerId: { $in: [ownerId, ownerId.toHexString()] },
    });
    if (!order) throw new NotFoundException("Pedido não encontrado.");
    if (order.status !== "PENDING")
      throw new ConflictException(
        "Após a aceitação, entre em contato com o estabelecimento.",
      );
    return this.updateStatus(
      order.restaurantId.toString(),
      id,
      "CANCELLED",
      customerId,
      reason,
      "PENDING",
    );
  }

  private validateAddress(address: Record<string, string> | undefined, source: CheckoutSource) {
    const requiredFields = source === "AI" ? ["street", "number", "neighborhood"] : ["zipCode", "street", "number", "neighborhood"];
    for (const field of requiredFields)
      if (typeof address?.[field] !== "string" || !address[field].trim())
        throw new BadRequestException(
          "Preencha o endereço completo para entrega.",
        );
    if (address!.neighborhood.trim().length > 100)
      throw new BadRequestException(
        "O bairro deve ter no máximo 100 caracteres.",
      );
  }
  private async priceItemsForRestaurant(rid: Types.ObjectId, inputItems: CheckoutItem[], session?: ClientSession) {
    const productIds = inputItems.map(({ productId }) => productId);
    if (!inputItems.length || productIds.some((id) => !Types.ObjectId.isValid(id)))
      throw new BadRequestException("Pedido sem produtos válidos.");
    const productQuery = this.products.find({
      _id: { $in: productIds }, restaurantId: rid, available: true, archivedAt: { $exists: false },
    });
    if (session) productQuery.session(session);
    const products = await productQuery.lean();
    if (products.length !== new Set(productIds).size) throw new BadRequestException("Um ou mais produtos estão indisponíveis.");
    const categoryIds = [...new Set(products.map((p) => p.categoryId.toString()))].map((id) => new Types.ObjectId(id));
    const categoryQuery = this.categories.find({ _id: { $in: categoryIds }, restaurantId: rid, archivedAt: { $exists: false }, active: true }).select('_id name productionSector');
    if (session) categoryQuery.session(session);
    const categories = await categoryQuery.lean();
    if (categories.length !== categoryIds.length)
      throw new BadRequestException("Um produto pertence a uma categoria indisponível.");
    const sectorByCategory = new Map(categories.map((category: any) => [category._id.toString(), category.productionSector ?? 'KITCHEN']));
    const productById = new Map(products.map((product) => [product._id.toString(), product]));
    return inputItems.map((item) => {
      const product = productById.get(item.productId) as any;
      if (!product || !Number.isInteger(item.quantity) || item.quantity < 1) throw new BadRequestException("Item inválido.");
      const selections = item.addons ?? this.legacySelections(product, item.addonNames ?? []);
      const unique = new Set(selections.map((selection) => `${selection.groupId}:${selection.addonId}`));
      if (unique.size !== selections.length) throw new BadRequestException("Um adicional só pode ser selecionado uma vez.");
      const selected = selections.map((selection) => {
        const group = product.addonGroups.find((candidate: any) => candidate._id?.toString() === selection.groupId);
        const addon = group?.addons.find((candidate: any) => candidate._id?.toString() === selection.addonId);
        if (!group || !addon) throw new BadRequestException("Adicional inválido ou desatualizado. Atualize o cardápio.");
        const priceCents = cents(addon.priceCents, addon.price);
        return { groupId: group._id.toString(), addonId: addon._id.toString(), groupName: group.name, name: addon.name, price: priceCents / 100, priceCents };
      });
      for (const group of product.addonGroups as any[]) {
        const count = selected.filter((addon) => addon.groupId === group._id.toString()).length;
        const minimum = group.required ? Math.max(1, group.min ?? 1) : (group.min ?? 0);
        if (count < minimum || count > (group.max ?? 1)) throw new BadRequestException(`Seleção inválida no grupo ${group.name}.`);
      }
      const pricedAddons = applyAddonPricing(product.addonGroups as any[], selected);
      const unitPriceCents = cents(product.promotionalPriceCents, product.promotionalPrice ?? product.price);
      return { productId: product._id, productName: product.name, unitPrice: unitPriceCents / 100, unitPriceCents, quantity: item.quantity, addons: pricedAddons, observation: item.observation?.trim(), productionSector: sectorByCategory.get(product.categoryId.toString()) ?? 'KITCHEN' };
    });
  }
  private assertCheckoutRetry(order: { checkoutSource?: string; phone?: string; checkoutRequestFingerprint?: string }, input: CheckoutInput, source: CheckoutSource) {
    if ((order.checkoutSource ?? "WEB") !== source || order.phone?.trim() !== input.phone?.trim() ||
      !order.checkoutRequestFingerprint || order.checkoutRequestFingerprint !== checkoutFingerprint(input, source))
      throw new ConflictException({ code: 'CHECKOUT_KEY_CONFLICT', message: 'Esta chave já está associada a uma confirmação anterior. Verifique se o pedido foi registrado antes de iniciar outro.' });
  }
  private checkoutResponse(order: any, _restaurant: Restaurant) {
    const trackingUrl = `/acompanhar/${encodeURIComponent(order.orderNumber)}?token=${encodeURIComponent(order.publicToken)}`;
    const { checkoutRequestFingerprint, ...safeOrder } = order;
    return {
      ...safeOrder,
      trackingUrl,
    };
  }
  private async newOrderNumber() {
    const db = this.orders.db.db;
    if (!db) throw new Error("Banco de pedidos indisponível.");
    return nextOrderNumber(db.collection<{ _id: string; sequence: number }>("menu_flow_order_counters"));
  }
  private objectId(value: string, message: string, notFound = false) {
    if (!Types.ObjectId.isValid(value)) {
      if (notFound) throw new NotFoundException(message);
      throw new BadRequestException(message);
    }
    return new Types.ObjectId(value);
  }
  private legacySelections(product: any, names: string[]) {
    return names.map((name) => {
      const matches = product.addonGroups.flatMap((group: any) =>
        group.addons
          .filter((addon: any) => addon.name === name)
          .map((addon: any) => ({
            groupId: group._id?.toString(),
            addonId: addon._id?.toString(),
          })),
      );
      if (matches.length !== 1 || !matches[0].groupId || !matches[0].addonId)
        throw new BadRequestException(
          "Adicional antigo ambíguo. Selecione novamente.",
        );
      return matches[0];
    });
  }
  private async validCoupon(
    rid: Types.ObjectId,
    code: string,
    subtotalCents: number,
  ): Promise<any> {
    const now = new Date();
    const coupon = await this.coupons
      .findOne({
        restaurantId: rid,
        code: code.toUpperCase(),
        active: true,
        $and: [
          {
            $or: [
              { startsAt: { $exists: false } },
              { startsAt: { $lte: now } },
            ],
          },
          { $or: [{ endsAt: { $exists: false } }, { endsAt: { $gte: now } }] },
        ],
      })
      .lean();
    if (
      !coupon ||
      subtotalCents < Math.round(coupon.minimumOrder * 100) ||
      (coupon.usageLimit !== undefined &&
        coupon.usageCount >= coupon.usageLimit)
    )
      throw new CheckoutCouponUnavailableException("Cupom inválido.");
    return coupon;
  }
  private async consumeCoupon(id: Types.ObjectId, session: ClientSession) {
    const now = new Date();
    const used = await this.coupons.updateOne(
      {
        _id: id,
        active: true,
        $and: [
          { $or: [{ startsAt: { $exists: false } }, { startsAt: { $lte: now } }] },
          { $or: [{ endsAt: { $exists: false } }, { endsAt: { $gte: now } }] },
          { $or: [{ usageLimit: { $exists: false } }, { $expr: { $lt: ["$usageCount", "$usageLimit"] } }] },
        ],
      },
      { $inc: { usageCount: 1 } },
      { session },
    );
    if (used.modifiedCount !== 1)
      throw markCheckoutPrewriteRejection(new CheckoutCouponUnavailableException("O cupom não está mais disponível ou atingiu o limite de usos."));
  }
}
function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
