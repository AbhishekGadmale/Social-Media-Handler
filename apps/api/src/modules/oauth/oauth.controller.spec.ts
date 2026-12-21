import { Test, TestingModule } from '@nestjs/testing';
import { OAuthController } from './oauth.controller';
import { OAuthService, OAuthWorkspaceConflictException } from './oauth.service';
import {
  ExecutionContext,
  ForbiddenException,
  ValidationPipe,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { vi } from 'vitest';
import { OAuthCallbackQueryDto } from './dto/oauth-callback-query.dto';

import { AuthGuard } from '../auth/guards/auth.guard';
import { WorkspaceGuard } from '../auth/guards/workspace.guard';
import { PermissionGuard } from '../auth/guards/permission.guard';
import { WorkspaceWritableGuard } from '../billing/guards/workspace-writable.guard';
import { SocialProvider } from '@agency-os/database';

import { AuditService } from '../core/audit.service';
import { getLoggerToken } from 'nestjs-pino';
import request from 'supertest';

describe('OAuthController', () => {
  let controller: OAuthController;
  let mockOAuthService: any;
  let mockAuditService: any;
  let mockReq: any;
  let mockRes: any;

  beforeEach(async () => {
    mockOAuthService = {
      generateAuthUrl: vi.fn(),
      handleOAuthCallback: vi.fn(),
      handleMetaDataDeletion: vi.fn(),
      getMetaDataDeletionStatus: vi.fn(),
    };

    mockAuditService = {
      logAction: vi.fn(),
      logActionBestEffort: vi.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [OAuthController],
      providers: [
        {
          provide: OAuthService,
          useValue: mockOAuthService,
        },
        {
          provide: AuditService,
          useValue: mockAuditService,
        },
        {
          provide: getLoggerToken(OAuthController.name),
          useValue: {
            info: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            setContext: vi.fn(),
          },
        },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(WorkspaceWritableGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<OAuthController>(OAuthController);

    mockReq = {
      id: 'req-1',
      user: { id: 'user-123', emailVerified: true },
      protocol: 'http',
      get: vi.fn().mockReturnValue('localhost:3001'),
    };

    mockRes = {
      redirect: vi.fn(),
    };

    process.env.FRONTEND_URL = 'http://localhost:3000';
    delete process.env.API_PUBLIC_URL;
  });

  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.API_PUBLIC_URL;
  });

  describe('connectProvider', () => {
    it('uses configured API_PUBLIC_URL for redirectUri and ignores Host headers', async () => {
      process.env.API_PUBLIC_URL = 'https://api.agency-os.com';
      mockReq.get.mockReturnValue('attacker.example.com');
      mockOAuthService.generateAuthUrl.mockResolvedValue(
        'https://accounts.google.com/auth',
      );

      const result = await controller.connectProvider(
        'workspace-123',
        SocialProvider.YOUTUBE,
        undefined,
        mockReq as Request,
      );

      expect(mockOAuthService.generateAuthUrl).toHaveBeenCalledWith(
        SocialProvider.YOUTUBE,
        'user-123',
        'workspace-123',
        'https://api.agency-os.com/api/v1/oauth/youtube/callback',
        undefined,
      );
      expect(result).toEqual({ url: 'https://accounts.google.com/auth' });
    });

    it('normalizes trailing slashes in API_PUBLIC_URL', async () => {
      process.env.API_PUBLIC_URL = 'https://api.agency-os.com///';
      mockOAuthService.generateAuthUrl.mockResolvedValue(
        'https://accounts.google.com/auth',
      );

      await controller.connectProvider(
        'workspace-123',
        SocialProvider.YOUTUBE,
        undefined,
        mockReq as Request,
      );

      expect(mockOAuthService.generateAuthUrl).toHaveBeenCalledWith(
        SocialProvider.YOUTUBE,
        'user-123',
        'workspace-123',
        'https://api.agency-os.com/api/v1/oauth/youtube/callback',
        undefined,
      );
    });

    it('falls back to local port in development when API_PUBLIC_URL is unset', async () => {
      delete process.env.API_PUBLIC_URL;
      mockOAuthService.generateAuthUrl.mockResolvedValue(
        'https://accounts.google.com/auth',
      );

      await controller.connectProvider(
        'workspace-123',
        SocialProvider.YOUTUBE,
        undefined,
        mockReq as Request,
      );

      expect(mockOAuthService.generateAuthUrl).toHaveBeenCalledWith(
        SocialProvider.YOUTUBE,
        'user-123',
        'workspace-123',
        'http://localhost:3001/api/v1/oauth/youtube/callback',
        undefined,
      );
    });

    it('maintains consistent callback URI construction across all providers (LinkedIn, YouTube, Meta)', async () => {
      process.env.API_PUBLIC_URL = 'https://api.agency-os.com';
      mockOAuthService.generateAuthUrl.mockResolvedValue(
        'https://provider.auth',
      );

      await controller.connectProvider(
        'workspace-123',
        SocialProvider.LINKEDIN,
        undefined,
        mockReq as Request,
      );
      expect(mockOAuthService.generateAuthUrl).toHaveBeenCalledWith(
        SocialProvider.LINKEDIN,
        'user-123',
        'workspace-123',
        'https://api.agency-os.com/api/v1/oauth/linkedin/callback',
        undefined,
      );

      await controller.connectProvider(
        'workspace-123',
        SocialProvider.FACEBOOK,
        undefined,
        mockReq as Request,
      );
      expect(mockOAuthService.generateAuthUrl).toHaveBeenCalledWith(
        SocialProvider.FACEBOOK,
        'user-123',
        'workspace-123',
        'https://api.agency-os.com/api/v1/oauth/facebook/callback',
        undefined,
      );

      await controller.connectProvider(
        'workspace-123',
        'META' as any,
        undefined,
        mockReq as Request,
      );
      expect(mockOAuthService.generateAuthUrl).toHaveBeenCalledWith(
        'META',
        'user-123',
        'workspace-123',
        'https://api.agency-os.com/api/v1/oauth/meta/callback',
        undefined,
      );
    });
  });

  describe('callbackProvider', () => {
    it('rejects unverified accounts with 403 Forbidden', async () => {
      const unverifiedReq = {
        ...mockReq,
        user: { id: 'user-unverified', emailVerified: false },
      };

      await expect(
        controller.callbackProvider(
          SocialProvider.LINKEDIN,
          { code: 'test-code', state: 'test-state' },
          unverifiedReq as Request,
          mockRes as Response,
        ),
      ).rejects.toThrow(
        new ForbiddenException(
          'Email verification required to access workspaces',
        ),
      );
      expect(mockOAuthService.handleOAuthCallback).not.toHaveBeenCalled();
    });
    it('redirects to the correct workspace accounts page on success', async () => {
      const workspaceId = 'workspace-123';
      const socialAccountId = 'account-123';
      mockOAuthService.handleOAuthCallback.mockResolvedValue({
        workspaceId,
        socialAccountId,
        isNew: true,
      });

      await controller.callbackProvider(
        SocialProvider.YOUTUBE,
        { code: 'auth-code', state: 'valid-state' },
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockOAuthService.handleOAuthCallback).toHaveBeenCalledWith(
        SocialProvider.YOUTUBE,
        'user-123',
        'valid-state',
        'auth-code',
        'http://localhost:3001/api/v1/oauth/youtube/callback',
        'req-1',
      );
      expect(mockRes.redirect).toHaveBeenCalledWith(
        `http://localhost:3000/${workspaceId}/accounts`,
      );

      // Ensure no sensitive OAuth data (tokens/code) is in redirect URL
      const redirectUrl = mockRes.redirect.mock.calls[0][0];
      expect(redirectUrl).not.toContain('auth-code');
      expect(redirectUrl).not.toContain('valid-state');
      expect(redirectUrl).not.toContain('token');

      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OAUTH_CONNECTION_SUCCEEDED',
        }),
      );
    });

    it('uses configured API_PUBLIC_URL for callback and ignores Host and X-Forwarded-Host', async () => {
      process.env.API_PUBLIC_URL = 'https://api.agency-os.com';
      mockReq.get.mockReturnValue('attacker.example.com');
      mockReq.headers = {
        host: 'attacker.example.com',
        'x-forwarded-host': 'evil.example.com',
      };

      mockOAuthService.handleOAuthCallback.mockResolvedValue({
        workspaceId: 'workspace-123',
        socialAccountId: 'account-123',
        isNew: true,
      });

      await controller.callbackProvider(
        SocialProvider.YOUTUBE,
        { code: 'auth-code', state: 'valid-state' },
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockOAuthService.handleOAuthCallback).toHaveBeenCalledWith(
        SocialProvider.YOUTUBE,
        'user-123',
        'valid-state',
        'auth-code',
        'https://api.agency-os.com/api/v1/oauth/youtube/callback',
        'req-1',
      );
    });

    it('normalizes trailing slashes in API_PUBLIC_URL during callback handling', async () => {
      process.env.API_PUBLIC_URL = 'https://api.agency-os.com///';
      mockOAuthService.handleOAuthCallback.mockResolvedValue({
        workspaceId: 'workspace-123',
        socialAccountId: 'account-123',
        isNew: true,
      });

      await controller.callbackProvider(
        SocialProvider.YOUTUBE,
        { code: 'auth-code', state: 'valid-state' },
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockOAuthService.handleOAuthCallback).toHaveBeenCalledWith(
        SocialProvider.YOUTUBE,
        'user-123',
        'valid-state',
        'auth-code',
        'https://api.agency-os.com/api/v1/oauth/youtube/callback',
        'req-1',
      );
    });

    it('maintains consistent callback URI construction across all providers during callback', async () => {
      process.env.API_PUBLIC_URL = 'https://api.agency-os.com';
      mockOAuthService.handleOAuthCallback.mockResolvedValue({
        workspaceId: 'workspace-123',
        socialAccountId: 'account-123',
        isNew: true,
      });

      await controller.callbackProvider(
        SocialProvider.LINKEDIN,
        { code: 'auth-code', state: 'valid-state' },
        mockReq as Request,
        mockRes as Response,
      );
      expect(mockOAuthService.handleOAuthCallback).toHaveBeenCalledWith(
        SocialProvider.LINKEDIN,
        'user-123',
        'valid-state',
        'auth-code',
        'https://api.agency-os.com/api/v1/oauth/linkedin/callback',
        'req-1',
      );

      await controller.callbackProvider(
        SocialProvider.FACEBOOK,
        { code: 'auth-code', state: 'valid-state' },
        mockReq as Request,
        mockRes as Response,
      );
      expect(mockOAuthService.handleOAuthCallback).toHaveBeenCalledWith(
        SocialProvider.FACEBOOK,
        'user-123',
        'valid-state',
        'auth-code',
        'https://api.agency-os.com/api/v1/oauth/facebook/callback',
        'req-1',
      );

      await controller.callbackProvider(
        'META' as any,
        { code: 'auth-code', state: 'valid-state' },
        mockReq as Request,
        mockRes as Response,
      );
      expect(mockOAuthService.handleOAuthCallback).toHaveBeenCalledWith(
        'META',
        'user-123',
        'valid-state',
        'auth-code',
        'https://api.agency-os.com/api/v1/oauth/meta/callback',
        'req-1',
      );
    });

    it('emits OAUTH_RECONNECTED when account already exists', async () => {
      const workspaceId = 'workspace-123';
      const socialAccountId = 'account-123';
      mockOAuthService.handleOAuthCallback.mockResolvedValue({
        workspaceId,
        socialAccountId,
        isNew: false,
      });

      await controller.callbackProvider(
        SocialProvider.YOUTUBE,
        { code: 'auth-code', state: 'valid-state' },
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OAUTH_RECONNECTED',
        }),
      );
    });

    it('redirects to the error page on failure with safe message', async () => {
      mockOAuthService.handleOAuthCallback.mockRejectedValue(
        new ForbiddenException('Invalid state'),
      );

      await controller.callbackProvider(
        SocialProvider.YOUTUBE,
        { code: 'auth-code', state: 'invalid-state' },
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'http://localhost:3000/dashboard?error=oauth_failed',
      );
      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OAUTH_CONNECTION_FAILED',
          metadata: expect.objectContaining({
            provider: 'YOUTUBE',
            reason: 'OAUTH_CALLBACK_FAILED',
          }),
        }),
      );
    });

    it('redirects to workspace accounts page with account_already_connected and emits OAUTH_CONNECTION_FAILED (not OAUTH_RECONNECTED) on workspace conflict', async () => {
      const workspaceB = '22222222-2222-4222-8222-222222222222';
      mockOAuthService.handleOAuthCallback.mockRejectedValue(
        new OAuthWorkspaceConflictException(workspaceB),
      );

      await controller.callbackProvider(
        SocialProvider.FACEBOOK,
        { code: 'auth-code', state: 'valid-state' },
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        `http://localhost:3000/${workspaceB}/accounts?error=account_already_connected`,
      );
      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OAUTH_CONNECTION_FAILED',
          workspaceId: workspaceB,
          actorId: 'user-123',
          metadata: expect.objectContaining({
            provider: SocialProvider.FACEBOOK,
            reason: 'ACCOUNT_ALREADY_CONNECTED',
          }),
        }),
      );
      expect(mockAuditService.logActionBestEffort).not.toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OAUTH_RECONNECTED',
        }),
      );
    });

    it('throws ForbiddenException and emits audit failure if code is missing', async () => {
      mockAuditService.logActionBestEffort.mockClear();

      await expect(
        controller.callbackProvider(
          SocialProvider.YOUTUBE,
          { code: '', state: 'sensitive-state-token' },
          mockReq as Request,
          mockRes as Response,
        ),
      ).rejects.toThrow(new ForbiddenException('Missing code or state'));

      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledTimes(1);
      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith({
        action: 'OAUTH_CONNECTION_FAILED',
        actorId: 'user-123',
        targetType: 'SocialProvider',
        targetId: SocialProvider.YOUTUBE,
        requestId: 'req-1',
        metadata: {
          provider: SocialProvider.YOUTUBE,
          reason: 'MISSING_CODE',
        },
      });

      // Verify no sensitive state parameter leaked into audit metadata
      const callArg = mockAuditService.logActionBestEffort.mock.calls[0][0];
      expect(JSON.stringify(callArg)).not.toContain('sensitive-state-token');
    });

    it('throws ForbiddenException and emits audit failure if state is missing', async () => {
      mockAuditService.logActionBestEffort.mockClear();

      await expect(
        controller.callbackProvider(
          SocialProvider.YOUTUBE,
          { code: 'sensitive-auth-code', state: '' },
          mockReq as Request,
          mockRes as Response,
        ),
      ).rejects.toThrow(new ForbiddenException('Missing code or state'));

      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledTimes(1);
      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith({
        action: 'OAUTH_CONNECTION_FAILED',
        actorId: 'user-123',
        targetType: 'SocialProvider',
        targetId: SocialProvider.YOUTUBE,
        requestId: 'req-1',
        metadata: {
          provider: SocialProvider.YOUTUBE,
          reason: 'MISSING_STATE',
        },
      });

      // Verify no sensitive auth code parameter leaked into audit metadata
      const callArg = mockAuditService.logActionBestEffort.mock.calls[0][0];
      expect(JSON.stringify(callArg)).not.toContain('sensitive-auth-code');
    });

    it('throws ForbiddenException and emits audit failure if both code and state are missing', async () => {
      mockAuditService.logActionBestEffort.mockClear();

      await expect(
        controller.callbackProvider(
          SocialProvider.YOUTUBE,
          { code: '', state: '' },
          mockReq as Request,
          mockRes as Response,
        ),
      ).rejects.toThrow(new ForbiddenException('Missing code or state'));

      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledTimes(1);
      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith({
        action: 'OAUTH_CONNECTION_FAILED',
        actorId: 'user-123',
        targetType: 'SocialProvider',
        targetId: SocialProvider.YOUTUBE,
        requestId: 'req-1',
        metadata: {
          provider: SocialProvider.YOUTUBE,
          reason: 'MISSING_CODE_AND_STATE',
        },
      });
    });

    it('emits OAUTH_PROVIDER_DENIED when callback has error in query', async () => {
      await controller.callbackProvider(
        SocialProvider.YOUTUBE,
        { error: 'access_denied' } as any,
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'http://localhost:3000/dashboard?error=oauth_failed',
      );
      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OAUTH_CONNECTION_FAILED',
          metadata: {
            provider: SocialProvider.YOUTUBE,
            reason: 'OAUTH_PROVIDER_DENIED',
          },
        }),
      );
    });

    it('handles provider-denied callback with error and error_description, carrying errorDescription in audit metadata', async () => {
      await controller.callbackProvider(
        SocialProvider.LINKEDIN,
        {
          error: 'user_cancelled_authorize',
          error_description: 'The user cancelled the authorization request.',
          state: 'test-state',
        },
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'http://localhost:3000/dashboard?error=oauth_failed',
      );
      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OAUTH_CONNECTION_FAILED',
          metadata: {
            provider: SocialProvider.LINKEDIN,
            reason: 'OAUTH_PROVIDER_DENIED',
            errorDescription: 'The user cancelled the authorization request.',
          },
        }),
      );
    });

    it('validates callback query with error and error_description through ValidationPipe without 400 and reaches provider-denied handling', async () => {
      const pipe = new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      });

      const transformed = await pipe.transform(
        {
          error: 'user_cancelled_authorize',
          error_description: 'The user cancelled the authorization request.',
          state: 'test-state',
        },
        { type: 'query', metatype: OAuthCallbackQueryDto },
      );

      expect(transformed.error).toBe('user_cancelled_authorize');
      expect(transformed.error_description).toBe(
        'The user cancelled the authorization request.',
      );

      await controller.callbackProvider(
        SocialProvider.LINKEDIN,
        transformed,
        mockReq as Request,
        mockRes as Response,
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'http://localhost:3000/dashboard?error=oauth_failed',
      );
      expect(mockAuditService.logActionBestEffort).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'OAUTH_CONNECTION_FAILED',
          metadata: {
            provider: SocialProvider.LINKEDIN,
            reason: 'OAUTH_PROVIDER_DENIED',
            errorDescription: 'The user cancelled the authorization request.',
          },
        }),
      );
    });
  });

  describe('callbackProvider HTTP query validation with global strict ValidationPipe', () => {
    let app: Awaited<ReturnType<TestingModule['createNestApplication']>>;
    const workspaceId = '11111111-1111-4111-8111-111111111111';
    const discoveryId = '22222222-2222-4222-8222-222222222222';

    beforeEach(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [OAuthController],
        providers: [
          { provide: OAuthService, useValue: mockOAuthService },
          { provide: AuditService, useValue: mockAuditService },
          {
            provide: getLoggerToken(OAuthController.name),
            useValue: {
              info: vi.fn(),
              warn: vi.fn(),
              error: vi.fn(),
              debug: vi.fn(),
              setContext: vi.fn(),
            },
          },
        ],
      })
        .overrideGuard(AuthGuard)
        .useValue({
          canActivate: (ctx: ExecutionContext) => {
            const req = ctx.switchToHttp().getRequest();
            req.user = { id: 'user-123', emailVerified: true };
            return true;
          },
        })
        .overrideGuard(WorkspaceGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(PermissionGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(WorkspaceWritableGuard)
        .useValue({ canActivate: () => true })
        .compile();

      app = moduleRef.createNestApplication();
      app.setGlobalPrefix('api');
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          transform: true,
          forbidNonWhitelisted: true,
        }),
      );
      await app.init();
    });

    afterEach(async () => {
      await app.close();
    });

    it.each([
      ['youtube', SocialProvider.YOUTUBE],
      ['linkedin', SocialProvider.LINKEDIN],
      ['facebook', SocialProvider.FACEBOOK],
      ['instagram', SocialProvider.INSTAGRAM],
    ])(
      'strips unknown provider-added query params (authuser, prompt, etc.) for %s callback',
      async (providerParam, expectedProvider) => {
        mockOAuthService.handleOAuthCallback.mockResolvedValue({
          workspaceId,
          socialAccountId: 'account-123',
          isNew: false,
        });

        const res = await request(app.getHttpServer())
          .get(`/api/v1/oauth/${providerParam}/callback`)
          .query({
            code: 'auth-code',
            state: 'valid-state',
            iss: 'https://accounts.google.com',
            authuser: '0',
            prompt: 'consent',
            scope: 'email profile',
            extra_provider_param: 'ignored',
          });

        expect(res.status).toBe(302);
        expect(res.headers.location).toBe(
          `http://localhost:3000/${workspaceId}/accounts`,
        );
        expect(mockOAuthService.handleOAuthCallback).toHaveBeenCalledWith(
          expectedProvider,
          'user-123',
          'valid-state',
          'auth-code',
          `http://localhost:3001/api/v1/oauth/${providerParam}/callback`,
          expect.any(String),
        );
      },
    );

    it('accepts provider-denied callback with extra authuser/prompt params', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/oauth/youtube/callback')
        .query({
          error: 'access_denied',
          error_description: 'User denied access',
          state: 'valid-state',
          iss: 'https://accounts.google.com',
          authuser: '0',
          prompt: 'none',
          scope: 'email',
        });

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(
        'http://localhost:3000/dashboard?error=oauth_failed',
      );
      expect(mockOAuthService.handleOAuthCallback).not.toHaveBeenCalled();
    });

    it.each([
      ['missing code', { state: 'valid-state', authuser: '0', prompt: 'none' }],
      ['empty code', { code: '', state: 'valid-state', authuser: '0' }],
      [
        'non-string code',
        { code: ['a', 'b'], state: 'valid-state', authuser: '0' },
      ],
      ['missing state', { code: 'auth-code', authuser: '0', prompt: 'none' }],
      ['empty state', { code: 'auth-code', state: '', authuser: '0' }],
      [
        'non-string state',
        { code: 'auth-code', state: ['a', 'b'], authuser: '0' },
      ],
      [
        'missing state on error callback',
        { error: 'access_denied', authuser: '0' },
      ],
    ])(
      'still rejects invalid callback query (%s) with 400',
      async (_label, query) => {
        const res = await request(app.getHttpServer())
          .get('/api/v1/oauth/youtube/callback')
          .query(query);

        expect(res.status).toBe(400);
        expect(mockOAuthService.handleOAuthCallback).not.toHaveBeenCalled();
      },
    );

    it('keeps global forbidNonWhitelisted strict on non-callback endpoints', async () => {
      const res = await request(app.getHttpServer())
        .post(
          `/api/v1/workspaces/${workspaceId}/oauth/discoveries/${discoveryId}/select`,
        )
        .send({ profileIds: ['p1'], unexpectedField: 'blocked' });

      expect(res.status).toBe(400);
      expect(res.body.message).toEqual(
        expect.arrayContaining(['property unexpectedField should not exist']),
      );
    });
  });

  describe('WorkspaceWritableGuard mutation blocking', () => {
    let guard: WorkspaceWritableGuard;
    let mockEntitlementsService: any;

    beforeEach(() => {
      mockEntitlementsService = {
        assertWorkspaceWritable: vi.fn(),
      };
      guard = new WorkspaceWritableGuard(mockEntitlementsService);
    });

    const createMockContext = (workspaceId?: string) => {
      return {
        switchToHttp: () => ({
          getRequest: () => ({
            params: { workspaceId },
          }),
        }),
      } as unknown as ExecutionContext;
    };

    const executeGuarded = async <T>(
      workspaceId: string,
      action: () => Promise<T>,
    ): Promise<T> => {
      const ctx = createMockContext(workspaceId);
      await guard.canActivate(ctx);
      return action();
    };

    it('connect on a read-only workspace is blocked with 403 before OAuthService.generateAuthUrl is called', async () => {
      const guards =
        Reflect.getMetadata(
          '__guards__',
          (OAuthController.prototype as any).connectProvider,
        ) || [];
      expect(guards).toContain(WorkspaceWritableGuard);

      mockEntitlementsService.assertWorkspaceWritable.mockRejectedValue(
        new ForbiddenException(
          'Trial expired. Workspace is in read-only mode. Please subscribe to a plan to continue.',
        ),
      );

      await expect(
        executeGuarded('ws-read-only', () =>
          controller.connectProvider(
            'ws-read-only',
            SocialProvider.YOUTUBE,
            undefined,
            mockReq as Request,
          ),
        ),
      ).rejects.toThrow(
        new ForbiddenException(
          'Trial expired. Workspace is in read-only mode. Please subscribe to a plan to continue.',
        ),
      );

      expect(mockOAuthService.generateAuthUrl).not.toHaveBeenCalled();
    });

    it('selectDiscoveryProfiles on a read-only workspace is blocked before processDiscoverySelection is called', async () => {
      const guards =
        Reflect.getMetadata(
          '__guards__',
          (OAuthController.prototype as any).selectDiscoveryProfiles,
        ) || [];
      expect(guards).toContain(WorkspaceWritableGuard);

      mockOAuthService.processDiscoverySelection = vi.fn();
      mockEntitlementsService.assertWorkspaceWritable.mockRejectedValue(
        new ForbiddenException(
          'Trial expired. Workspace is in read-only mode. Please subscribe to a plan to continue.',
        ),
      );

      const dto = { profileIds: ['prof-1'] };
      await expect(
        executeGuarded('ws-read-only', () =>
          controller.selectDiscoveryProfiles(
            'ws-read-only',
            'disc-1',
            dto,
            mockReq as Request,
          ),
        ),
      ).rejects.toThrow(
        new ForbiddenException(
          'Trial expired. Workspace is in read-only mode. Please subscribe to a plan to continue.',
        ),
      );

      expect(mockOAuthService.processDiscoverySelection).not.toHaveBeenCalled();
    });

    it('getDiscoverySession is NOT blocked (read)', async () => {
      const guards =
        Reflect.getMetadata(
          '__guards__',
          (OAuthController.prototype as any).getDiscoverySession,
        ) || [];
      expect(guards).not.toContain(WorkspaceWritableGuard);

      mockOAuthService.readDiscovery = vi.fn().mockResolvedValue({
        discoveryId: 'disc-1',
        workspaceId: 'ws-read-only',
        userId: 'user-123',
        provider: SocialProvider.YOUTUBE,
        profiles: [],
      });

      const res = await controller.getDiscoverySession(
        'ws-read-only',
        'disc-1',
        mockReq as Request,
      );

      expect(res).toBeDefined();
      expect(res.id).toBe('disc-1');
      expect(mockOAuthService.readDiscovery).toHaveBeenCalledWith('disc-1');
    });
  });

  describe('Meta Data Deletion Callback (Bug / Task §87)', () => {
    it('is a public endpoint without AuthGuard or WorkspaceGuard', () => {
      const deletionGuards =
        Reflect.getMetadata(
          '__guards__',
          (OAuthController.prototype as any).metaDataDeletion,
        ) || [];
      expect(deletionGuards).not.toContain(AuthGuard);
      expect(deletionGuards).not.toContain(WorkspaceGuard);

      const statusGuards =
        Reflect.getMetadata(
          '__guards__',
          (OAuthController.prototype as any).metaDataDeletionStatus,
        ) || [];
      expect(statusGuards).not.toContain(AuthGuard);
      expect(statusGuards).not.toContain(WorkspaceGuard);
    });

    it('extracts signed_request from JSON body and delegates to oauthService', async () => {
      const mockResult = {
        url: 'http://localhost:3000/data-deletion?code=del_123',
        confirmation_code: 'del_123',
      };
      mockOAuthService.handleMetaDataDeletion.mockResolvedValue(mockResult);

      const req: any = {
        ip: '127.0.0.1',
        headers: { 'user-agent': 'Meta-Callback-Bot' },
        body: { signed_request: 'valid_sig.valid_payload' },
      };

      const result = await controller.metaDataDeletion(req, req.body);

      expect(result).toEqual(mockResult);
      expect(mockOAuthService.handleMetaDataDeletion).toHaveBeenCalledWith(
        'valid_sig.valid_payload',
        expect.objectContaining({
          ip: '127.0.0.1',
          userAgent: 'Meta-Callback-Bot',
        }),
      );
    });

    it('extracts signed_request from form-urlencoded string body', async () => {
      const mockResult = {
        url: 'http://localhost:3000/data-deletion?code=del_form_456',
        confirmation_code: 'del_form_456',
      };
      mockOAuthService.handleMetaDataDeletion.mockResolvedValue(mockResult);

      const req: any = {
        ip: '10.0.0.1',
        headers: {},
        body: 'signed_request=sig.payload&extra=param',
      };

      const result = await controller.metaDataDeletion(req);

      expect(result).toEqual(mockResult);
      expect(mockOAuthService.handleMetaDataDeletion).toHaveBeenCalledWith(
        'sig.payload',
        expect.any(Object),
      );
    });

    it('rejects with BadRequestException when signed_request is missing', async () => {
      const req: any = {
        ip: '127.0.0.1',
        headers: {},
        body: {},
      };

      await expect(controller.metaDataDeletion(req, {})).rejects.toThrow(
        'Missing signed_request parameter',
      );
    });

    it('metaDataDeletionStatus delegates to oauthService.getMetaDataDeletionStatus', async () => {
      const mockStatus = {
        confirmation_code: 'del_test_code',
        status: 'COMPLETED',
        requested_at: '2026-11-24T12:00:00.000Z',
        accounts_deleted: 1,
      };
      mockOAuthService.getMetaDataDeletionStatus.mockResolvedValue(mockStatus);

      const result = await controller.metaDataDeletionStatus('del_test_code');

      expect(result).toEqual(mockStatus);
      expect(mockOAuthService.getMetaDataDeletionStatus).toHaveBeenCalledWith(
        'del_test_code',
      );
    });
  });
});
