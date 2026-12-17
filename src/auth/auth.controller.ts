import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Response, Request } from 'express';
import { AuthService } from './auth.service';
import { CommonResponse } from '../common/commonResponse';
import { LoginRequest } from './dto/request/loginRequest';
import { LoginResponse } from './dto/response/loginResponse';
import { RefreshTokenRequest } from './dto/request/refreshTokenRequest';
import { AuthGuard } from '../security/authGuard';
import { DT_USER } from '@prisma/client';
import { ForgotPwRequest } from './dto/request/forgotPwRequest';
import { ResetPwRequest } from './dto/request/resetPwRequest';
import { SetupEmailRequest } from './dto/request/setupEmailRequest';
import { SetupOtpRequest } from './dto/request/setupOtpRequest';
import { SetupPasswordRequest } from './dto/request/setupPasswordRequest';
import { handleException } from '../utils/handleException';

const AUTH_HITS = new Map<string, { n: number; reset: number }>();

@Controller('api/auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  private clientKey(req: Request, suffix: string): string {
    const xf = req.headers['x-forwarded-for'];
    const ip =
      (typeof xf === 'string' ? xf.split(',')[0]?.trim() : undefined) ||
      req.ip ||
      req.socket.remoteAddress ||
      'unknown';
    return `${ip}:${suffix}`;
  }

  private throttle(key: string, limit: number, windowMs: number) {
    const now = Date.now();
    const row = AUTH_HITS.get(key);
    if (!row || row.reset < now) {
      AUTH_HITS.set(key, { n: 1, reset: now + windowMs });
      return;
    }
    row.n += 1;
    if (row.n > limit) {
      throw new HttpException('Terlalu banyak percobaan. Coba lagi nanti.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private setAuthCookies(res: Response, tokens: LoginResponse) {
    const isProd = process.env.NODE_ENV === 'production';

    // Access Token: 15 menit
    res.cookie('access_token', tokens.token, {
      path: '/',
      httpOnly: true,
      secure: isProd,
      sameSite: 'lax',
      maxAge: 1000 * 60 * 15,
    });

    // Refresh Token: 7 hari
    if (tokens.refreshToken) {
      res.cookie('refresh_token', tokens.refreshToken, {
        path: '/',
        httpOnly: true,
        secure: isProd,
        sameSite: 'lax',
        maxAge: 1000 * 60 * 60 * 24 * 7,
      });
    }
  }

  private clearAuthCookies(res: Response) {
    const isProd = process.env.NODE_ENV === 'production';
    const clearOpts = {
      path: '/',
      httpOnly: true,
      secure: isProd,
      sameSite: 'lax' as const,
    };
    res.clearCookie('access_token', clearOpts);
    res.clearCookie('refresh_token', clearOpts);
  }

  /** Cookies carry tokens; keep only non-secret fields in JSON body. */
  private publicAuthPayload(tokens: LoginResponse) {
    return { setupStep: tokens.setupStep ?? null };
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() request: LoginRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      this.throttle(this.clientKey(req, 'login'), 20, 60_000);
      const ua = req.headers['user-agent'];
      const result: LoginResponse = await this.authService.validateUser(
        request,
        typeof ua === 'string' ? ua : undefined,
      );
      this.setAuthCookies(res, result);

      return new CommonResponse('Login Successful', HttpStatus.OK, this.publicAuthPayload(result));
    } catch ({ message }) {
      return handleException(message as string);
    }
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Req() req: Request,
    @Body() body: RefreshTokenRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      this.throttle(this.clientKey(req, 'refresh'), 60, 60_000);
      const cookieToken = (req.cookies as Record<string, string>)?.['refresh_token'];
      const headerToken =
        (req.headers['x-refresh-token'] as string) ||
        (req.headers['authorization']?.startsWith('Bearer ')
          ? req.headers['authorization'].slice(7).trim()
          : undefined);
      const bodyToken = body?.refreshToken;

      const tokenToVerify = cookieToken || headerToken || bodyToken;

      if (!tokenToVerify) {
        throw new UnauthorizedException('Refresh token not found');
      }

      const result = await this.authService.refreshToken(tokenToVerify);
      this.setAuthCookies(res, result);

      return new CommonResponse(
        'Token refreshed successfully',
        HttpStatus.OK,
        this.publicAuthPayload(result),
      );
    } catch (err) {
      // Clear cookies on refresh failure (e.g. reuse detected or token expired)
      this.clearAuthCookies(res);
      if (err instanceof UnauthorizedException || err?.status === 401) {
        throw err;
      }
      return handleException((err as Error).message);
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Req() req: Request,
    @Body() body: RefreshTokenRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      const cookieToken = (req.cookies as Record<string, string>)?.['refresh_token'];
      const headerToken =
        (req.headers['x-refresh-token'] as string) ||
        (req.headers['authorization']?.startsWith('Bearer ')
          ? req.headers['authorization'].slice(7).trim()
          : undefined);
      const bodyToken = body?.refreshToken;
      const token = cookieToken || headerToken || bodyToken;

      if (token) {
        await this.authService.revokeToken(token);
      }

      this.clearAuthCookies(res);

      return new CommonResponse(
        'Logged out successfully',
        HttpStatus.OK,
        'Logged out successfully',
      );
    } catch ({ message }) {
      return handleException(message as string);
    }
  }

  @UseGuards(AuthGuard)
  @Get('user-info')
  async getUserInfo(@Req() request: Request) {
    const user = request['user'] as DT_USER;
    const userInfo = await this.authService.userInfo(user.nik);
    return new CommonResponse('Welcome', HttpStatus.OK, userInfo);
  }

  /**
   * Issue a short-lived token for Socket.IO auth.
   * Called same-origin via Next rewrite so httpOnly access_token cookie is sent.
   */
  @UseGuards(AuthGuard)
  @Get('ws-ticket')
  async getWsTicket(@Req() request: Request) {
    const user = request['user'] as { nik: string; nama: string; roleId: string };
    const token = await this.authService.issueWsTicket({
      nik: user.nik,
      nama: user.nama,
      roleId: user.roleId,
    });
    return new CommonResponse('WS ticket issued', HttpStatus.OK, {
      token,
      expiresIn: 300,
    });
  }

  /** Short-lived Bearer untuk upload langsung ke BE (bypass Vercel body limit). */
  @UseGuards(AuthGuard)
  @Get('upload-ticket')
  async getUploadTicket(@Req() request: Request) {
    const user = request['user'] as { nik: string; nama: string; roleId: string };
    const token = await this.authService.issueUploadTicket({
      nik: user.nik,
      nama: user.nama,
      roleId: user.roleId,
    });
    return new CommonResponse('Upload ticket issued', HttpStatus.OK, {
      token,
      expiresIn: 900,
    });
  }

  @UseGuards(AuthGuard)
  @Post('setup/email')
  @HttpCode(HttpStatus.OK)
  async setupEmail(@Req() request: Request, @Body() body: SetupEmailRequest) {
    try {
      const user = request['user'] as { nik: string };
      const result = await this.authService.sendSetupEmail(user.nik, body.email);
      return new CommonResponse(result, HttpStatus.OK, result);
    } catch ({ message }) {
      return handleException(message as string);
    }
  }

  @UseGuards(AuthGuard)
  @Post('setup/verify-otp')
  @HttpCode(HttpStatus.OK)
  async setupVerifyOtp(
    @Req() request: Request,
    @Body() body: SetupOtpRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      this.throttle(this.clientKey(request, 'setup-otp'), 10, 60_000);
      const user = request['user'] as { nik: string };
      const result = await this.authService.verifySetupOtp(user.nik, body.otp);
      this.setAuthCookies(res, result);
      return new CommonResponse('Email terverifikasi', HttpStatus.OK, this.publicAuthPayload(result));
    } catch ({ message }) {
      return handleException(message as string);
    }
  }

  @UseGuards(AuthGuard)
  @Post('setup/password')
  @HttpCode(HttpStatus.OK)
  async setupPassword(
    @Req() request: Request,
    @Body() body: SetupPasswordRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    try {
      this.throttle(this.clientKey(request, 'setup-password'), 10, 60_000);
      const user = request['user'] as { nik: string };
      const result = await this.authService.completeSetupPassword(user.nik, body.password);
      this.setAuthCookies(res, result);
      return new CommonResponse('Password diperbarui', HttpStatus.OK, this.publicAuthPayload(result));
    } catch ({ message }) {
      return handleException(message as string);
    }
  }

  @Post('forgot-password')
  async sendOtpResetPw(@Req() req: Request, @Body() request: ForgotPwRequest) {
    try {
      this.throttle(this.clientKey(req, 'forgot'), 5, 60_000);
      const result = await this.authService.sendForgotPw(request);
      return new CommonResponse('Check your email', HttpStatus.OK, result);
    } catch ({ message }) {
      return handleException(message as string);
    }
  }

  @Post('reset-password')
  async resetPw(@Req() req: Request, @Body() request: ResetPwRequest) {
    try {
      this.throttle(this.clientKey(req, 'reset'), 10, 60_000);
      const result = await this.authService.resetPw(request);
      return new CommonResponse(result, HttpStatus.OK, result);
    } catch ({ message }) {
      return handleException(message as string);
    }
  }
}
