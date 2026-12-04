import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { AuthController } from './auth.controller';
import { AuthService, InvalidCredentialsException } from './auth.service';
import { TurnstileService } from './turnstile.service';
import { GoogleTokenVerifierService } from './google-token-verifier.service';
import { WorkspaceMemberRepository, AuditAction } from '@agency-os/database';
import { AuditService } from '../core/audit.service';
import { AuthGuard } from './guards/auth.guard';
import type { Request, Response } from 'express';

describe('AuthController', () => {
  let controller: AuthController;
  let authServiceMock: any;
  let memberRepoMock: any;
  let auditServiceMock: any;
  let turnstileServiceMock: any;
  let googleTokenVerifierServiceMock: any;
  let reqMock: any;
  let resMock: any;

  beforeEach(async () => {
    authServiceMock = {
      signup: vi.fn(),
      login: vi.fn(),
      logout: vi.fn(),
      changePassword: vi.fn(),
      verifyEmail: vi.fn(),
      resendVerification: vi.fn(),
      forgotPassword: vi.fn(),
      resetPassword: vi.fn(),
      revokeAllUserSessions: vi.fn(),
      listSessions: vi.fn(),
      revokeSession: vi.fn(),
      googleSignIn: vi.fn(),
    };

    memberRepoMock = {
      findMembershipsByUserId: vi.fn(),
    };

    auditServiceMock = {
      logAction: vi.fn(),
      logActionBestEffort: vi.fn(),
    };

    turnstileServiceMock = {
      verify: vi.fn().mockResolvedValue(true),
    };

    googleTokenVerifierServiceMock = {
      verify: vi.fn(),
    };

    resMock = {
      cookie: vi.fn(),
      clearCookie: vi.fn(),
    };

    reqMock = {
      id: 'req-auth-123',
      cookies: { session: 'sess-abc-123' },
      user: { id: 'user-auth-1' },
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: AuthService, useValue: authServiceMock },
        { provide: WorkspaceMemberRepository, useValue: memberRepoMock },
        { provide: AuditService, useValue: auditServiceMock },
        { provide: TurnstileService, useValue: turnstileServiceMock },
        {
          provide: GoogleTokenVerifierService,
          useValue: googleTokenVerifierServiceMock,
        },
      ],
    })
      .overrideGuard(AuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<AuthController>(AuthController);
  });

  describe('signup', () => {
    it('Scenario 10 & 11: returns generic 201 response and sets zero cookies for new registration', async () => {
      authServiceMock.signup.mockResolvedValueOnce({
        message: 'Registration request received.',
      });

      const body = {
        name: 'New User',
        email: 'newuser@example.com',
        password: 'Password123!',
        termsAccepted: true,
        ageConfirmed: true,
        organizationName: 'New Org',
        workspaceName: 'New WS',
      };

      const result = await controller.signup(body, reqMock as Request);

      expect(authServiceMock.signup).toHaveBeenCalledWith(
        body,
        'req-auth-123',
        {
          ipAddress: undefined,
          userAgent: undefined,
        },
      );
      expect(result).toEqual({ message: 'Registration request received.' });
      // Assert ZERO cookies are issued
      expect(resMock.cookie).not.toHaveBeenCalled();
    });

    it('Scenario 10 & 11: returns identical 201 response and sets zero cookies for duplicate email registration', async () => {
      authServiceMock.signup.mockResolvedValueOnce({
        message: 'Registration request received.',
      });

      const body = {
        name: 'Duplicate User',
        email: 'duplicate@example.com',
        password: 'Password123!',
        termsAccepted: true,
        ageConfirmed: true,
      };

      const result = await controller.signup(body, reqMock as Request);

      expect(authServiceMock.signup).toHaveBeenCalledWith(
        body,
        'req-auth-123',
        {
          ipAddress: undefined,
          userAgent: undefined,
        },
      );
      expect(result).toEqual({ message: 'Registration request received.' });
      expect(resMock.cookie).not.toHaveBeenCalled();
    });

    it('enforces HTTPS in production unless ALLOW_INSECURE_HTTP_AUTH=true', async () => {
      const origEnv = process.env.NODE_ENV;
      const origInsecure = process.env.ALLOW_INSECURE_HTTP_AUTH;
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      const insecureReq = {
        id: 'req-insecure',
        secure: false,
      };

      await expect(
        controller.signup(
          {
            name: 'User',
            email: 'user@example.com',
            password: 'Password123!',
            termsAccepted: true,
            ageConfirmed: true,
          },
          insecureReq as Request,
        ),
      ).rejects.toThrow(BadRequestException);

      process.env.NODE_ENV = origEnv;
      if (origInsecure) process.env.ALLOW_INSECURE_HTTP_AUTH = origInsecure;
    });

    it('throws BadRequestException when Turnstile verification fails and does not call authService.signup', async () => {
      turnstileServiceMock.verify.mockResolvedValueOnce(false);

      const body = {
        name: 'Bot User',
        email: 'bot@example.com',
        password: 'Password123!',
        termsAccepted: true,
        ageConfirmed: true,
        turnstileToken: 'invalid-bot-token',
      };

      await expect(controller.signup(body, reqMock as Request)).rejects.toThrow(
        new BadRequestException('Bot verification failed. Please try again.'),
      );

      expect(turnstileServiceMock.verify).toHaveBeenCalledWith(
        'invalid-bot-token',
        reqMock.ip,
      );
      expect(authServiceMock.signup).not.toHaveBeenCalled();
    });

    it('delegates to authService.signup when Turnstile verification succeeds', async () => {
      turnstileServiceMock.verify.mockResolvedValueOnce(true);
      authServiceMock.signup.mockResolvedValueOnce({
        message: 'Registration request received.',
      });

      const body = {
        name: 'Valid User',
        email: 'valid@example.com',
        password: 'Password123!',
        termsAccepted: true,
        ageConfirmed: true,
        turnstileToken: 'valid-token',
      };

      const result = await controller.signup(body, reqMock as Request);

      expect(turnstileServiceMock.verify).toHaveBeenCalledWith(
        'valid-token',
        reqMock.ip,
      );
      expect(authServiceMock.signup).toHaveBeenCalledWith(
        body,
        'req-auth-123',
        {
          ipAddress: undefined,
          userAgent: undefined,
        },
      );
      expect(result).toEqual({ message: 'Registration request received.' });
    });
  });

  describe('login', () => {
    it('emits AUTH_LOGIN_SUCCEEDED via logActionBestEffort on successful login and does not leak credentials', async () => {
      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-1',
        user: { id: 'user-auth-1', email: 'test@example.com' },
      });

      const res = await controller.login(
        { email: 'test@example.com', password: 'secretpassword123' },
        reqMock as Request,
        resMock as Response,
      );

      expect(res).toEqual({ message: 'Logged in successfully' });
      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledTimes(1);
      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_LOGIN_SUCCEEDED,
        actorId: 'user-auth-1',
        targetType: 'User',
        targetId: 'user-auth-1',
        requestId: 'req-auth-123',
      });

      const callArgs = auditServiceMock.logActionBestEffort.mock.calls[0][0];
      const payloadStr = JSON.stringify(callArgs);
      expect(payloadStr).not.toContain('secretpassword123');
      expect(payloadStr).not.toContain('sess-1');
      expect(resMock.cookie).toHaveBeenCalledWith(
        'session',
        'sess-1',
        expect.any(Object),
      );
      expect(resMock.cookie).toHaveBeenCalledWith(
        'csrfToken',
        expect.any(String),
        expect.any(Object),
      );
    });

    it('emits AUTH_LOGIN_SUCCEEDED with ipAddress and userAgent from request', async () => {
      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-ip-ua',
        user: { id: 'user-auth-2', email: 'ipua@example.com' },
      });

      const customReq = {
        ...reqMock,
        ip: '203.0.113.50',
        headers: { 'user-agent': 'CustomBrowser/1.0' },
      };

      await controller.login(
        { email: 'ipua@example.com', password: 'secretpassword123' },
        customReq,
        resMock as Response,
      );

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_LOGIN_SUCCEEDED,
        actorId: 'user-auth-2',
        targetType: 'User',
        targetId: 'user-auth-2',
        requestId: 'req-auth-123',
        ipAddress: '203.0.113.50',
        userAgent: 'CustomBrowser/1.0',
      });
    });

    it('emits AUTH_LOGIN_FAILED with reason USER_NOT_FOUND and no targetId when account does not exist', async () => {
      authServiceMock.login.mockRejectedValueOnce(
        new InvalidCredentialsException('USER_NOT_FOUND'),
      );

      let caughtError: any;
      try {
        await controller.login(
          { email: 'nonexistent@example.com', password: 'secretpassword123' },
          reqMock as Request,
          resMock as Response,
        );
      } catch (e) {
        caughtError = e;
      }

      expect(caughtError).toBeInstanceOf(InvalidCredentialsException);
      expect(caughtError.getStatus()).toBe(401);
      expect(caughtError.message).toBe('Invalid credentials');
      expect(caughtError.name).toBe('UnauthorizedException');

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledTimes(1);
      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_LOGIN_FAILED,
        targetType: 'User',
        requestId: 'req-auth-123',
        metadata: { reason: 'USER_NOT_FOUND' },
      });

      const callArgs = auditServiceMock.logActionBestEffort.mock.calls[0][0];
      expect(callArgs.targetId).toBeUndefined();
      expect(callArgs.actorId).toBeUndefined();

      const payloadStr = JSON.stringify(callArgs);
      expect(payloadStr).not.toContain('secretpassword123');
      expect(payloadStr).not.toContain('nonexistent@example.com');
    });

    it('emits AUTH_LOGIN_FAILED with reason INVALID_PASSWORD and safe targetId when password verification fails', async () => {
      authServiceMock.login.mockRejectedValueOnce(
        new InvalidCredentialsException('INVALID_PASSWORD', 'user-target-888'),
      );

      let caughtError: any;
      try {
        await controller.login(
          { email: 'validuser@example.com', password: 'wrongpassword' },
          reqMock as Request,
          resMock as Response,
        );
      } catch (e) {
        caughtError = e;
      }

      expect(caughtError).toBeInstanceOf(InvalidCredentialsException);
      expect(caughtError.getStatus()).toBe(401);
      expect(caughtError.message).toBe('Invalid credentials');
      expect(caughtError.name).toBe('UnauthorizedException');

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledTimes(1);
      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_LOGIN_FAILED,
        targetType: 'User',
        targetId: 'user-target-888',
        requestId: 'req-auth-123',
        metadata: { reason: 'INVALID_PASSWORD' },
      });

      const callArgs = auditServiceMock.logActionBestEffort.mock.calls[0][0];
      expect(callArgs.targetId).toBe('user-target-888');
      expect(callArgs.actorId).toBeUndefined();

      const payloadStr = JSON.stringify(callArgs);
      expect(payloadStr).not.toContain('wrongpassword');
      expect(payloadStr).not.toContain('validuser@example.com');
    });

    it('emits AUTH_LOGIN_FAILED with reason INTERNAL_ERROR and preserves original exception on infrastructure error', async () => {
      const dbError = new Error(
        'Database connection lost during query execution',
      );
      authServiceMock.login.mockRejectedValueOnce(dbError);

      await expect(
        controller.login(
          { email: 'user@example.com', password: 'anyPassword123' },
          reqMock as Request,
          resMock as Response,
        ),
      ).rejects.toThrow('Database connection lost during query execution');

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledTimes(1);
      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_LOGIN_FAILED,
        targetType: 'User',
        requestId: 'req-auth-123',
        metadata: { reason: 'INTERNAL_ERROR' },
      });

      const callArgs = auditServiceMock.logActionBestEffort.mock.calls[0][0];
      expect(callArgs.targetId).toBeUndefined();

      const payloadStr = JSON.stringify(callArgs);
      expect(payloadStr).not.toContain('anyPassword123');
      expect(payloadStr).not.toContain('Database connection lost');
    });

    it('invokes logActionBestEffort and propagates InvalidCredentialsException on credential failure', async () => {
      authServiceMock.login.mockRejectedValueOnce(
        new InvalidCredentialsException('INVALID_PASSWORD', 'user-safe-1'),
      );

      await expect(
        controller.login(
          { email: 'user@example.com', password: 'wrong' },
          reqMock as Request,
          resMock as Response,
        ),
      ).rejects.toThrow('Invalid credentials');

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledTimes(1);
    });
  });

  describe('logout', () => {
    it('emits AUTH_LOGOUT via logActionBestEffort on successful logout', async () => {
      authServiceMock.logout.mockResolvedValueOnce(undefined);

      const res = await controller.logout(
        reqMock as Request,
        resMock as Response,
      );

      expect(res).toEqual({ message: 'Logged out successfully' });
      expect(authServiceMock.logout).toHaveBeenCalledWith('sess-abc-123');
      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_LOGOUT,
        actorId: 'user-auth-1',
        targetType: 'User',
        targetId: 'user-auth-1',
        requestId: 'req-auth-123',
      });
      expect(resMock.clearCookie).toHaveBeenCalledWith(
        'session',
        expect.objectContaining({ httpOnly: true, sameSite: 'lax' }),
      );
      expect(resMock.clearCookie).toHaveBeenCalledWith(
        'csrfToken',
        expect.objectContaining({ httpOnly: false, sameSite: 'lax' }),
      );
    });
  });
  describe('Secure cookie and TLS enforcement (H2)', () => {
    const origEnv = process.env.NODE_ENV;
    const origAllowInsecure = process.env.ALLOW_INSECURE_HTTP_AUTH;

    afterEach(() => {
      process.env.NODE_ENV = origEnv;
      if (origAllowInsecure !== undefined) {
        process.env.ALLOW_INSECURE_HTTP_AUTH = origAllowInsecure;
      } else {
        delete process.env.ALLOW_INSECURE_HTTP_AUTH;
      }
    });

    it('throws BadRequestException in production when request is unencrypted HTTP before credential verification and side effects (N1)', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      const httpReq = { ...reqMock, secure: false };

      await expect(
        controller.login(
          { email: 'test@example.com', password: 'password123' },
          httpReq as Request,
          resMock as Response,
        ),
      ).rejects.toThrow(BadRequestException);

      // Verify that no credential verification or side effects occurred (N1):
      // 1. authService.login was NOT called (no credential oracle, no session created)
      expect(authServiceMock.login).not.toHaveBeenCalled();
      // 2. No audit event was emitted (neither success nor failure)
      expect(auditServiceMock.logActionBestEffort).not.toHaveBeenCalled();
      // 3. No cookies were issued
      expect(resMock.cookie).not.toHaveBeenCalled();
    });

    it('rejects with BadRequestException without verifying credentials even if invalid credentials are submitted (oracle prevention)', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      const httpReq = { ...reqMock, secure: false };

      await expect(
        controller.login(
          { email: 'nonexistent@example.com', password: 'wrongpassword' },
          httpReq as Request,
          resMock as Response,
        ),
      ).rejects.toThrow(BadRequestException);

      expect(authServiceMock.login).not.toHaveBeenCalled();
      expect(auditServiceMock.logActionBestEffort).not.toHaveBeenCalled();
      expect(resMock.cookie).not.toHaveBeenCalled();
    });

    it('issues cookies with secure: true in production when request is verified HTTPS', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-prod-https',
        user: { id: 'u1', email: 'test@example.com' },
      });

      const httpsReq = { ...reqMock, secure: true };

      await controller.login(
        { email: 'test@example.com', password: 'password123' },
        httpsReq as Request,
        resMock as Response,
      );

      expect(resMock.cookie).toHaveBeenCalledWith(
        'session',
        'sess-prod-https',
        expect.objectContaining({
          secure: true,
          httpOnly: true,
          sameSite: 'lax',
        }),
      );
      expect(resMock.cookie).toHaveBeenCalledWith(
        'csrfToken',
        expect.any(String),
        expect.objectContaining({
          secure: true,
          httpOnly: false,
          sameSite: 'lax',
        }),
      );
    });

    it('issues cookies with secure: false in production when ALLOW_INSECURE_HTTP_AUTH=true test override is enabled', async () => {
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_INSECURE_HTTP_AUTH = 'true';

      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-prod-override',
        user: { id: 'u1', email: 'test@example.com' },
      });

      const httpReq = { ...reqMock, secure: false };

      await controller.login(
        { email: 'test@example.com', password: 'password123' },
        httpReq as Request,
        resMock as Response,
      );

      expect(resMock.cookie).toHaveBeenCalledWith(
        'session',
        'sess-prod-override',
        expect.objectContaining({
          secure: false,
          httpOnly: true,
          sameSite: 'lax',
        }),
      );
      expect(resMock.cookie).toHaveBeenCalledWith(
        'csrfToken',
        expect.any(String),
        expect.objectContaining({
          secure: false,
          httpOnly: false,
          sameSite: 'lax',
        }),
      );
    });

    it('issues cookies with secure: false in development/test when request is over HTTP', async () => {
      process.env.NODE_ENV = 'development';

      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-dev-http',
        user: { id: 'u1', email: 'test@example.com' },
      });

      const httpReq = { ...reqMock, secure: false };

      await controller.login(
        { email: 'test@example.com', password: 'password123' },
        httpReq as Request,
        resMock as Response,
      );

      expect(resMock.cookie).toHaveBeenCalledWith(
        'session',
        'sess-dev-http',
        expect.objectContaining({
          secure: false,
          httpOnly: true,
          sameSite: 'lax',
        }),
      );
    });

    it('issues cookies with secure: true in development/test when request is over HTTPS', async () => {
      process.env.NODE_ENV = 'development';

      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-dev-https',
        user: { id: 'u1', email: 'test@example.com' },
      });

      const httpsReq = { ...reqMock, secure: true };

      await controller.login(
        { email: 'test@example.com', password: 'password123' },
        httpsReq as Request,
        resMock as Response,
      );

      expect(resMock.cookie).toHaveBeenCalledWith(
        'session',
        'sess-dev-https',
        expect.objectContaining({
          secure: true,
          httpOnly: true,
          sameSite: 'lax',
        }),
      );
    });
  });

  describe('changePassword', () => {
    const mockUser: any = {
      id: 'user-change-pw-controller',
      email: 'changepw@example.com',
    };

    it('successfully calls authService.changePassword and logs AUTH_PASSWORD_CHANGED without leaking secrets', async () => {
      authServiceMock.changePassword.mockResolvedValueOnce(undefined);

      const result = await controller.changePassword(
        {
          currentPassword: 'oldPassword123',
          newPassword: 'newSecretPassword456',
        },
        mockUser,
        reqMock as Request,
      );

      expect(authServiceMock.changePassword).toHaveBeenCalledWith(
        'user-change-pw-controller',
        'oldPassword123',
        'newSecretPassword456',
        'sess-abc-123',
      );

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_PASSWORD_CHANGED,
        actorId: 'user-change-pw-controller',
        targetType: 'User',
        targetId: 'user-change-pw-controller',
        requestId: 'req-auth-123',
      });

      expect(result).toEqual({ message: 'Password changed successfully' });

      // Invariant: password strings must never appear in audit calls
      const auditCallsStr = JSON.stringify(
        auditServiceMock.logActionBestEffort.mock.calls,
      );
      expect(auditCallsStr).not.toContain('oldPassword123');
      expect(auditCallsStr).not.toContain('newSecretPassword456');
    });

    it('logs AUTH_PASSWORD_CHANGE_FAILED and rethrows when current password is invalid', async () => {
      authServiceMock.changePassword.mockRejectedValueOnce(
        new InvalidCredentialsException('INVALID_PASSWORD', mockUser.id),
      );

      await expect(
        controller.changePassword(
          {
            currentPassword: 'wrongPassword',
            newPassword: 'newSecretPassword456',
          },
          mockUser,
          reqMock as Request,
        ),
      ).rejects.toThrow(InvalidCredentialsException);

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_PASSWORD_CHANGE_FAILED,
        actorId: 'user-change-pw-controller',
        targetType: 'User',
        targetId: 'user-change-pw-controller',
        requestId: 'req-auth-123',
        metadata: { reason: 'INVALID_PASSWORD' },
      });

      const auditCallsStr = JSON.stringify(
        auditServiceMock.logActionBestEffort.mock.calls,
      );
      expect(auditCallsStr).not.toContain('wrongPassword');
      expect(auditCallsStr).not.toContain('newSecretPassword456');
    });

    it('logs AUTH_PASSWORD_CHANGE_FAILED and rethrows on unexpected error', async () => {
      authServiceMock.changePassword.mockRejectedValueOnce(
        new Error('Database connection failed'),
      );

      await expect(
        controller.changePassword(
          {
            currentPassword: 'oldPassword123',
            newPassword: 'newSecretPassword456',
          },
          mockUser,
          reqMock as Request,
        ),
      ).rejects.toThrow('Database connection failed');

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_PASSWORD_CHANGE_FAILED,
        actorId: 'user-change-pw-controller',
        targetType: 'User',
        targetId: 'user-change-pw-controller',
        requestId: 'req-auth-123',
        metadata: { reason: 'Database connection failed' },
      });
    });

    it('returns sessionCleanupDeferred: true and logs audit metadata when authService returns sessionCleanupDeferred', async () => {
      authServiceMock.changePassword.mockResolvedValueOnce({
        success: true,
        sessionCleanupDeferred: true,
        message:
          'Password changed successfully, but terminating other active sessions failed. Stale sessions will be invalidated on their next request via security epoch enforcement.',
      });

      const result = await controller.changePassword(
        {
          currentPassword: 'oldPassword123',
          newPassword: 'newSecretPassword456',
        },
        mockUser,
        reqMock as Request,
      );

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_PASSWORD_CHANGED,
        actorId: 'user-change-pw-controller',
        targetType: 'User',
        targetId: 'user-change-pw-controller',
        requestId: 'req-auth-123',
        metadata: { sessionCleanupDeferred: true },
      });

      expect(result).toEqual({
        message: expect.stringContaining(
          'terminating other active sessions failed',
        ),
        sessionCleanupDeferred: true,
      });
    });
  });
  describe('verifyEmail', () => {
    const validDto = { token: 'a'.repeat(64) };

    it('delegates to authService.verifyEmail and returns response payload', async () => {
      authServiceMock.verifyEmail.mockResolvedValueOnce({
        message: 'Email verified successfully.',
      });

      const result = await controller.verifyEmail(validDto, reqMock as Request);

      expect(authServiceMock.verifyEmail).toHaveBeenCalledWith(
        validDto.token,
        'req-auth-123',
        { ipAddress: undefined, userAgent: undefined },
      );
      expect(result).toEqual({ message: 'Email verified successfully.' });
    });

    it('rejects non-HTTPS verification requests in production without insecure override', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevOverride = process.env.ALLOW_INSECURE_HTTP_AUTH;
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      try {
        const insecureReq = { ...reqMock, secure: false };
        await expect(
          controller.verifyEmail(validDto, insecureReq as Request),
        ).rejects.toThrow(BadRequestException);
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevOverride !== undefined) {
          process.env.ALLOW_INSECURE_HTTP_AUTH = prevOverride;
        }
      }
    });
  });

  describe('resendVerification', () => {
    const validDto = { email: 'user@example.com' };

    it('delegates to authService.resendVerification and returns generic response', async () => {
      authServiceMock.resendVerification.mockResolvedValueOnce({
        message:
          'If an unverified account exists for this email, a verification link has been sent.',
      });

      const result = await controller.resendVerification(
        validDto,
        reqMock as Request,
      );

      expect(authServiceMock.resendVerification).toHaveBeenCalledWith(
        'user@example.com',
        'req-auth-123',
        { ipAddress: undefined, userAgent: undefined },
      );
      expect(result).toEqual({
        message:
          'If an unverified account exists for this email, a verification link has been sent.',
      });
    });

    it('rejects non-HTTPS resend requests in production without insecure override', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevOverride = process.env.ALLOW_INSECURE_HTTP_AUTH;
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      try {
        const insecureReq = { ...reqMock, secure: false };
        await expect(
          controller.resendVerification(validDto, insecureReq as Request),
        ).rejects.toThrow(BadRequestException);
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevOverride !== undefined) {
          process.env.ALLOW_INSECURE_HTTP_AUTH = prevOverride;
        }
      }
    });
  });

  describe('revokeAllSessions', () => {
    const mockUser: any = {
      id: 'user-revoke-all-controller',
      email: 'revokeall@example.com',
    };

    it('successfully calls authService.revokeAllUserSessions, logs AUTH_REVOKE_ALL_SESSIONS, and clears cookies', async () => {
      authServiceMock.revokeAllUserSessions.mockResolvedValueOnce(undefined);

      const result = await controller.revokeAllSessions(
        mockUser,
        reqMock as Request,
        resMock as Response,
      );

      expect(authServiceMock.revokeAllUserSessions).toHaveBeenCalledWith(
        'user-revoke-all-controller',
      );

      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_REVOKE_ALL_SESSIONS,
        actorId: 'user-revoke-all-controller',
        targetType: 'User',
        targetId: 'user-revoke-all-controller',
        requestId: 'req-auth-123',
      });

      expect(resMock.clearCookie).toHaveBeenCalledWith('session', {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
      });
      expect(resMock.clearCookie).toHaveBeenCalledWith('csrfToken', {
        httpOnly: false,
        secure: false,
        sameSite: 'lax',
      });

      expect(result).toEqual({
        message: 'All sessions revoked successfully',
      });
    });
  });

  describe('getMe', () => {
    it('returns user with explicit emailVerified boolean and memberships, excluding hashedPassword', async () => {
      const mockUser: any = {
        id: 'user-me-1',
        email: 'me@example.com',
        name: 'Test User',
        hashedPassword: 'super-secret-hash',
        emailVerified: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const mockMemberships: any[] = [
        {
          id: 'member-1',
          userId: 'user-me-1',
          workspaceId: 'ws-1',
          role: 'OWNER',
        },
      ];

      memberRepoMock.findMembershipsByUserId.mockResolvedValueOnce(
        mockMemberships,
      );

      const result = await controller.getMe(mockUser);

      expect(memberRepoMock.findMembershipsByUserId).toHaveBeenCalledWith(
        'user-me-1',
      );
      expect(result.user).toBeDefined();
      expect(result.user.id).toBe('user-me-1');
      expect(result.user.email).toBe('me@example.com');
      expect(result.user.emailVerified).toBe(true);
      expect((result.user as any).hashedPassword).toBeUndefined();
      expect(result.memberships).toEqual(mockMemberships);
    });

    it('returns emailVerified: false when user has emailVerified = false', async () => {
      const mockUser: any = {
        id: 'user-me-2',
        email: 'unverified@example.com',
        hashedPassword: 'hash',
        emailVerified: false,
      };

      memberRepoMock.findMembershipsByUserId.mockResolvedValueOnce([]);

      const result = await controller.getMe(mockUser);

      expect(result.user.emailVerified).toBe(false);
      expect((result.user as any).hashedPassword).toBeUndefined();
    });
  });

  describe('forgotPassword', () => {
    const validDto = { email: 'user@example.com' };

    it('delegates to authService.forgotPassword and returns response payload', async () => {
      authServiceMock.forgotPassword.mockResolvedValueOnce({
        message:
          'If an account with that email exists, a password reset link has been sent.',
      });

      const result = await controller.forgotPassword(
        validDto,
        reqMock as Request,
      );

      expect(authServiceMock.forgotPassword).toHaveBeenCalledWith(
        'user@example.com',
        'req-auth-123',
        { ipAddress: undefined, userAgent: undefined },
      );
      expect(result).toEqual({
        message:
          'If an account with that email exists, a password reset link has been sent.',
      });
    });

    it('rejects non-HTTPS forgot-password requests in production without insecure override', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevOverride = process.env.ALLOW_INSECURE_HTTP_AUTH;
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      try {
        const insecureReq = { ...reqMock, secure: false };
        await expect(
          controller.forgotPassword(validDto, insecureReq as Request),
        ).rejects.toThrow(BadRequestException);
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevOverride !== undefined) {
          process.env.ALLOW_INSECURE_HTTP_AUTH = prevOverride;
        }
      }
    });

    it('allows non-HTTPS forgot-password requests in production when ALLOW_INSECURE_HTTP_AUTH=true', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevOverride = process.env.ALLOW_INSECURE_HTTP_AUTH;
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_INSECURE_HTTP_AUTH = 'true';

      authServiceMock.forgotPassword.mockResolvedValueOnce({
        message:
          'If an account with that email exists, a password reset link has been sent.',
      });

      try {
        const insecureReq = { ...reqMock, secure: false };
        const result = await controller.forgotPassword(
          validDto,
          insecureReq as Request,
        );
        expect(result).toBeDefined();
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevOverride !== undefined) {
          process.env.ALLOW_INSECURE_HTTP_AUTH = prevOverride;
        } else {
          delete process.env.ALLOW_INSECURE_HTTP_AUTH;
        }
      }
    });
  });

  describe('resetPassword', () => {
    const validDto = {
      token: 'a'.repeat(64),
      newPassword: 'mock-new-password-123!',
    };

    it('delegates to authService.resetPassword and returns response payload', async () => {
      authServiceMock.resetPassword.mockResolvedValueOnce({
        message: 'Password reset successfully.',
      });

      const result = await controller.resetPassword(
        validDto,
        reqMock as Request,
      );

      expect(authServiceMock.resetPassword).toHaveBeenCalledWith(
        validDto.token,
        validDto.newPassword,
        'req-auth-123',
        { ipAddress: undefined, userAgent: undefined },
      );
      expect(result).toEqual({ message: 'Password reset successfully.' });
    });

    it('rejects non-HTTPS reset-password requests in production without insecure override', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevOverride = process.env.ALLOW_INSECURE_HTTP_AUTH;
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      try {
        const insecureReq = { ...reqMock, secure: false };
        await expect(
          controller.resetPassword(validDto, insecureReq as Request),
        ).rejects.toThrow(BadRequestException);
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevOverride !== undefined) {
          process.env.ALLOW_INSECURE_HTTP_AUTH = prevOverride;
        }
      }
    });

    it('allows non-HTTPS reset-password requests in production when ALLOW_INSECURE_HTTP_AUTH=true', async () => {
      const prevEnv = process.env.NODE_ENV;
      const prevOverride = process.env.ALLOW_INSECURE_HTTP_AUTH;
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_INSECURE_HTTP_AUTH = 'true';

      authServiceMock.resetPassword.mockResolvedValueOnce({
        message: 'Password reset successfully.',
      });

      try {
        const insecureReq = { ...reqMock, secure: false };
        const result = await controller.resetPassword(
          validDto,
          insecureReq as Request,
        );
        expect(result).toBeDefined();
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevOverride !== undefined) {
          process.env.ALLOW_INSECURE_HTTP_AUTH = prevOverride;
        } else {
          delete process.env.ALLOW_INSECURE_HTTP_AUTH;
        }
      }
    });
  });

  describe('getSessions', () => {
    it('returns sessions list with currentSessionId read from cookies', async () => {
      const mockSessions = [
        {
          sessionId: 'sess-abc-123',
          ipAddress: '127.0.0.1',
          userAgent: 'TestBrowser',
          browser: 'Google Chrome',
          os: 'Windows',
          createdAt: '2026-11-16T12:00:00.000Z',
          expiresAt: '2026-11-23T12:00:00.000Z',
          isCurrent: true,
        },
      ];
      authServiceMock.listSessions.mockResolvedValueOnce(mockSessions);

      const user = { id: 'user-auth-1' } as any;
      const res = await controller.getSessions(user, reqMock as Request);

      expect(authServiceMock.listSessions).toHaveBeenCalledWith(
        'user-auth-1',
        'sess-abc-123',
      );
      expect(res).toEqual({ sessions: mockSessions });
    });

    it('passes undefined as currentSessionId when cookies are missing', async () => {
      authServiceMock.listSessions.mockResolvedValueOnce([]);

      const user = { id: 'user-auth-1' } as any;
      const reqWithoutCookies = { ...reqMock, cookies: undefined };
      const res = await controller.getSessions(
        user,
        reqWithoutCookies as Request,
      );

      expect(authServiceMock.listSessions).toHaveBeenCalledWith(
        'user-auth-1',
        undefined,
      );
      expect(res).toEqual({ sessions: [] });
    });
  });

  describe('revokeSession', () => {
    it('revokes non-current session, logs audit action, and does NOT clear cookies', async () => {
      authServiceMock.revokeSession.mockResolvedValueOnce(undefined);

      const user = { id: 'user-auth-1' } as any;
      const res = await controller.revokeSession(
        'sess-other-device',
        user,
        reqMock as Request,
        resMock as Response,
      );

      expect(authServiceMock.revokeSession).toHaveBeenCalledWith(
        'user-auth-1',
        'sess-other-device',
      );
      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_SESSION_REVOKED,
        actorId: 'user-auth-1',
        targetType: 'User',
        targetId: 'user-auth-1',
        requestId: 'req-auth-123',
        ipAddress: undefined,
        userAgent: undefined,
        metadata: { revokedSessionId: 'sess-other-device' },
      });
      expect(resMock.clearCookie).not.toHaveBeenCalled();
      expect(res).toEqual({ message: 'Session revoked successfully' });
    });

    it('revokes current session and clears cookies', async () => {
      authServiceMock.revokeSession.mockResolvedValueOnce(undefined);

      const user = { id: 'user-auth-1' } as any;
      const res = await controller.revokeSession(
        'sess-abc-123', // Matches reqMock.cookies.session
        user,
        reqMock as Request,
        resMock as Response,
      );

      expect(authServiceMock.revokeSession).toHaveBeenCalledWith(
        'user-auth-1',
        'sess-abc-123',
      );
      expect(auditServiceMock.logActionBestEffort).toHaveBeenCalledWith({
        action: AuditAction.AUTH_SESSION_REVOKED,
        actorId: 'user-auth-1',
        targetType: 'User',
        targetId: 'user-auth-1',
        requestId: 'req-auth-123',
        ipAddress: undefined,
        userAgent: undefined,
        metadata: { revokedSessionId: 'sess-abc-123' },
      });
      expect(resMock.clearCookie).toHaveBeenCalledWith(
        'session',
        expect.any(Object),
      );
      expect(resMock.clearCookie).toHaveBeenCalledWith(
        'csrfToken',
        expect.any(Object),
      );
      expect(res).toEqual({ message: 'Session revoked successfully' });
    });

    it('propagates NotFoundException from authService when session does not exist or belong to user', async () => {
      const { NotFoundException } = await import('@nestjs/common');
      authServiceMock.revokeSession.mockRejectedValueOnce(
        new NotFoundException('Session not found'),
      );

      const user = { id: 'user-auth-1' } as any;
      await expect(
        controller.revokeSession(
          'sess-missing',
          user,
          reqMock as Request,
          resMock as Response,
        ),
      ).rejects.toThrow(NotFoundException);
      expect(resMock.clearCookie).not.toHaveBeenCalled();
    });
  });

  describe('googleSignIn', () => {
    it('throws ServiceUnavailableException (503) when GOOGLE_CLIENT_ID is unset', async () => {
      googleTokenVerifierServiceMock.verify.mockRejectedValueOnce(
        new ServiceUnavailableException('Google sign-in is not configured.'),
      );

      await expect(
        controller.googleSignIn(
          { credential: 'some-token' },
          reqMock as Request,
          resMock as Response,
        ),
      ).rejects.toThrow(ServiceUnavailableException);
    });

    it('propagates UnauthorizedException (401) when verifier fails', async () => {
      googleTokenVerifierServiceMock.verify.mockRejectedValueOnce(
        new UnauthorizedException('Google sign-in failed. Please try again.'),
      );

      await expect(
        controller.googleSignIn(
          { credential: 'invalid-token' },
          reqMock as Request,
          resMock as Response,
        ),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('rejects unencrypted HTTP requests in production environment', async () => {
      const origEnv = process.env.NODE_ENV;
      const origInsecure = process.env.ALLOW_INSECURE_HTTP_AUTH;
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      const insecureReq = {
        ...reqMock,
        secure: false,
      };

      try {
        await expect(
          controller.googleSignIn(
            { credential: 'valid-token' },
            insecureReq as Request,
            resMock as Response,
          ),
        ).rejects.toThrow(BadRequestException);
      } finally {
        process.env.NODE_ENV = origEnv;
        if (origInsecure !== undefined) {
          process.env.ALLOW_INSECURE_HTTP_AUTH = origInsecure;
        } else {
          delete process.env.ALLOW_INSECURE_HTTP_AUTH;
        }
      }
    });

    it('on success sets the same cookies login sets and returns message', async () => {
      const verifiedProfile = {
        email: 'user@example.com',
        name: 'User Example',
      };
      googleTokenVerifierServiceMock.verify.mockResolvedValueOnce(
        verifiedProfile,
      );

      authServiceMock.googleSignIn.mockResolvedValueOnce({
        sessionId: 'sess-google-controller-1',
        user: { id: 'user-google-1', email: 'user@example.com' },
      });

      const res = await controller.googleSignIn(
        {
          credential: 'valid-google-credential',
          termsAccepted: true,
          ageConfirmed: true,
        },
        reqMock as Request,
        resMock as Response,
      );

      expect(googleTokenVerifierServiceMock.verify).toHaveBeenCalledWith(
        'valid-google-credential',
      );
      expect(authServiceMock.googleSignIn).toHaveBeenCalledWith(
        verifiedProfile,
        true,
        expect.any(Object),
        'req-auth-123',
        true,
      );

      expect(resMock.cookie).toHaveBeenCalledWith(
        'session',
        'sess-google-controller-1',
        expect.objectContaining({
          httpOnly: true,
          sameSite: 'lax',
          maxAge: 7 * 24 * 60 * 60 * 1000,
        }),
      );

      expect(resMock.cookie).toHaveBeenCalledWith(
        'csrfToken',
        expect.any(String),
        expect.objectContaining({
          httpOnly: false,
          sameSite: 'lax',
          maxAge: 7 * 24 * 60 * 60 * 1000,
        }),
      );

      expect(res).toEqual({ message: 'Logged in successfully' });
    });
  });

  describe('Shared cookie domain derivation (production vs localhost)', () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origFrontendUrl = process.env.FRONTEND_URL;
    const origApiPublicUrl = process.env.API_PUBLIC_URL;
    const origAllowInsecure = process.env.ALLOW_INSECURE_HTTP_AUTH;

    afterEach(() => {
      process.env.NODE_ENV = origNodeEnv;
      if (origFrontendUrl !== undefined) {
        process.env.FRONTEND_URL = origFrontendUrl;
      } else {
        delete process.env.FRONTEND_URL;
      }
      if (origApiPublicUrl !== undefined) {
        process.env.API_PUBLIC_URL = origApiPublicUrl;
      } else {
        delete process.env.API_PUBLIC_URL;
      }
      if (origAllowInsecure !== undefined) {
        process.env.ALLOW_INSECURE_HTTP_AUTH = origAllowInsecure;
      } else {
        delete process.env.ALLOW_INSECURE_HTTP_AUTH;
      }
    });

    it('sets shared domain on session and csrfToken for login in production apex+api config while preserving cookie attributes', async () => {
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://example.com';
      process.env.API_PUBLIC_URL = 'https://api.example.com';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-prod-domain',
        user: { id: 'u-domain-1', email: 'test@example.com' },
      });

      const httpsReq = { ...reqMock, cookies: {}, secure: true };
      await controller.login(
        { email: 'test@example.com', password: 'password123' },
        httpsReq as Request,
        resMock as Response,
      );

      expect(resMock.cookie).toHaveBeenCalledWith(
        'session',
        'sess-prod-domain',
        {
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          maxAge: 7 * 24 * 60 * 60 * 1000,
          domain: 'example.com',
        },
      );
      expect(resMock.cookie).toHaveBeenCalledWith(
        'csrfToken',
        expect.any(String),
        {
          httpOnly: false,
          secure: true,
          sameSite: 'lax',
          maxAge: 7 * 24 * 60 * 60 * 1000,
          domain: 'example.com',
        },
      );
      expect(resMock.clearCookie).not.toHaveBeenCalled();
    });

    it('purges legacy host-only cookies during login in production when incoming cookies exist', async () => {
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://example.com';
      process.env.API_PUBLIC_URL = 'https://api.example.com';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-prod-upgrade',
        user: { id: 'u-domain-1', email: 'test@example.com' },
      });

      const httpsReq = {
        ...reqMock,
        cookies: { session: 'old-host-only', csrfToken: 'old-csrf' },
        secure: true,
      };
      await controller.login(
        { email: 'test@example.com', password: 'password123' },
        httpsReq as Request,
        resMock as Response,
      );

      expect(resMock.clearCookie).toHaveBeenCalledWith('session', {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
      });
      expect(resMock.clearCookie).toHaveBeenCalledWith('csrfToken', {
        httpOnly: false,
        secure: true,
        sameSite: 'lax',
      });
    });

    it('sets shared domain on session and csrfToken for googleSignIn (Google signup/login) in production apex+api config', async () => {
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://example.com';
      process.env.API_PUBLIC_URL = 'https://api.example.com';
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      googleTokenVerifierServiceMock.verify.mockResolvedValueOnce({
        email: 'newgoogle@example.com',
        name: 'New Google User',
      });
      authServiceMock.googleSignIn.mockResolvedValueOnce({
        sessionId: 'sess-google-domain',
        user: { id: 'u-google-domain', email: 'newgoogle@example.com' },
      });

      const httpsReq = { ...reqMock, secure: true };
      await controller.googleSignIn(
        {
          credential: 'valid-credential',
          termsAccepted: true,
          ageConfirmed: true,
        },
        httpsReq as Request,
        resMock as Response,
      );

      expect(resMock.cookie).toHaveBeenCalledWith(
        'session',
        'sess-google-domain',
        {
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          maxAge: 7 * 24 * 60 * 60 * 1000,
          domain: 'example.com',
        },
      );
      expect(resMock.cookie).toHaveBeenCalledWith(
        'csrfToken',
        expect.any(String),
        {
          httpOnly: false,
          secure: true,
          sameSite: 'lax',
          maxAge: 7 * 24 * 60 * 60 * 1000,
          domain: 'example.com',
        },
      );
    });

    it('passes matching domain to clearSessionCookies via logout, revokeAllSessions, and revokeSession in production apex+api config', async () => {
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://example.com';
      process.env.API_PUBLIC_URL = 'https://api.example.com';

      const httpsReq = { ...reqMock, secure: true };
      authServiceMock.logout.mockResolvedValueOnce(undefined);
      await controller.logout(httpsReq as Request, resMock as Response);

      expect(resMock.clearCookie).toHaveBeenCalledWith('session', {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        domain: 'example.com',
      });
      expect(resMock.clearCookie).toHaveBeenCalledWith('csrfToken', {
        httpOnly: false,
        secure: true,
        sameSite: 'lax',
        domain: 'example.com',
      });

      resMock.clearCookie.mockClear();
      authServiceMock.revokeAllUserSessions.mockResolvedValueOnce(undefined);
      await controller.revokeAllSessions(
        { id: 'user-auth-1' } as any,
        httpsReq as Request,
        resMock as Response,
      );
      expect(resMock.clearCookie).toHaveBeenCalledWith('session', {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        domain: 'example.com',
      });
      expect(resMock.clearCookie).toHaveBeenCalledWith('csrfToken', {
        httpOnly: false,
        secure: true,
        sameSite: 'lax',
        domain: 'example.com',
      });

      resMock.clearCookie.mockClear();
      authServiceMock.revokeSession.mockResolvedValueOnce(undefined);
      await controller.revokeSession(
        'sess-abc-123',
        { id: 'user-auth-1' } as any,
        httpsReq as Request,
        resMock as Response,
      );
      expect(resMock.clearCookie).toHaveBeenCalledWith('session', {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        domain: 'example.com',
      });
      expect(resMock.clearCookie).toHaveBeenCalledWith('csrfToken', {
        httpOnly: false,
        secure: true,
        sameSite: 'lax',
        domain: 'example.com',
      });
    });

    it('omits domain on localhost for login, googleSignIn, and clearSessionCookies', async () => {
      process.env.NODE_ENV = 'development';
      process.env.FRONTEND_URL = 'http://localhost:3000';
      process.env.API_PUBLIC_URL = 'http://localhost:3001';

      authServiceMock.login.mockResolvedValueOnce({
        sessionId: 'sess-local-login',
        user: { id: 'u-local', email: 'local@example.com' },
      });
      const httpReq = { ...reqMock, secure: false };
      await controller.login(
        { email: 'local@example.com', password: 'password123' },
        httpReq as Request,
        resMock as Response,
      );

      const loginSessionOpts = resMock.cookie.mock.calls[0][2];
      const loginCsrfOpts = resMock.cookie.mock.calls[1][2];
      expect(loginSessionOpts).not.toHaveProperty('domain');
      expect(loginCsrfOpts).not.toHaveProperty('domain');

      resMock.cookie.mockClear();
      googleTokenVerifierServiceMock.verify.mockResolvedValueOnce({
        email: 'local@example.com',
        name: 'Local User',
      });
      authServiceMock.googleSignIn.mockResolvedValueOnce({
        sessionId: 'sess-local-google',
        user: { id: 'u-local', email: 'local@example.com' },
      });
      await controller.googleSignIn(
        { credential: 'valid-cred', termsAccepted: true, ageConfirmed: true },
        httpReq as Request,
        resMock as Response,
      );

      const googleSessionOpts = resMock.cookie.mock.calls[0][2];
      const googleCsrfOpts = resMock.cookie.mock.calls[1][2];
      expect(googleSessionOpts).not.toHaveProperty('domain');
      expect(googleCsrfOpts).not.toHaveProperty('domain');

      authServiceMock.logout.mockResolvedValueOnce(undefined);
      await controller.logout(httpReq as Request, resMock as Response);
      expect(resMock.clearCookie.mock.calls[0][1]).not.toHaveProperty('domain');
      expect(resMock.clearCookie.mock.calls[1][1]).not.toHaveProperty('domain');
    });

    it('keeps email signup issuing zero cookies even in production cross-subdomain config', async () => {
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://example.com';
      process.env.API_PUBLIC_URL = 'https://api.example.com';

      authServiceMock.signup.mockResolvedValueOnce({
        message: 'Registration request received.',
      });

      const httpsReq = { ...reqMock, secure: true };
      const result = await controller.signup(
        {
          name: 'Signup User',
          email: 'signup@example.com',
          password: 'Password123!',
          termsAccepted: true,
          ageConfirmed: true,
        },
        httpsReq as Request,
      );

      expect(result).toEqual({ message: 'Registration request received.' });
      expect(resMock.cookie).not.toHaveBeenCalled();
    });
  });
});
