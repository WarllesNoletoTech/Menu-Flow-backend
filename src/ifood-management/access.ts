import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Role } from '../common/roles';
import { IFOOD_UUID, Restaurant } from '../common/schemas';
import { IfoodOrders, pdvConfigured } from '../restaurants/ifood-orders';
import { IfoodLogisticsClient } from '../restaurants/ifood-logistics-client';
import { logisticsConfigured } from '../restaurants/ifood-logistics-trial-policy';
import { ifoodApplicationMode } from '../restaurants/ifood-application-mode';

export type Actor = { user: { restaurantId?: string; role: Role; permissions?: string[] } };

export function receptionStore(req: Actor) {
  const { role, restaurantId, permissions } = req.user;
  if (
    !restaurantId ||
    !/^[a-f0-9]{24}$/i.test(restaurantId) ||
    !(
      role === Role.RESTAURANT_ADMIN ||
      (role === Role.EMPLOYEE && permissions?.includes('ORDERS_VIEW') && permissions.includes('STORE_PAUSE'))
    )
  )
    throw new ForbiddenException('Peça ao lojista acesso às pausas da loja.');
  return restaurantId;
}
export type Target = { app: string; restaurantId: string; merchantId: string };
export type Send = <T = unknown>(
  suffix: string,
  method?: 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE',
  payload?: object,
) => Promise<T>;
export function check(condition: unknown, message = 'Dados inválidos.'): asserts condition {
  if (!condition) throw new BadRequestException(message);
}
export function key(value: unknown) {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value), 'Identificador inválido.');
  return value;
}
export function label(value: unknown, max = 100) {
  check(
    typeof value === 'string' && value.trim() && value.trim().length <= max,
    'Confira o nome ou a descrição.',
  );
  return value.trim();
}
export function configured(app: string, catalog = false) {
  if (app !== 'pdv' && (app !== 'logistics' || catalog))
    throw new ForbiddenException('Aplicativo incompatível com o módulo.');
  if (ifoodApplicationMode() === 'conflict' || !(app === 'pdv' ? pdvConfigured() : logisticsConfigured()))
    throw new ServiceUnavailableException('Confira a configuração do aplicativo iFood selecionado.');
}
export function tenant(req: Actor, id?: string) {
  if (req.user.role === Role.SUPER_ADMIN) return id;
  if (
    req.user.role !== Role.RESTAURANT_ADMIN ||
    !req.user.restaurantId ||
    (id && req.user.restaurantId !== id)
  )
    throw new ForbiddenException();
  return req.user.restaurantId;
}
type StoreInfo = { id: string; name: string; corporateName?: string };
const root = '/merchant/v1.0/merchants';
@Injectable()
export class ManagementAccess {
  constructor(
    @InjectModel(Restaurant.name) private readonly stores: Model<Restaurant>,
    private readonly orders: IfoodOrders,
    private readonly logistics: IfoodLogisticsClient,
  ) {}
  private async fetch<T>(app: string, path: string, method: string, payload?: object): Promise<T> {
    const checkPauses = method === 'GET' && path.endsWith('/interruptions');
    const fresh = checkPauses || (method === 'GET' && path.startsWith('/catalog/v2.0/'));
    const init: RequestInit = {
      method,
      ...(fresh ? { cache: 'no-store' } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      headers: {
        'Content-Type': 'application/json',
        ...(fresh ? { 'Cache-Control': 'no-cache, no-store' } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    };
    try {
      let res: Response;
      if (app === 'pdv') res = await this.orders.managementRequest(path, init);
      else {
        if (!path.startsWith(root)) throw new ForbiddenException();
        const run = async (retry: boolean): Promise<Response> => {
          const token = await this.logistics.accessToken();
          const reply = await fetch('https://merchant-api.ifood.com.br' + path, {
            ...init,
            headers: { ...init.headers, Authorization: 'Bearer ' + token },
          });
          this.logistics.observeRateLimit(reply);
          if (reply.status === 401) {
            this.logistics.invalidateToken(token);
            if (retry && method === 'GET') return run(false);
          }
          return reply;
        };
        res = await run(true);
      }
      if (!res.ok) throw { status: res.status };
      const raw = await res.text();
      if (res.status === 204 && method === 'GET' && /\/categories\/[^/]+\/items$/.test(path))
        return [] as T;
      const result = raw ? JSON.parse(raw) : null;
      // A malformed 200 must not be mistaken for an empty list after DELETE.
      if (checkPauses && res.status !== 204 && !Array.isArray(result)) throw new Error();
      return result as T;
    } catch (error) {
      const status = Number((error as { status?: number })?.status);
      if (status === 400 && path.startsWith('/catalog/v2.0/')) {
        const operation = path.endsWith('/image/upload')
          ? 'enviar a foto'
          : path.endsWith('/price')
            ? 'alterar o preço'
            : path.endsWith('/status')
              ? 'alterar a disponibilidade'
              : method === 'PUT'
                ? 'salvar os dados do item e dos complementos'
                : method === 'GET'
                  ? 'consultar o cardápio'
                  : 'atualizar o cardápio';
        throw new BadGatewayException(
          'iFood HTTP 400 ao ' + operation + '. Confira os dados no iFood antes de repetir.',
        );
      }
      const message =
        status === 409 && path.endsWith('/interruptions')
          ? 'Já há uma pausa nesse período. Atualize as pausas e escolha outro horário.'
          : status === 403
            ? 'Confira as permissões do aplicativo para esta loja.'
            : status === 429
              ? 'Aguarde antes de consultar novamente.'
              : 'Confira o resultado no iFood antes de repetir a operação.';
      throw new BadGatewayException(
        'iFood ' + (status ? 'HTTP ' + status : 'sem resposta válida') + '. ' + message,
      );
    }
  }
  private filter(app: string) {
    return app === 'pdv'
      ? { ifoodPdvSince: { $type: 'date' } }
      : {
          ifoodLogisticsMode: { $in: ['TEST', 'LIVE'] },
          $expr: { $eq: ['$ifoodLogisticsMerchantId', '$ifoodWidgetMerchantId'] },
        };
  }
  async list(req: Actor, app: string) {
    configured(app);
    const id = tenant(req);
    const bindings = await this.stores
      .find({ blocked: false, ...(id ? { _id: id } : {}), ...this.filter(app) })
      .select('+ifoodWidgetMerchantId name')
      .lean();
    const linked = new Map(bindings.map((b) => [b.ifoodWidgetMerchantId, String(b._id)]));
    const result = new Map<string, StoreInfo>();
    for (let page = 1; ; page++) {
      const rows = await this.fetch<StoreInfo[]>(app, root + '?page=' + page + '&size=100', 'GET');
      if (!Array.isArray(rows)) throw new BadGatewayException('Lista de lojas inválida.');
      const before = result.size;
      for (const row of rows) if (IFOOD_UUID.test(row.id)) result.set(row.id.toLowerCase(), row);
      if (rows.length < 100) break;
      if (result.size === before) throw new BadGatewayException('O iFood repetiu uma página de lojas.');
    }
    const clientId = (
      app === 'pdv' ? process.env.IFOOD_CLIENT_ID : process.env.IFOOD_LOGISTICS_CLIENT_ID
    )?.trim();
    return {
      clientId,
      stores: Array.from(result, ([merchantId, row]) => ({
        merchantId,
        restaurantId: linked.get(merchantId),
        name: row.name,
        corporateName: row.corporateName,
      })).filter((s) => !id || s.restaurantId === id),
    };
  }
  scope(req: Actor, target: Target, catalog = false): Send {
    const { app, restaurantId } = target;
    configured(app, catalog);
    tenant(req, restaurantId);
    return this.bound(target, catalog);
  }
  // Employees with the explicit grant can only manage interruptions of their own store.
  pauseScope(req: Actor, target: Target): Send {
    if (req.user.role !== Role.EMPLOYEE) return this.scope(req, target);
    if (receptionStore(req) !== target.restaurantId) throw new ForbiddenException();
    configured(target.app);
    const send = this.bound(target, false);
    return (path, method = 'GET', body) => {
      if (!(
        (path === '/interruptions' && ['GET', 'POST'].includes(method)) ||
        (method === 'DELETE' && /^\/interruptions\/[a-zA-Z0-9_-]+$/.test(path))
      ))
        throw new ForbiddenException();
      return send(path, method, body);
    };
  }
  private bound({ app, restaurantId, merchantId }: Target, catalog: boolean): Send {
    check(/^[a-f0-9]{24}$/i.test(restaurantId) && IFOOD_UUID.test(merchantId));
    const verify = async () => {
      if (
        !(await this.stores.exists({
          _id: restaurantId,
          blocked: false,
          ifoodWidgetMerchantId: merchantId,
          ...this.filter(app),
        }))
      )
        throw new ConflictException('Vínculo indisponível. Recarregue as lojas.');
    };
    const base = (catalog ? '/catalog/v2.0/merchants' : root) + '/' + merchantId;
    return async <T>(suffix: string, method = 'GET', payload?: object) => {
      await verify();
      const result = await this.fetch<T>(app, base + suffix, method, payload);
      if (method === 'GET') await verify();
      return result;
    };
  }
}
