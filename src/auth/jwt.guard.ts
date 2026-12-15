import { ForbiddenException, SetMetadata, CanActivate, ExecutionContext, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { employeeAccess } from './employee-access';
import { Role } from '../common/roles';
import { Restaurant, User, UserDocument } from '../common/schemas';

import { matchesSessionVersion, validSessionVersion } from './session-version';

export const CourierAccess = () => SetMetadata('courierAccess', true);
type JwtPayload = { sub: string; role: Role; employeePosition?: string; restaurantId?: string; authVersion?: number };

@Injectable()
export class JwtGuard implements CanActivate {
  constructor(private readonly jwt: JwtService, @InjectModel(User.name) private readonly users: Model<UserDocument>, @InjectModel(Restaurant.name) private readonly restaurants: Model<Restaurant>) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<{ headers: { authorization?: string }; user?: JwtPayload }>();
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) throw new UnauthorizedException();
    let payload: JwtPayload;
    try { payload = await this.jwt.verifyAsync<JwtPayload>(token); }
    catch { throw new UnauthorizedException(); }
    if (!/^[a-f0-9]{24}$/i.test(payload.sub || '') || !Object.values(Role).includes(payload.role) || !validSessionVersion(payload.authVersion)) throw new UnauthorizedException();
    const membershipRole = payload.role === Role.RESTAURANT_ADMIN || payload.role === Role.EMPLOYEE;
    if (membershipRole ? !/^[a-f0-9]{24}$/i.test(payload.restaurantId || '') : payload.restaurantId !== undefined) throw new UnauthorizedException();
    // Both indexed reads are independent after JWT verification. No cross-request cache:
    // user deactivation and store blocking continue to take effect immediately.
    const [user, restaurant] = await Promise.all([
      this.users.findOne({ _id: payload.sub, active: true, role: payload.role, deletedAt: null }).select('restaurantId employeePosition permissions permissionVersion +authVersion').lean(),
      membershipRole ? this.restaurants.exists({ _id: payload.restaurantId, blocked: false }) : Promise.resolve(true),
    ]).catch(() => { throw new ServiceUnavailableException('Não foi possível validar a sessão agora. Tente novamente.'); });
    if (!user || !restaurant || !matchesSessionVersion(payload.authVersion, user.authVersion)) throw new UnauthorizedException();
    const databaseRestaurantId = user.restaurantId?.toString();
    if (membershipRole ? databaseRestaurantId !== payload.restaurantId : databaseRestaurantId !== undefined) throw new UnauthorizedException();
    if (user.employeePosition === 'COURIER' && !Reflect.getMetadata('courierAccess',context.getHandler()) &&
      !Reflect.getMetadata('courierAccess',context.getClass())) throw new ForbiddenException('Acesso restrito ao painel do entregador.');
    req.user = { ...(payload.role===Role.EMPLOYEE?{permissions:employeeAccess(user)}:{}), ...(user.employeePosition ? {employeePosition:user.employeePosition}:{}), sub: payload.sub, role: payload.role, ...(databaseRestaurantId ? { restaurantId: databaseRestaurantId } : {}) };
    return true;
  }
}
