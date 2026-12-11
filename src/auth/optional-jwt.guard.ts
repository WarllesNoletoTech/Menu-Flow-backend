import { CanActivate, ExecutionContext, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Role } from '../common/roles';
import { sessionVersionFilter, validSessionVersion } from './session-version';
import { User, UserDocument } from '../common/schemas';

@Injectable()
export class OptionalJwtGuard implements CanActivate {
  constructor(private readonly jwt: JwtService, @InjectModel(User.name) private readonly users: Model<UserDocument>) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<{ headers: { authorization?: string }; user?: { sub: string; role: Role; authVersion?: number } }>();
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) return true;
    let payload: { sub: string; role: Role; authVersion?: number };
    try { payload = await this.jwt.verifyAsync<{ sub: string; role: Role; authVersion?: number }>(token); }
    catch { throw new UnauthorizedException('Invalid authentication token'); }
    if (payload.role !== Role.CUSTOMER || !/^[a-f0-9]{24}$/i.test(payload.sub || '') || !validSessionVersion(payload.authVersion)) throw new UnauthorizedException();
    const user = await this.users.exists({ _id: payload.sub, role: Role.CUSTOMER, active: true, deletedAt: null, ...sessionVersionFilter(payload.authVersion) })
      .catch(() => { throw new ServiceUnavailableException('Não foi possível validar a sessão agora. Tente novamente.'); });
    if (!user) throw new UnauthorizedException();
    req.user = payload;
    return true;
  }
}
