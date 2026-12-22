import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';

export const TOKEN = process.env.CLUSTER_TOKEN ?? 'dev-token';

@Injectable()
export class TokenGuard implements CanActivate {
  canActivate(ctx: ExecutionContext) {
    if (ctx.switchToHttp().getRequest().headers['x-token'] !== TOKEN) throw new UnauthorizedException();
    return true;
  }
}
