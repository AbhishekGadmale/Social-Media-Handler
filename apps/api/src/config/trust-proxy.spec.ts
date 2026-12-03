import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Controller, Get, Module, Req } from '@nestjs/common';
import { APP_GUARD, NestFactory } from '@nestjs/core';
import {
  ExpressAdapter,
  NestExpressApplication,
} from '@nestjs/platform-express';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import type { Express, Request, Response } from 'express';
import { PinoLogger } from 'nestjs-pino';
import request from 'supertest';
import { UserRepository, WorkspaceMemberRepository } from '@agency-os/database';
import { SessionManager } from '@agency-os/session';
import { parseTrustProxy, configureTrustProxy } from './trust-proxy';
import { NEST_APP_OPTIONS, configureApp } from '../main';
import { AuthController } from '../modules/auth/auth.controller';
import { AuthService } from '../modules/auth/auth.service';
import { TurnstileService } from '../modules/auth/turnstile.service';
import { GoogleTokenVerifierService } from '../modules/auth/google-token-verifier.service';
import { AuditService } from '../modules/core/audit.service';

@Controller('test-proxy-probe')
class TrustProxyProbeController {
  @Get()
  probe(@Req() req: Request) {
    return {
      ip: req.ip,
      ips: req.ips,
      protocol: req.protocol,
      secure: req.secure,
    };
  }
}

describe('Trust Proxy Configuration', () => {
  describe('parseTrustProxy unit tests', () => {
    it('development with no TRUST_PROXY defaults to false (disabled)', () => {
      expect(parseTrustProxy(undefined, false)).toBe(false);
      expect(parseTrustProxy('', false)).toBe(false);
      expect(parseTrustProxy('   ', false)).toBe(false);
    });

    it('production with no TRUST_PROXY defaults to 1 (one hop)', () => {
      expect(parseTrustProxy(undefined, true)).toBe(1);
      expect(parseTrustProxy('', true)).toBe(1);
      expect(parseTrustProxy('   ', true)).toBe(1);
    });

    it('explicit numeric TRUST_PROXY is honored', () => {
      expect(parseTrustProxy('1', false)).toBe(1);
      expect(parseTrustProxy('2', false)).toBe(2);
      expect(parseTrustProxy('5', true)).toBe(5);
    });

    it('explicit boolean values are parsed', () => {
      expect(parseTrustProxy('true', false)).toBe(true);
      expect(parseTrustProxy('false', true)).toBe(false);
      expect(parseTrustProxy('0', true)).toBe(false);
    });

    it('malformed TRUST_PROXY fails fast', () => {
      expect(() => parseTrustProxy('invalid', false)).toThrow(
        /Invalid TRUST_PROXY configuration/,
      );
      expect(() => parseTrustProxy('-1', false)).toThrow(
        /Invalid TRUST_PROXY configuration/,
      );
      expect(() => parseTrustProxy('1.5', false)).toThrow(
        /Invalid TRUST_PROXY configuration/,
      );
      expect(() => parseTrustProxy('NaN', false)).toThrow(
        /Invalid TRUST_PROXY configuration/,
      );
      expect(() => parseTrustProxy('yes', false)).toThrow(
        /Invalid TRUST_PROXY configuration/,
      );
    });
  });

  describe('Express integration tests with real requests', () => {
    const createTestApp = (trustProxyEnv?: string, isProduction = false) => {
      const adapter = new ExpressAdapter();
      const app: Express = adapter.getInstance<Express>();
      configureTrustProxy(app, trustProxyEnv, isProduction);
      app.get('/test-proxy', (req: Request, res: Response) => {
        res.json({
          ip: req.ip,
          ips: req.ips,
          protocol: req.protocol,
          secure: req.secure,
        });
      });
      return app;
    };

    it('development with no TRUST_PROXY does not trust forwarded IP headers', async () => {
      const app = createTestApp(undefined, false);
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '203.0.113.195')
        .set('X-Forwarded-Proto', 'https');

      expect(res.status).toBe(200);
      expect(res.body.ip).not.toBe('203.0.113.195');
      expect(res.body.protocol).toBe('http');
      expect(res.body.secure).toBe(false);
      expect(res.body.ips).toEqual([]);
    });

    it('forwarded client IP resolves correctly through one trusted hop in production default', async () => {
      const app = createTestApp(undefined, true);
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '198.51.100.25')
        .set('X-Forwarded-Proto', 'https');

      expect(res.status).toBe(200);
      expect(res.body.ip).toBe('198.51.100.25');
      expect(res.body.protocol).toBe('https');
      expect(res.body.secure).toBe(true);
    });

    it('spoofed leftmost X-Forwarded-For does not become the trusted client IP when trusting 1 hop', async () => {
      const app = createTestApp('1', false);
      // Attacker spoofed 1.1.1.1, upstream proxy appended real client IP 203.0.113.50
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '1.1.1.1, 203.0.113.50')
        .set('X-Forwarded-Proto', 'https');

      expect(res.status).toBe(200);
      expect(res.body.ip).toBe('203.0.113.50');
      expect(res.body.ip).not.toBe('1.1.1.1');
    });

    it('explicit numeric TRUST_PROXY=2 trusts two hops', async () => {
      const app = createTestApp('2', false);
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '203.0.113.195, 198.51.100.17');

      expect(res.status).toBe(200);
      expect(res.body.ip).toBe('203.0.113.195');
    });

    it('X-Forwarded-Proto=https makes req.protocol resolve correctly when proxy trust is enabled', async () => {
      const app = createTestApp('1', false);
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '198.51.100.25')
        .set('X-Forwarded-Proto', 'https');

      expect(res.status).toBe(200);
      expect(res.body.protocol).toBe('https');
      expect(res.body.secure).toBe(true);
    });

    it('3-entry spoof chain with trust=1 only trusts rightmost upstream-appended address', async () => {
      const app = createTestApp('1', false);
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '1.1.1.1, 2.2.2.2, 203.0.113.50');

      expect(res.status).toBe(200);
      expect(res.body.ip).toBe('203.0.113.50');
      expect(res.body.ip).not.toBe('1.1.1.1');
      expect(res.body.ip).not.toBe('2.2.2.2');
    });

    it('pin dangerous TRUST_PROXY=true semantics (trusts leftmost attacker-controlled address)', async () => {
      const app = createTestApp('true', false);
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '1.1.1.1, 203.0.113.50');

      expect(res.status).toBe(200);
      expect(res.body.ip).toBe('1.1.1.1');
    });

    it('Cloudflare Tunnel 2-hop topology (TRUST_PROXY=2) resolves true client IP from [client, 127.0.0.1]', async () => {
      const app = createTestApp('2', false);
      // Cloudflare Edge sends real client IP 203.0.113.195. NGINX on host appends loopback 127.0.0.1.
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '203.0.113.195, 127.0.0.1')
        .set('X-Forwarded-Proto', 'https');

      expect(res.status).toBe(200);
      expect(res.body.ip).toBe('203.0.113.195');
      expect(res.body.protocol).toBe('https');
      expect(res.body.secure).toBe(true);
    });

    it('demonstrates why TRUST_PROXY=1 fails in Cloudflare Tunnel (collapses client IP to loopback 127.0.0.1)', async () => {
      const app = createTestApp('1', false);
      // With trust=1, Express only trusts NGINX and picks the rightmost address (127.0.0.1), breaking IP rate limiting
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '203.0.113.195, 127.0.0.1')
        .set('X-Forwarded-Proto', 'https');

      expect(res.status).toBe(200);
      expect(res.body.ip).toBe('127.0.0.1'); // Explains why TRUST_PROXY=2 is necessary for Tunnel
    });

    it('TRUST_PROXY=2 rejects spoofed client header when attacker prepends spoofed IP', async () => {
      const app = createTestApp('2', false);
      // Attacker sends 1.1.1.1. Edge appends real client 203.0.113.195. NGINX appends 127.0.0.1.
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '1.1.1.1, 203.0.113.195, 127.0.0.1')
        .set('X-Forwarded-Proto', 'https');

      expect(res.status).toBe(200);
      expect(res.body.ip).toBe('203.0.113.195');
      expect(res.body.ip).not.toBe('1.1.1.1');
    });

    it('TRUST_PROXY=2 evaluates req.secure=false when X-Forwarded-Proto is http', async () => {
      const app = createTestApp('2', false);
      const res = await request(app)
        .get('/test-proxy')
        .set('X-Forwarded-For', '203.0.113.195, 127.0.0.1')
        .set('X-Forwarded-Proto', 'http');

      expect(res.status).toBe(200);
      expect(res.body.protocol).toBe('http');
      expect(res.body.secure).toBe(false);
    });
  });

  describe('NestJS configureApp integration tests (NestFactory + AuthController)', () => {
    const originalEnv = process.env;
    let appsToClose: NestExpressApplication[] = [];

    const authServiceMock = {
      signup: vi.fn(),
      verifyEmail: vi.fn(),
    };
    const turnstileServiceMock = {
      verify: vi.fn(),
    };

    @Module({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 2 }])],
      controllers: [AuthController, TrustProxyProbeController],
      providers: [
        { provide: AuthService, useValue: authServiceMock },
        { provide: WorkspaceMemberRepository, useValue: {} },
        {
          provide: AuditService,
          useValue: { logAction: vi.fn(), logActionBestEffort: vi.fn() },
        },
        { provide: TurnstileService, useValue: turnstileServiceMock },
        { provide: GoogleTokenVerifierService, useValue: {} },
        { provide: SessionManager, useValue: {} },
        { provide: UserRepository, useValue: {} },
        {
          provide: PinoLogger,
          useValue: { error: vi.fn(), setContext: vi.fn() },
        },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    })
    class TestTrustProxyModule {}

    const bootConfiguredNestApp = async (
      trustProxyEnv: string | undefined,
      nodeEnv = 'production',
    ): Promise<NestExpressApplication> => {
      process.env.NODE_ENV = nodeEnv;
      if (trustProxyEnv === undefined) {
        delete process.env.TRUST_PROXY;
      } else {
        process.env.TRUST_PROXY = trustProxyEnv;
      }
      delete process.env.ALLOW_INSECURE_HTTP_AUTH;

      const app = await NestFactory.create<NestExpressApplication>(
        TestTrustProxyModule,
        { ...NEST_APP_OPTIONS, logger: false },
      );
      await configureApp(app);
      await app.init();
      appsToClose.push(app);
      return app;
    };

    beforeEach(() => {
      vi.clearAllMocks();
      process.env = { ...originalEnv };
      authServiceMock.signup.mockResolvedValue({
        message: 'Registration request received.',
      });
      authServiceMock.verifyEmail.mockResolvedValue({
        message: 'Email verified successfully.',
      });
      turnstileServiceMock.verify.mockResolvedValue(true);
    });

    afterEach(async () => {
      await Promise.all(appsToClose.map((app) => app.close()));
      appsToClose = [];
      process.env = originalEnv;
    });

    it('reproduces production failure unless trust proxy reaches Express: TRUST_PROXY=true makes req.secure=true and req.ip=forwarded IP on signup', async () => {
      const app = await bootConfiguredNestApp('true', 'production');

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/signup')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-For', '203.0.113.195')
        .send({
          name: 'Test User',
          email: 'user@example.com',
          password: 'StrongPassword#2026!',
          termsAccepted: true,
          ageConfirmed: true,
        });

      expect(res.status).toBe(201);
      expect(turnstileServiceMock.verify).toHaveBeenCalledWith(
        undefined,
        '203.0.113.195',
      );
      expect(authServiceMock.signup).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'user@example.com' }),
        undefined,
        expect.objectContaining({ ipAddress: '203.0.113.195' }),
      );
    });

    it('Cloudflare Tunnel TRUST_PROXY=2 passes signup and verify-email HTTPS gates and resolves real client req.ip', async () => {
      const app = await bootConfiguredNestApp('2', 'production');

      const probeRes = await request(app.getHttpServer())
        .get('/api/test-proxy-probe')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-For', '203.0.113.195, 127.0.0.1');

      expect(probeRes.status).toBe(200);
      expect(probeRes.body.secure).toBe(true);
      expect(probeRes.body.protocol).toBe('https');
      expect(probeRes.body.ip).toBe('203.0.113.195');

      const signupRes = await request(app.getHttpServer())
        .post('/api/v1/auth/signup')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-For', '198.51.100.77, 127.0.0.1')
        .send({
          name: 'Tunnel User',
          email: 'tunnel@example.com',
          password: 'StrongPassword#2026!',
          termsAccepted: true,
          ageConfirmed: true,
        });

      expect(signupRes.status).toBe(201);
      expect(authServiceMock.signup).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'tunnel@example.com' }),
        undefined,
        expect.objectContaining({ ipAddress: '198.51.100.77' }),
      );

      const verifyRes = await request(app.getHttpServer())
        .post('/api/v1/auth/verify-email')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-For', '198.51.100.77, 127.0.0.1')
        .send({ token: 'a'.repeat(32) });

      expect(verifyRes.status).toBe(200);
      expect(authServiceMock.verifyEmail).toHaveBeenCalledWith(
        'a'.repeat(32),
        undefined,
        expect.objectContaining({ ipAddress: '198.51.100.77' }),
      );
    });

    it('production with TRUST_PROXY unset defaults to 1 hop and passes signup HTTPS gate', async () => {
      const app = await bootConfiguredNestApp(undefined, 'production');

      const signupRes = await request(app.getHttpServer())
        .post('/api/v1/auth/signup')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-For', '198.51.100.25')
        .send({
          name: 'Default Prod User',
          email: 'default-prod@example.com',
          password: 'StrongPassword#2026!',
          termsAccepted: true,
          ageConfirmed: true,
        });

      expect(signupRes.status).toBe(201);
      expect(authServiceMock.signup).toHaveBeenCalledWith(
        expect.objectContaining({ email: 'default-prod@example.com' }),
        undefined,
        expect.objectContaining({ ipAddress: '198.51.100.25' }),
      );
    });

    it('still blocks plain HTTP signup in production when X-Forwarded-Proto is absent or http', async () => {
      const app = await bootConfiguredNestApp('2', 'production');

      const res = await request(app.getHttpServer())
        .post('/api/v1/auth/signup')
        .set('X-Forwarded-Proto', 'http')
        .set('X-Forwarded-For', '203.0.113.195, 127.0.0.1')
        .send({
          name: 'Http User',
          email: 'http@example.com',
          password: 'StrongPassword#2026!',
          termsAccepted: true,
          ageConfirmed: true,
        });

      expect(res.status).toBe(400);
      expect(res.body.error?.message).toMatch(
        /HTTPS is required for registration in production/,
      );
      expect(authServiceMock.signup).not.toHaveBeenCalled();
    });

    it('rate limits per forwarded client IP rather than collapsing users to loopback', async () => {
      const app = await bootConfiguredNestApp('2', 'production');

      for (let i = 0; i < 2; i++) {
        const res = await request(app.getHttpServer())
          .get('/api/test-proxy-probe')
          .set('X-Forwarded-Proto', 'https')
          .set('X-Forwarded-For', '203.0.113.10, 127.0.0.1');
        expect(res.status).toBe(200);
      }

      const throttledRes = await request(app.getHttpServer())
        .get('/api/test-proxy-probe')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-For', '203.0.113.10, 127.0.0.1');
      expect(throttledRes.status).toBe(429);

      const otherClientRes = await request(app.getHttpServer())
        .get('/api/test-proxy-probe')
        .set('X-Forwarded-Proto', 'https')
        .set('X-Forwarded-For', '198.51.100.20, 127.0.0.1');
      expect(otherClientRes.status).toBe(200);
      expect(otherClientRes.body.ip).toBe('198.51.100.20');
    });
  });
});
