import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';
import { ConfigService } from '@nestjs/config';
import { CloudPrismaService } from '../prisma/prisma.service';
import { SuspendedUserException } from '../utils/suspendExecption';

interface JwtPayload {
  nik: string;
  nama: string;
  roleId: string;
  type?: string;
  mustChangePassword?: boolean;
}

interface AuthenticatedRequest extends Request {
  user?: JwtPayload;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    private config: ConfigService,
    private prisma: CloudPrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (request.method === 'OPTIONS') return true;

    const token = this.extractToken(request);
    if (!token) throw new UnauthorizedException('Access token not found');

    try {
      request.user = await this.jwtService.verifyAsync<JwtPayload>(token, {
        secret: this.cloudSecret(),
        issuer: this.cloudIssuer(),
      });
      if (request.user?.type !== 'access') {
        throw new UnauthorizedException('Invalid token type');
      }
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const userInDb = await this.prisma.dT_USER.findUnique({
      where: { nik: request.user!.nik },
      select: { statusActive: true, mustChangePassword: true },
    });
    if (!userInDb?.statusActive) throw new SuspendedUserException();
    if (userInDb.mustChangePassword && !this.isPasswordChangeAllowed(request)) {
      throw new ForbiddenException('Password change required');
    }

    return true;
  }

  private isPasswordChangeAllowed(request: Request): boolean {
    const raw = request.originalUrl || request.url || request.path || '';
    const path = raw.split('?')[0].replace(/\/+$/, '');
    const allowed = [
      '/api/cloud/auth/change-password',
      '/api/cloud/auth/user-info',
      '/api/cloud/auth/logout',
      '/api/cloud/auth/refresh',
    ];
    return allowed.some((item) => path === item || path.endsWith(item));
  }

  private cloudSecret(): string {
    return this.mustGetEnv('CLOUD_SECRET_KEY');
  }

  private cloudIssuer(): string {
    return this.mustGetEnv('CLOUD_ISSUER_STAMP');
  }

  private extractToken(request: Request): string | undefined {
    const cookies = (request.cookies as Record<string, string>) || {};
    // Cloud-only cookie — do not read Task Manager access_token (wrong secret → 401 cascade)
    if (cookies['cloud_access_token']) return cookies['cloud_access_token'];
    const authHeader = request.headers['authorization'];
    if (authHeader && typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    return undefined;
  }

  private mustGetEnv(key: string): string {
    const value = this.config.get<string>(key);
    if (!value) throw new Error(`Missing ENV variable: ${key}`);
    return value;
  }
}
