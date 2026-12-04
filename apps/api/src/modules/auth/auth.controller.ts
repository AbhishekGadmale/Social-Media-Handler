import {
  Controller,
  Post,
  Get,
  Delete,
  Param,
  Body,
  Req,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
  BadRequestException,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { AuthService, InvalidCredentialsException } from './auth.service';
import type { Response, Request } from 'express';
import { AuthGuard } from './guards/auth.guard';
import { WorkspaceGuard } from './guards/workspace.guard';
import { PermissionGuard } from './guards/permission.guard';
import { RequirePermission } from './decorators/permission.decorator';
import { CurrentUser } from './decorators/user.decorator';
import type { User } from '@agency-os/database';
import { WorkspaceMemberRepository } from '@agency-os/database';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import * as crypto from 'crypto';
import { LoginDto } from './dto/login.dto';
import { SignupDto } from './dto/signup.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { GoogleSignInDto } from './dto/google-sign-in.dto';

import { RateLimitPolicies } from '../core/rate-limit.policies';

import { AuditAction } from '@agency-os/database';
import { AuditService } from '../core/audit.service';
import { TurnstileService } from './turnstile.service';
import { GoogleTokenVerifierService } from './google-token-verifier.service';
import { resolveCookieDomain } from '../../config/cookie-domain';

@Controller('v1/auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly memberRepo: WorkspaceMemberRepository,
    private readonly auditService: AuditService,
    private readonly turnstileService: TurnstileService,
    private readonly googleTokenVerifierService: GoogleTokenVerifierService,
  ) {}

  @Throttle({ default: RateLimitPolicies.auth })
  @Post('signup')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  @HttpCode(HttpStatus.CREATED)
  async signup(@Body() body: SignupDto, @Req() req: Request) {
    const isProduction = process.env.NODE_ENV === 'production';
    const isSecureRequest = Boolean(req.secure);
    const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP_AUTH === 'true';

    if (isProduction && !isSecureRequest && !allowInsecureHttp) {
      throw new BadRequestException(
        'HTTPS is required for registration in production environments. Please configure TLS on your reverse proxy or custom domain.',
      );
    }

    const turnstileOk = await this.turnstileService.verify(
      body.turnstileToken,
      req.ip,
    );
    if (!turnstileOk) {
      throw new BadRequestException(
        'Bot verification failed. Please try again.',
      );
    }

    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];
    return this.authService.signup(body, requestId, { ipAddress, userAgent });
  }

  @Throttle({ default: RateLimitPolicies.auth })
  @Post('verify-email')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  @HttpCode(HttpStatus.OK)
  async verifyEmail(@Body() body: VerifyEmailDto, @Req() req: Request) {
    const isProduction = process.env.NODE_ENV === 'production';
    const isSecureRequest = Boolean(req.secure);
    const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP_AUTH === 'true';

    if (isProduction && !isSecureRequest && !allowInsecureHttp) {
      throw new BadRequestException(
        'HTTPS is required for email verification in production environments. Please configure TLS on your reverse proxy or custom domain.',
      );
    }

    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];
    return this.authService.verifyEmail(body.token, requestId, {
      ipAddress,
      userAgent,
    });
  }

  @Throttle({ default: RateLimitPolicies.auth })
  @Post('resend-verification')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  @HttpCode(HttpStatus.OK)
  async resendVerification(
    @Body() body: ResendVerificationDto,
    @Req() req: Request,
  ) {
    const isProduction = process.env.NODE_ENV === 'production';
    const isSecureRequest = Boolean(req.secure);
    const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP_AUTH === 'true';

    if (isProduction && !isSecureRequest && !allowInsecureHttp) {
      throw new BadRequestException(
        'HTTPS is required for verification resend in production environments. Please configure TLS on your reverse proxy or custom domain.',
      );
    }

    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];
    return this.authService.resendVerification(body.email, requestId, {
      ipAddress,
      userAgent,
    });
  }

  @Throttle({ default: RateLimitPolicies.auth })
  @Post('forgot-password')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  @HttpCode(HttpStatus.OK)
  async forgotPassword(@Body() body: ForgotPasswordDto, @Req() req: Request) {
    const isProduction = process.env.NODE_ENV === 'production';
    const isSecureRequest = Boolean(req.secure);
    const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP_AUTH === 'true';

    if (isProduction && !isSecureRequest && !allowInsecureHttp) {
      throw new BadRequestException(
        'HTTPS is required for registration in production environments. Please configure TLS on your reverse proxy or custom domain.',
      );
    }

    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];
    return this.authService.forgotPassword(body.email, requestId, {
      ipAddress,
      userAgent,
    });
  }

  @Throttle({ default: RateLimitPolicies.auth })
  @Post('reset-password')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  @HttpCode(HttpStatus.OK)
  async resetPassword(@Body() body: ResetPasswordDto, @Req() req: Request) {
    const isProduction = process.env.NODE_ENV === 'production';
    const isSecureRequest = Boolean(req.secure);
    const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP_AUTH === 'true';

    if (isProduction && !isSecureRequest && !allowInsecureHttp) {
      throw new BadRequestException(
        'HTTPS is required for registration in production environments. Please configure TLS on your reverse proxy or custom domain.',
      );
    }

    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];
    return this.authService.resetPassword(
      body.token,
      body.newPassword,
      requestId,
      { ipAddress, userAgent },
    );
  }

  private getBaseCookieOptions(
    req: Request,
    httpOnly: boolean,
    domain?: string,
  ): {
    httpOnly: boolean;
    secure: boolean;
    sameSite: 'lax';
    domain?: string;
  } {
    return {
      httpOnly,
      secure: Boolean(req.secure),
      sameSite: 'lax',
      ...(domain ? { domain } : {}),
    };
  }

  private setSessionCookies(
    req: Request,
    res: Response,
    sessionId: string,
  ): void {
    const csrfToken = crypto.randomBytes(32).toString('hex');
    const maxAge = 7 * 24 * 60 * 60 * 1000; // 7 days
    const domain = resolveCookieDomain();

    res.cookie('session', sessionId, {
      ...this.getBaseCookieOptions(req, true, domain),
      maxAge,
    });
    res.cookie('csrfToken', csrfToken, {
      ...this.getBaseCookieOptions(req, false, domain),
      maxAge,
    });

    // Purge any pre-existing host-only cookies when issuing shared-domain cookies
    // so cookie-parser does not read an older host-only value first.
    if (domain && (req.cookies?.session || req.cookies?.csrfToken)) {
      res.clearCookie('session', this.getBaseCookieOptions(req, true));
      res.clearCookie('csrfToken', this.getBaseCookieOptions(req, false));
    }
  }

  private clearSessionCookies(req: Request, res: Response): void {
    const domain = resolveCookieDomain();
    res.clearCookie('session', this.getBaseCookieOptions(req, true, domain));
    res.clearCookie('csrfToken', this.getBaseCookieOptions(req, false, domain));
    if (domain) {
      res.clearCookie('session', this.getBaseCookieOptions(req, true));
      res.clearCookie('csrfToken', this.getBaseCookieOptions(req, false));
    }
  }

  @Throttle({ default: RateLimitPolicies.auth })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() body: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const isProduction = process.env.NODE_ENV === 'production';
    const isSecureRequest = Boolean(req.secure);
    const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP_AUTH === 'true';

    // In production/staging, authentication requires a verified HTTPS connection.
    // Reject unencrypted HTTP requests before credential verification, session creation,
    // audit logging, or cookie issuance to prevent credential oracles and side effects,
    // unless the explicit, test-only override ALLOW_INSECURE_HTTP_AUTH=true is set.
    if (isProduction && !isSecureRequest && !allowInsecureHttp) {
      throw new BadRequestException(
        'HTTPS is required for authentication in production environments. Please configure TLS on your reverse proxy or custom domain.',
      );
    }

    const { email, password } = body;
    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];
    let sessionId: string;
    let user: User;

    try {
      const result = await this.authService.login(email, password, {
        ipAddress,
        userAgent,
      });
      sessionId = result.sessionId;
      user = result.user;

      this.auditService.logActionBestEffort({
        action: AuditAction.AUTH_LOGIN_SUCCEEDED,
        actorId: user.id,
        targetType: 'User',
        targetId: user.id,
        requestId,
        ipAddress,
        userAgent,
      });
    } catch (e) {
      if (e instanceof InvalidCredentialsException) {
        this.auditService.logActionBestEffort({
          action: AuditAction.AUTH_LOGIN_FAILED,
          targetType: 'User',
          ...(e.resolvedUserId ? { targetId: e.resolvedUserId } : {}),
          requestId,
          ipAddress,
          userAgent,
          metadata: { reason: e.reason },
        });
      } else {
        this.auditService.logActionBestEffort({
          action: AuditAction.AUTH_LOGIN_FAILED,
          targetType: 'User',
          requestId,
          ipAddress,
          userAgent,
          metadata: { reason: 'INTERNAL_ERROR' },
        });
      }
      throw e;
    }

    this.setSessionCookies(req, res, sessionId);

    return { message: 'Logged in successfully' };
  }

  @Throttle({ default: RateLimitPolicies.auth })
  @Post('google')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  @HttpCode(HttpStatus.OK)
  async googleSignIn(
    @Body() body: GoogleSignInDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const isProduction = process.env.NODE_ENV === 'production';
    const isSecureRequest = Boolean(req.secure);
    const allowInsecureHttp = process.env.ALLOW_INSECURE_HTTP_AUTH === 'true';

    if (isProduction && !isSecureRequest && !allowInsecureHttp) {
      throw new BadRequestException(
        'HTTPS is required for authentication in production environments. Please configure TLS on your reverse proxy or custom domain.',
      );
    }

    const verifiedUser = await this.googleTokenVerifierService.verify(
      body.credential,
    );

    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];

    const result = await this.authService.googleSignIn(
      verifiedUser,
      body.termsAccepted,
      { ipAddress, userAgent },
      requestId,
      body.ageConfirmed,
    );

    this.setSessionCookies(req, res, result.sessionId);

    return { message: 'Logged in successfully' };
  }

  @UseGuards(AuthGuard)
  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const sessionId = req.cookies?.session as string | undefined;
    const requestId = (req as any).id;
    const user = (req as any).user as User | undefined;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];

    if (sessionId) {
      await this.authService.logout(sessionId);
    }

    if (user) {
      this.auditService.logActionBestEffort({
        action: AuditAction.AUTH_LOGOUT,
        actorId: user.id,
        targetType: 'User',
        targetId: user.id,
        requestId,
        ipAddress,
        userAgent,
      });
    }

    this.clearSessionCookies(req, res);
    return { message: 'Logged out successfully' };
  }

  @UseGuards(AuthGuard)
  @Throttle({ default: RateLimitPolicies.auth })
  @Post('change-password')
  @UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
  @HttpCode(HttpStatus.OK)
  async changePassword(
    @Body() body: ChangePasswordDto,
    @CurrentUser() user: User,
    @Req() req: Request,
  ) {
    const { currentPassword, newPassword } = body;
    const sessionId = req.cookies?.session as string;
    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];

    try {
      const result = await this.authService.changePassword(
        user.id,
        currentPassword,
        newPassword,
        sessionId,
      );

      this.auditService.logActionBestEffort({
        action: AuditAction.AUTH_PASSWORD_CHANGED,
        actorId: user.id,
        targetType: 'User',
        targetId: user.id,
        requestId,
        ipAddress,
        userAgent,
        metadata: result?.sessionCleanupDeferred
          ? { sessionCleanupDeferred: true }
          : undefined,
      });

      if (result?.sessionCleanupDeferred) {
        return {
          message:
            result.message ||
            'Password changed successfully, but terminating other active sessions failed. Stale sessions will be invalidated on their next request via security epoch enforcement.',
          sessionCleanupDeferred: true,
        };
      }

      return { message: 'Password changed successfully' };
    } catch (e) {
      this.auditService.logActionBestEffort({
        action: AuditAction.AUTH_PASSWORD_CHANGE_FAILED,
        actorId: user.id,
        targetType: 'User',
        targetId: user.id,
        requestId,
        ipAddress,
        userAgent,
        metadata: {
          reason:
            e instanceof InvalidCredentialsException
              ? e.reason
              : e instanceof Error
                ? e.message
                : 'UNKNOWN_ERROR',
        },
      });
      throw e;
    }
  }

  @UseGuards(AuthGuard)
  @Throttle({ default: RateLimitPolicies.auth })
  @Post('sessions/revoke-all')
  @HttpCode(HttpStatus.OK)
  async revokeAllSessions(
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];

    await this.authService.revokeAllUserSessions(user.id);

    this.auditService.logActionBestEffort({
      action: AuditAction.AUTH_REVOKE_ALL_SESSIONS,
      actorId: user.id,
      targetType: 'User',
      targetId: user.id,
      requestId,
      ipAddress,
      userAgent,
    });

    this.clearSessionCookies(req, res);

    return { message: 'All sessions revoked successfully' };
  }

  @UseGuards(AuthGuard)
  @Get('sessions')
  async getSessions(@CurrentUser() user: User, @Req() req: Request) {
    const currentSessionId = req.cookies?.session;
    const sessions = await this.authService.listSessions(
      user.id,
      currentSessionId,
    );
    return { sessions };
  }

  @UseGuards(AuthGuard)
  @Throttle({ default: RateLimitPolicies.auth })
  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.OK)
  async revokeSession(
    @Param('sessionId') sessionId: string,
    @CurrentUser() user: User,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const requestId = (req as any).id;
    const ipAddress = req.ip;
    const userAgent = req.headers?.['user-agent'];

    await this.authService.revokeSession(user.id, sessionId);

    this.auditService.logActionBestEffort({
      action: AuditAction.AUTH_SESSION_REVOKED,
      actorId: user.id,
      targetType: 'User',
      targetId: user.id,
      requestId,
      ipAddress,
      userAgent,
      metadata: { revokedSessionId: sessionId },
    });

    if (sessionId === req.cookies?.session) {
      this.clearSessionCookies(req, res);
    }

    return { message: 'Session revoked successfully' };
  }

  @UseGuards(AuthGuard)
  @Get('me')
  async getMe(@CurrentUser() user: User) {
    // Return user + workspace memberships
    const memberships = await this.memberRepo.findMembershipsByUserId(user.id);

    // Exclude password

    const { hashedPassword: _hashedPassword, ...userWithoutPassword } = user;

    return {
      user: {
        ...userWithoutPassword,
        emailVerified: Boolean(user.emailVerified),
      },
      memberships,
    };
  }
}

// A test controller to verify Workspace and Permission guards
@Controller('v1/workspaces')
export class WorkspaceTestController {
  @UseGuards(AuthGuard, WorkspaceGuard, PermissionGuard)
  @RequirePermission('posts.create/edit')
  @Post(':workspaceId/test-posts')
  @HttpCode(HttpStatus.OK)
  createPost() {
    return { message: 'Post created' };
  }
}
