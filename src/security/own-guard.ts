import { CanActivate, ExecutionContext, Injectable, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { OWN_KEY } from './own.decorator';
import { Request } from 'express';

interface RequestWithUser extends Request {
  user: {
    nik: string;
    roleId?: string[];
    [key: string]: any;
  };
}

@Injectable()
export class OwnerGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithUser>();
    if (request.method === 'OPTIONS') return true;

    const needOwner = this.reflector.getAllAndOverride<boolean>(OWN_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!needOwner) {
      throw new ForbiddenException('Ownership check is required');
    }

    const userNik = request.user?.nik;
    const roleId = request.user?.roleId;
    const paramNik = request.params?.nik;

    // roleId is a string on JWT payload (not an array).
    if (roleId === 'SUPER' || (Array.isArray(roleId) && roleId.includes('SUPER'))) {
      return true;
    }

    if (!userNik || userNik.trim().toLowerCase() !== paramNik.trim().toLowerCase()) {
      throw new ForbiddenException('You are not the owner of this resource');
    }

    return true;
  }
}
