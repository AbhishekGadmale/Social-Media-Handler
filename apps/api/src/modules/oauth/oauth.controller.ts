import {
  Controller,
  Post,
  Get,
  Param,
  Query,
  UseGuards,
  Req,
  Res,
  ForbiddenException,
  NotFoundException,
  BadRequestException,
  HttpCode,
  ParseUUIDPipe,
  Body,
  ValidationPipe,
  createParamDecorator,
  ExecutionContext,
} from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { ParseSocialProviderPipe } from './pipes/parse-social-provider.pipe';
import { OAuthService, OAuthWorkspaceConflictException } from './oauth.service';
import { AuthGuard } from '../auth/guards/auth.guard';
import { WorkspaceGuard } from '../auth/guards/workspace.guard';
import { PermissionGuard } from '../auth/guards/permission.guard';
import { WorkspaceWritableGuard } from '../billing/guards/workspace-writable.guard';
import { RequirePermission } from '../auth/decorators/permission.decorator';
import type { Request, Response } from 'express';
import { SocialProvider } from '@agency-os/database';

import { OAuthCallbackQueryDto } from './dto/oauth-callback-query.dto';
import { OAuthDiscoverySelectDto } from './dto/oauth-discovery-select.dto';

import { Throttle } from '@nestjs/throttler';
import { RateLimitPolicies } from '../core/rate-limit.policies';

import { AuditAction } from '@agency-os/database';
import { AuditService } from '../core/audit.service';
import { getPublicApiUrl } from '../../config/public-url';
import { getOrCreateCorrelationId } from '../core/correlation-id.utils';

const OAuthCallbackQuery = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext) =>
    ctx.switchToHttp().getRequest<Request>().query,
);

@Controller()
export class OAuthController {
  constructor(
    private readonly oauthService: OAuthService,
    private readonly auditService: AuditService,
    @InjectPinoLogger(OAuthController.name)
    private readonly logger: PinoLogger,
  ) {}

  @Throttle({ default: RateLimitPolicies.expensive })
  @Post('v1/workspaces/:workspaceId/oauth/:provider/connect')
  @UseGuards(AuthGuard, WorkspaceGuard, PermissionGuard, WorkspaceWritableGuard)
  @RequirePermission('accounts.connect')
  async connectProvider(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('provider', ParseSocialProviderPipe)
    provider: SocialProvider,
    @Query('scopes') scopesQuery: string | undefined,
    @Req() req: Request,
  ) {
    const userId = req.user!.id;
    const apiPublicUrl = getPublicApiUrl();
    const redirectUri = `${apiPublicUrl}/api/v1/oauth/${provider.toLowerCase()}/callback`;
    const requestedScopes = scopesQuery
      ? scopesQuery
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const url = await this.oauthService.generateAuthUrl(
      provider,
      userId,
      workspaceId,
      redirectUri,
      requestedScopes,
    );

    this.auditService.logActionBestEffort({
      action: AuditAction.OAUTH_CONNECTION_STARTED,
      workspaceId,
      actorId: userId,
      targetType: 'SocialProvider',
      targetId: provider,
      requestId: getOrCreateCorrelationId(req),
      ipAddress: req.ip,
      userAgent: req.headers?.['user-agent'],
      metadata: { provider },
    });

    return { url };
  }

  @Get('v1/oauth/:provider/callback')
  @UseGuards(AuthGuard) // Only requires AuthGuard, we validate user/workspace via state
  async callbackProvider(
    @Param('provider', ParseSocialProviderPipe)
    provider: SocialProvider,
    // Providers (e.g. Google/YouTube) append undocumented params like authuser/prompt.
    // Custom decorator bypasses the global forbidNonWhitelisted pipe (validateCustomDecorators: false)
    // so only this route strips unknown query keys while keeping strict DTO validation.
    @OAuthCallbackQuery(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: false,
        validateCustomDecorators: true,
      }),
    )
    query: OAuthCallbackQueryDto,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const { code, state, error, error_description } = query;
    const requestId = getOrCreateCorrelationId(req);

    if (req.user && !req.user.emailVerified) {
      throw new ForbiddenException(
        'Email verification required to access workspaces',
      );
    }

    const userId = req.user!.id;

    if (error) {
      this.auditService.logActionBestEffort({
        action: AuditAction.OAUTH_CONNECTION_FAILED,
        actorId: userId,
        targetType: 'SocialProvider',
        targetId: provider,
        requestId,
        ipAddress: req.ip,
        userAgent: req.headers?.['user-agent'],
        metadata: {
          provider,
          reason: 'OAUTH_PROVIDER_DENIED',
          ...(error_description ? { errorDescription: error_description } : {}),
        },
      });
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      return res.redirect(`${frontendUrl}/dashboard?error=oauth_failed`);
    }

    if (!code || !state) {
      const reason =
        !code && !state
          ? 'MISSING_CODE_AND_STATE'
          : !code
            ? 'MISSING_CODE'
            : 'MISSING_STATE';

      this.auditService.logActionBestEffort({
        action: AuditAction.OAUTH_CONNECTION_FAILED,
        actorId: userId,
        targetType: 'SocialProvider',
        targetId: provider,
        requestId,
        ipAddress: req.ip,
        userAgent: req.headers?.['user-agent'],
        metadata: {
          provider,
          reason,
        },
      });

      throw new ForbiddenException('Missing code or state');
    }

    const apiPublicUrl = getPublicApiUrl();
    const redirectUri = `${apiPublicUrl}/api/v1/oauth/${provider.toLowerCase()}/callback`;

    try {
      const result = await this.oauthService.handleOAuthCallback(
        provider,
        userId,
        state,
        code,
        redirectUri,
        requestId,
      );

      if (result.requiresSelection) {
        const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
        return res.redirect(
          `${frontendUrl}/${result.workspaceId}/accounts/discovery?id=${result.discoveryId}`,
        );
      }

      const { workspaceId, socialAccountId, isNew } = result;

      this.auditService.logActionBestEffort({
        action: isNew
          ? AuditAction.OAUTH_CONNECTION_SUCCEEDED
          : AuditAction.OAUTH_RECONNECTED,
        workspaceId,
        actorId: userId,
        targetType: 'SocialAccount',
        targetId: socialAccountId,
        requestId,
        ipAddress: req.ip,
        userAgent: req.headers?.['user-agent'],
        metadata: { provider },
      });

      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      return res.redirect(`${frontendUrl}/${workspaceId}/accounts`);
    } catch (err: any) {
      const isWorkspaceConflict =
        err instanceof OAuthWorkspaceConflictException;
      this.logger.error(
        {
          event: 'oauth.connection_failed',
          provider,
          errorClass: err?.name,
          errorCode: err?.statusCode || err?.code,
          errorMessage: err?.message,
          requestId,
        },
        'OAuth connection failed',
      );
      this.auditService.logActionBestEffort({
        action: AuditAction.OAUTH_CONNECTION_FAILED,
        ...(isWorkspaceConflict ? { workspaceId: err.workspaceId } : {}),
        actorId: userId,
        targetType: 'SocialProvider',
        targetId: provider,
        requestId,
        ipAddress: req.ip,
        userAgent: req.headers?.['user-agent'],
        metadata: {
          provider,
          reason: isWorkspaceConflict
            ? 'ACCOUNT_ALREADY_CONNECTED'
            : 'OAUTH_CALLBACK_FAILED',
          errorMessage: err?.message,
        },
      });
      const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
      if (isWorkspaceConflict) {
        return res.redirect(
          `${frontendUrl}/${err.workspaceId}/accounts?error=account_already_connected`,
        );
      }
      return res.redirect(`${frontendUrl}/dashboard?error=oauth_failed`);
    }
  }

  @Get('v1/workspaces/:workspaceId/oauth/discoveries/:discoveryId')
  @UseGuards(AuthGuard, WorkspaceGuard, PermissionGuard)
  @RequirePermission('accounts.connect')
  async getDiscoverySession(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('discoveryId', ParseUUIDPipe) discoveryId: string,
    @Req() req: Request,
  ) {
    const userId = req.user!.id;
    const session = await this.oauthService.readDiscovery(discoveryId);
    if (
      !session ||
      session.userId !== userId ||
      session.workspaceId !== workspaceId
    ) {
      throw new NotFoundException('Discovery session not found or expired');
    }

    return {
      id: session.discoveryId,
      provider: session.provider,
      profiles: session.profiles.map((p) => ({
        id: p.profile.id,
        name: p.profile.name,
        avatarUrl: p.profile.avatarUrl,
        provider: p.profile.provider,
      })),
    };
  }

  @Post('v1/workspaces/:workspaceId/oauth/discoveries/:discoveryId/select')
  @UseGuards(AuthGuard, WorkspaceGuard, PermissionGuard, WorkspaceWritableGuard)
  @RequirePermission('accounts.connect')
  async selectDiscoveryProfiles(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('discoveryId', ParseUUIDPipe) discoveryId: string,
    @Body() dto: OAuthDiscoverySelectDto,
    @Req() req: Request,
  ) {
    const userId = req.user!.id;
    const requestId = getOrCreateCorrelationId(req);
    const { profileIds } = dto;

    const results = await this.oauthService.processDiscoverySelection(
      discoveryId,
      workspaceId,
      userId,
      profileIds,
      requestId,
    );

    for (const res of results) {
      this.auditService.logActionBestEffort({
        action: res.isNew
          ? AuditAction.OAUTH_CONNECTION_SUCCEEDED
          : AuditAction.OAUTH_RECONNECTED,
        workspaceId,
        actorId: userId,
        targetType: 'SocialAccount',
        targetId: res.accountId,
        requestId,
        ipAddress: req.ip,
        userAgent: req.headers?.['user-agent'],
        metadata: {
          provider: res.provider,
          discoveryId,
        },
      });
    }

    return { success: true };
  }

  /**
   * Meta Data Deletion Callback Endpoint
   * Public endpoint called by Meta when a user removes the app or requests data deletion.
   * Cryptographically verifies HMAC-SHA256 signature in signed_request using META_CLIENT_SECRET.
   * Purges tokens, connected accounts, metrics, and scheduled variants, returning confirmation code & status URL.
   */
  @Throttle({ default: RateLimitPolicies.baseline })
  @Post('v1/oauth/meta/data-deletion')
  @HttpCode(200)
  async metaDataDeletion(@Req() req: Request, @Body() body?: any) {
    let signedRequest = body?.signed_request;
    if (!signedRequest && typeof req.body === 'string') {
      try {
        const parsed = JSON.parse(req.body);
        signedRequest = parsed.signed_request;
      } catch {
        signedRequest = new URLSearchParams(req.body).get('signed_request');
      }
    }

    if (!signedRequest || typeof signedRequest !== 'string') {
      this.logger.warn(
        'Rejected Meta data deletion: missing signed_request parameter',
      );
      throw new BadRequestException('Missing signed_request parameter');
    }

    const requestId = getOrCreateCorrelationId(req);
    return this.oauthService.handleMetaDataDeletion(signedRequest, {
      ip: req.ip,
      userAgent: req.headers?.['user-agent'],
      requestId,
    });
  }

  /**
   * Meta Data Deletion Status Endpoint
   * Public endpoint allowing users (or automated monitors) to verify the status of a data deletion request.
   */
  @Throttle({ default: RateLimitPolicies.baseline })
  @Get('v1/oauth/meta/data-deletion/status/:code')
  async metaDataDeletionStatus(@Param('code') code: string) {
    return this.oauthService.getMetaDataDeletionStatus(code);
  }
}
