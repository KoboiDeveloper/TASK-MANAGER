import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, randomInt, randomUUID } from 'crypto';
import { CloudPrismaService } from '../prisma/prisma.service';
import { comparePassword, encodePassword } from '../utils/bcrypt';
import { LoginRequest } from './dto/request/loginRequest';
import { LoginResponse } from './dto/response/loginResponse';
import { JwtService } from '@nestjs/jwt';
import { SuspendedUserException } from '../utils/suspendExecption';
import { GetInfoUserResponse } from './dto/response/getInfoResponse';
import { ConfigService } from '@nestjs/config';
import { sendCloudResetPasswordEmail } from '../utils/brevo.mailer';
import { ForgotPasswordRequest } from './dto/request/forgotPasswordRequest';
import { CloudResetPasswordRequest } from './dto/request/resetPasswordRequest';
import { ChangePasswordRequest } from './dto/request/changePasswordRequest';

export interface JwtPayload {
  nik: string;
  nama: string;
  roleId: string;
  type?: 'access' | 'ws';
  mustChangePassword?: boolean;
}

export interface RefreshTokenPayload {
  nik: string;
  roleId: string;
  jti: string;
  family: string;
  type: 'refresh';
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly otpFailures = new Map<string, number>();

  constructor(
    private prisma: CloudPrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
  ) {}

  private mustGetEnv(key: string): string {
    const value = this.configService.get<string>(key);
    if (!value) throw new Error(`Missing ENV variable: ${key}`);
    return value;
  }

  private getAccessSecret(): string {
    return this.mustGetEnv('CLOUD_SECRET_KEY');
  }

  private getRefreshSecret(): string {
    return (
      this.configService.get<string>('CLOUD_REFRESH_SECRET_KEY') ||
      `${this.getAccessSecret()}_refresh`
    );
  }

  private getIssuer(): string {
    return this.mustGetEnv('CLOUD_ISSUER_STAMP');
  }

  private getAccessExpiresIn(): string {
    return this.configService.get<string>('ACCESS_TOKEN_EXPIRES') || '15m';
  }

  private getRefreshExpiresIn(): string {
    return this.configService.get<string>('REFRESH_TOKEN_EXPIRES') || '7d';
  }

  private getRefreshExpiresInMs(): number {
    const duration = this.getRefreshExpiresIn();
    const match = duration.match(/^(\d+)([smhd])$/);
    if (!match) return 7 * 24 * 60 * 60 * 1000;
    const val = parseInt(match[1], 10);
    const unit = match[2];
    switch (unit) {
      case 's':
        return val * 1000;
      case 'm':
        return val * 60 * 1000;
      case 'h':
        return val * 60 * 60 * 1000;
      case 'd':
        return val * 24 * 60 * 60 * 1000;
      default:
        return 7 * 24 * 60 * 60 * 1000;
    }
  }

  async issueUploadTicket(user: { nik: string; nama: string; roleId: string }): Promise<string> {
    const payload: JwtPayload = {
      nik: user.nik,
      nama: user.nama,
      roleId: user.roleId,
      type: 'access',
    };
    return this.jwtService.signAsync(payload, {
      secret: this.getAccessSecret(),
      expiresIn: '15m' as any,
      issuer: this.getIssuer(),
    });
  }

  async generateTokens(
    user: { nik: string; nama: string; roleId: string; mustChangePassword?: boolean },
    familyId?: string,
    loginMeta?: { userAgent?: string },
  ): Promise<LoginResponse> {
    const family = familyId || randomUUID();
    const jti = randomUUID();
    const expiresAt = new Date(Date.now() + this.getRefreshExpiresInMs());
    const userAgent = loginMeta?.userAgent?.slice(0, 500) ?? null;
    const deviceHash = userAgent
      ? createHash('sha256').update(userAgent).digest('hex')
      : null;

    await this.prisma.lOG_REFRESH_TOKEN.create({
      data: {
        id: jti,
        nik: user.nik,
        family,
        isRevoked: false,
        expiresAt,
        userAgent,
        deviceHash,
      },
    });

    const mustChange = !!user.mustChangePassword;
    const accessPayload: JwtPayload = {
      nik: user.nik,
      nama: user.nama,
      roleId: user.roleId,
      type: 'access',
      mustChangePassword: mustChange,
    };

    const refreshPayload: RefreshTokenPayload = {
      nik: user.nik,
      roleId: user.roleId,
      jti,
      family,
      type: 'refresh',
    };

    const [token, refreshToken] = await Promise.all([
      this.jwtService.signAsync(accessPayload, {
        secret: this.getAccessSecret(),
        expiresIn: this.getAccessExpiresIn() as any,
        issuer: this.getIssuer(),
      }),
      this.jwtService.signAsync(refreshPayload, {
        secret: this.getRefreshSecret(),
        expiresIn: this.getRefreshExpiresIn() as any,
        issuer: this.getIssuer(),
      }),
    ]);

    return { token, refreshToken, mustChangePassword: mustChange };
  }

  async validateUser(data: LoginRequest, userAgent?: string): Promise<LoginResponse> {
    const user = await this.prisma.dT_USER.findUnique({ where: { nik: data.nik } });
    if (!user || !(await comparePassword(data.password, user.password))) {
      throw new UnauthorizedException('Bad credentials');
    }
    if (!user.statusActive) throw new SuspendedUserException();
    if (!user.emailVerified) {
      throw new UnauthorizedException('EMAIL_NOT_VERIFIED');
    }
    return this.generateTokens(
      {
        nik: user.nik,
        nama: user.nama,
        roleId: user.roleId,
        mustChangePassword: !!user.mustChangePassword,
      },
      undefined,
      { userAgent },
    );
  }

  async refreshToken(refreshToken: string): Promise<LoginResponse> {
    if (!refreshToken) throw new UnauthorizedException('Refresh token is required');

    let payload: RefreshTokenPayload;
    try {
      payload = await this.jwtService.verifyAsync<RefreshTokenPayload>(refreshToken, {
        secret: this.getRefreshSecret(),
        issuer: this.getIssuer(),
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired refresh token');
    }

    if (!payload || payload.type !== 'refresh' || !payload.nik || !payload.jti || !payload.family) {
      throw new UnauthorizedException('Invalid refresh token payload');
    }

    const tokenRecord = await this.prisma.lOG_REFRESH_TOKEN.findUnique({
      where: { id: payload.jti },
    });

    if (!tokenRecord) {
      if (payload.family) {
        await this.prisma.lOG_REFRESH_TOKEN.updateMany({
          where: { family: payload.family },
          data: { isRevoked: true },
        });
      }
      throw new UnauthorizedException('Invalid refresh token');
    }

    if (tokenRecord.isRevoked) {
      await this.prisma.lOG_REFRESH_TOKEN.updateMany({
        where: { family: tokenRecord.family },
        data: { isRevoked: true },
      });
      throw new UnauthorizedException('Refresh token reuse detected');
    }

    if (new Date() > new Date(tokenRecord.expiresAt)) {
      await this.prisma.lOG_REFRESH_TOKEN.update({
        where: { id: tokenRecord.id },
        data: { isRevoked: true },
      });
      throw new UnauthorizedException('Refresh token has expired');
    }

    const user = await this.prisma.dT_USER.findUnique({
      where: { nik: tokenRecord.nik },
    });
    if (!user) throw new UnauthorizedException('User not found');
    if (!user.statusActive) throw new SuspendedUserException();

    const newJti = randomUUID();
    const newExpiresAt = new Date(Date.now() + this.getRefreshExpiresInMs());
    const claimed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.lOG_REFRESH_TOKEN.updateMany({
        where: { id: tokenRecord.id, isRevoked: false },
        data: { isRevoked: true },
      });
      if (updated.count !== 1) return false;
      await tx.lOG_REFRESH_TOKEN.create({
        data: {
          id: newJti,
          nik: user.nik,
          family: tokenRecord.family,
          isRevoked: false,
          expiresAt: newExpiresAt,
          userAgent: tokenRecord.userAgent,
          deviceHash: tokenRecord.deviceHash,
        },
      });
      return true;
    });
    if (!claimed) {
      throw new UnauthorizedException('Refresh token reuse detected');
    }

    const mustChange = !!user.mustChangePassword;
    const accessPayload: JwtPayload = {
      nik: user.nik,
      nama: user.nama,
      roleId: user.roleId,
      type: 'access',
      mustChangePassword: mustChange,
    };
    const refreshPayload: RefreshTokenPayload = {
      nik: user.nik,
      roleId: user.roleId,
      jti: newJti,
      family: tokenRecord.family,
      type: 'refresh',
    };
    const [token, nextRefreshToken] = await Promise.all([
      this.jwtService.signAsync(accessPayload, {
        secret: this.getAccessSecret(),
        expiresIn: this.getAccessExpiresIn() as any,
        issuer: this.getIssuer(),
      }),
      this.jwtService.signAsync(refreshPayload, {
        secret: this.getRefreshSecret(),
        expiresIn: this.getRefreshExpiresIn() as any,
        issuer: this.getIssuer(),
      }),
    ]);
    return { token, refreshToken: nextRefreshToken, mustChangePassword: mustChange };
  }

  async revokeAllRefreshTokens(nik: string): Promise<void> {
    await this.prisma.lOG_REFRESH_TOKEN.updateMany({
      where: { nik, isRevoked: false },
      data: { isRevoked: true },
    });
  }

  async changePassword(
    nik: string,
    data: ChangePasswordRequest,
    userAgent?: string,
  ): Promise<LoginResponse> {
    const user = await this.prisma.dT_USER.findUnique({ where: { nik } });
    if (!user) throw new NotFoundException('User not found');

    if (!user.mustChangePassword) {
      if (!data.currentPassword) {
        throw new BadRequestException('Password lama wajib diisi');
      }
      const ok = await comparePassword(data.currentPassword, user.password);
      if (!ok) throw new UnauthorizedException('Password lama salah');
    }

    if (await comparePassword(data.newPassword, user.password)) {
      throw new BadRequestException('Password baru tidak boleh sama dengan password lama');
    }

    const password = encodePassword(data.newPassword);
    await this.prisma.dT_USER.update({
      where: { nik },
      data: { password, mustChangePassword: false },
    });
    await this.revokeAllRefreshTokens(nik);

    return this.generateTokens(
      {
        nik: user.nik,
        nama: user.nama,
        roleId: user.roleId,
        mustChangePassword: false,
      },
      undefined,
      { userAgent },
    );
  }

  async sendForgotPassword({ nik, from }: ForgotPasswordRequest): Promise<string> {
    const generic =
      from === 'first'
        ? 'Kode verifikasi email telah dikirim ke email Anda'
        : 'Kode reset password telah dikirim ke email Anda';
    const user = await this.prisma.dT_USER.findUnique({ where: { nik } });
    if (!user?.email?.trim() || !user.statusActive) return generic;

    await this.prisma.lOG_FORGOT_PASSWORD.updateMany({
      where: { nik: user.nik, used: false },
      data: { used: true },
    });
    const otp = await this.createUniqueOtp();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    const token = await this.jwtService.signAsync(
      { otp, nik: user.nik, type: 'cloud_forgot' },
      {
        expiresIn: '15m' as any,
        secret: this.getAccessSecret(),
        issuer: this.getIssuer(),
      },
    );

    await this.prisma.lOG_FORGOT_PASSWORD.create({
      data: { otp, nik: user.nik, expiresAt },
    });

    await sendCloudResetPasswordEmail(user.email, token, otp, user.nama, from);
    return generic;
  }

  async verifyOtp(otp: string): Promise<{ nik: string; valid: boolean }> {
    const row = await this.prisma.lOG_FORGOT_PASSWORD.findUnique({ where: { otp } });
    if (!row || row.used || new Date() > new Date(row.expiresAt)) {
      if (row && !row.used) await this.noteOtpFailure(otp);
      throw new BadRequestException('OTP tidak valid atau sudah kedaluwarsa');
    }
    this.otpFailures.delete(otp);
    return { nik: row.nik, valid: true };
  }

  async resetPasswordWithOtp(data: CloudResetPasswordRequest): Promise<{
    message: string;
    nik: string;
    handoffToken?: string;
    tokens?: LoginResponse;
  }> {
    const { otp, newPassword, issueHandoff, autoLogin } = data;
    const row = await this.prisma.lOG_FORGOT_PASSWORD.findUnique({ where: { otp } });
    if (!row || row.used || new Date() > new Date(row.expiresAt)) {
      if (row && !row.used) await this.noteOtpFailure(otp);
      throw new BadRequestException('OTP tidak valid atau sudah kedaluwarsa');
    }
    this.otpFailures.delete(otp);

    const user = await this.prisma.dT_USER.findUnique({ where: { nik: row.nik } });
    if (!user) throw new NotFoundException('User tidak ditemukan');
    if (!user.statusActive) throw new SuspendedUserException();

    const password = encodePassword(newPassword);
    const claimed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.lOG_FORGOT_PASSWORD.updateMany({
        where: { otp, used: false, expiresAt: { gt: new Date() } },
        data: { used: true },
      });
      if (updated.count !== 1) return false;
      await tx.dT_USER.update({
        where: { nik: row.nik },
        data: { password, mustChangePassword: false, emailVerified: true },
      });
      return true;
    });
    if (!claimed) throw new BadRequestException('OTP tidak valid atau sudah kedaluwarsa');
    await this.revokeAllRefreshTokens(row.nik);

    const result: {
      message: string;
      nik: string;
      handoffToken?: string;
      tokens?: LoginResponse;
    } = {
      message: 'Password berhasil diubah',
      nik: row.nik,
    };

    if (issueHandoff) {
      result.handoffToken = await this.issueWorkspaceHandoff(row.nik);
    }

    if (autoLogin) {
      result.tokens = await this.generateTokens(
        {
          nik: user.nik,
          nama: user.nama,
          roleId: user.roleId,
          mustChangePassword: false,
        },
        undefined,
        { userAgent: 'reset-auto-login' },
      );
    }

    return result;
  }

  /** One-time JWT (~3m) stored as LOG_REFRESH_TOKEN row with userAgent=handoff */
  async issueWorkspaceHandoff(nik: string): Promise<string> {
    const user = await this.prisma.dT_USER.findUnique({ where: { nik } });
    if (!user || !user.statusActive) throw new UnauthorizedException('User tidak valid');

    const jti = randomUUID();
    const family = randomUUID();
    const expiresAt = new Date(Date.now() + 3 * 60 * 1000);

    await this.prisma.lOG_REFRESH_TOKEN.create({
      data: {
        id: jti,
        nik,
        family,
        isRevoked: false,
        expiresAt,
        userAgent: 'handoff',
      },
    });

    return this.jwtService.signAsync(
      {
        nik,
        jti,
        family,
        type: 'cloud_workspace_handoff',
      },
      {
        expiresIn: '3m' as any,
        secret: this.getAccessSecret(),
        issuer: this.getIssuer(),
      },
    );
  }

  async redeemWorkspaceHandoff(
    handoffToken: string,
    userAgent?: string,
  ): Promise<LoginResponse> {
    let payload: {
      nik?: string;
      jti?: string;
      family?: string;
      type?: string;
    };
    try {
      payload = await this.jwtService.verifyAsync(handoffToken, {
        secret: this.getAccessSecret(),
        issuer: this.getIssuer(),
      });
    } catch {
      throw new UnauthorizedException('Handoff token tidak valid atau kedaluwarsa');
    }

    if (
      !payload ||
      payload.type !== 'cloud_workspace_handoff' ||
      !payload.nik ||
      !payload.jti
    ) {
      throw new UnauthorizedException('Handoff token tidak valid');
    }

    const record = await this.prisma.lOG_REFRESH_TOKEN.findUnique({
      where: { id: payload.jti },
    });
    if (
      !record ||
      record.isRevoked ||
      record.userAgent !== 'handoff' ||
      record.nik !== payload.nik ||
      new Date() > new Date(record.expiresAt)
    ) {
      throw new UnauthorizedException('Handoff token sudah dipakai atau kedaluwarsa');
    }

    const claimed = await this.prisma.lOG_REFRESH_TOKEN.updateMany({
      where: {
        id: record.id,
        isRevoked: false,
        userAgent: 'handoff',
        nik: payload.nik,
        expiresAt: { gt: new Date() },
      },
      data: { isRevoked: true },
    });
    if (claimed.count !== 1) {
      throw new UnauthorizedException('Handoff token sudah dipakai atau kedaluwarsa');
    }

    const user = await this.prisma.dT_USER.findUnique({ where: { nik: payload.nik } });
    if (!user || !user.statusActive) throw new UnauthorizedException('User tidak valid');

    return this.generateTokens(
      {
        nik: user.nik,
        nama: user.nama,
        roleId: user.roleId,
        mustChangePassword: !!user.mustChangePassword,
      },
      undefined,
      { userAgent: userAgent || 'workspace-handoff' },
    );
  }

  async revokeToken(refreshToken: string): Promise<void> {
    let payload: RefreshTokenPayload;
    try {
      payload = await this.jwtService.verifyAsync<RefreshTokenPayload>(refreshToken, {
        secret: this.getRefreshSecret(),
        issuer: this.getIssuer(),
        ignoreExpiration: true,
      });
    } catch {
      return;
    }
    const family = payload?.family;
    if (payload?.type !== 'refresh' || typeof family !== 'string' || !family || family.length > 64) {
      return;
    }
    await this.prisma.lOG_REFRESH_TOKEN.updateMany({
      where: { family },
      data: { isRevoked: true },
    });
  }

  private async noteOtpFailure(otp: string): Promise<void> {
    const n = (this.otpFailures.get(otp) ?? 0) + 1;
    if (n < 5) {
      this.otpFailures.set(otp, n);
      return;
    }
    this.otpFailures.delete(otp);
    await this.prisma.lOG_FORGOT_PASSWORD
      .update({ where: { otp }, data: { used: true } })
      .catch(() => undefined);
  }

  private async createUniqueOtp(): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const otp = randomInt(100000, 1000000).toString();
      const existing = await this.prisma.lOG_FORGOT_PASSWORD.findUnique({ where: { otp } });
      if (!existing) return otp;
    }
    throw new BadRequestException('Gagal membuat OTP');
  }

  async userInfo(nik: string): Promise<GetInfoUserResponse> {
    const dbUser = await this.prisma.dT_USER.findUnique({
      where: { nik },
      select: {
        nik: true,
        nama: true,
        roleId: true,
        photo: true,
        mustChangePassword: true,
        quota: { select: { limitBytes: true, usedBytes: true } },
      },
    });
    if (!dbUser) throw new NotFoundException('User not found');

    return {
      nik: dbUser.nik,
      nama: dbUser.nama,
      roleId: dbUser.roleId,
      photo: dbUser.photo,
      mustChangePassword: !!dbUser.mustChangePassword,
      quota: dbUser.quota
        ? {
            limitBytes: dbUser.quota.limitBytes.toString(),
            usedBytes: dbUser.quota.usedBytes.toString(),
          }
        : undefined,
    };
  }

  /** Soft probe — never throws; used by FE so unbound Cloud does not spam 401. */
  async connectionStatus(
    accessToken?: string,
  ): Promise<{ connected: boolean; user?: GetInfoUserResponse }> {
    if (!accessToken?.trim()) return { connected: false };
    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(accessToken, {
        secret: this.getAccessSecret(),
        issuer: this.getIssuer(),
      });
      if (payload.type !== 'access') {
        return { connected: false };
      }
      const userInDb = await this.prisma.dT_USER.findUnique({
        where: { nik: payload.nik },
        select: { statusActive: true },
      });
      if (!userInDb?.statusActive) return { connected: false };
      const user = await this.userInfo(payload.nik);
      return { connected: true, user };
    } catch {
      return { connected: false };
    }
  }
}
