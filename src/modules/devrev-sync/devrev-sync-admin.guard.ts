import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { DevRevSyncConfig } from './devrev-sync.config';

export const ADMIN_KEY_HEADER = 'x-devrev-sync-key';

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/**
 * Protects the DevRev sync admin endpoints. This service has no auth guard of
 * its own (it relies on the gateway), so these endpoints need a shared
 * secret: the x-devrev-sync-key header must equal DEVREV_SYNC_ADMIN_KEY.
 * While DEVREV_SYNC_ADMIN_KEY is empty the endpoints are refused.
 */
@Injectable()
export class DevRevSyncAdminGuard implements CanActivate {
  constructor(private readonly config: DevRevSyncConfig) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.config.adminKey) {
      throw new ForbiddenException('DevRev sync admin endpoints are disabled (DEVREV_SYNC_ADMIN_KEY is not set)');
    }
    const request = context.switchToHttp().getRequest();
    const given = request.headers?.[ADMIN_KEY_HEADER];
    if (typeof given !== 'string' || !given) {
      throw new UnauthorizedException(`${ADMIN_KEY_HEADER} header is required`);
    }
    // Compare digests so the comparison is constant-time whatever the lengths.
    if (!timingSafeEqual(digest(given), digest(this.config.adminKey))) {
      throw new UnauthorizedException(`invalid ${ADMIN_KEY_HEADER}`);
    }
    return true;
  }
}
