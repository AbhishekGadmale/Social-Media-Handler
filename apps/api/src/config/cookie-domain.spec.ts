import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { getLoggerToken, PinoLogger } from 'nestjs-pino';
import request from 'supertest';
import { UserRepository, WorkspaceMemberRepository } from '@agency-os/database';
import { SessionManager } from '@agency-os/session';
import { NEST_APP_OPTIONS, configureApp } from '../main';
import { resolveCookieDomain } from './cookie-domain';
import { AuthController } from '../modules/auth/auth.controller';
import { AuthService } from '../modules/auth/auth.service';
import { TurnstileService } from '../modules/auth/turnstile.service';
import { GoogleTokenVerifierService } from '../modules/auth/google-token-verifier.service';
import { AuditService } from '../modules/core/audit.service';
import { OAuthController } from '../modules/oauth/oauth.controller';
import { OAuthService } from '../modules/oauth/oauth.service';
import { EntitlementsService } from '../modules/billing/entitlements.service';

interface ParsedCookie {
  name: string;
  value: string;
  domain?: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: string;
  maxAge?: string;
  expires?: string;
}

function parseSetCookie(header: string): ParsedCookie {
  const parts = header.split(';').map((p) => p.trim());
  const [nameValue, ...attrs] = parts;
  const eqIdx = nameValue.indexOf('=');
  const name = nameValue.slice(0, eqIdx);
  const value = nameValue.slice(eqIdx + 1);
  const parsed: ParsedCookie = {
    name,
    value,
    httpOnly: false,
    secure: false,
  };
  for (const attr of attrs) {
    const attrEq = attr.indexOf('=');
    const key = (attrEq === -1 ? attr : attr.slice(0, attrEq)).toLowerCase();
    const val = attrEq === -1 ? '' : attr.slice(attrEq + 1);
    if (key === 'domain') parsed.domain = val.replace(/^\./, '').toLowerCase();
    else if (key === 'httponly') parsed.httpOnly = true;
    else if (key === 'secure') parsed.secure = true;
    else if (key === 'samesite') parsed.sameSite = val.toLowerCase();
    else if (key === 'max-age') parsed.maxAge = val;
    else if (key === 'expires') parsed.expires = val;
  }
  return parsed;
}

function getSetCookieHeaders(headers: Record<string, unknown>): string[] {
  const raw = headers['set-cookie'];
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string');
  }
  return typeof raw === 'string' ? [raw] : [];
}

/**
 * Simulates RFC 6265 browser JS document.cookie visibility on `frontendHost`
 * for a cookie issued by `apiHost`.
 * Host-only cookies (no Domain attribute) are invisible to other subdomains/apex.
 */
function isCookieReadableByFrontendJs(
  cookie: ParsedCookie,
  frontendHost: string,
  apiHost: string,
): boolean {
  if (cookie.httpOnly) return false;
  if (!cookie.domain) {
    return frontendHost.toLowerCase() === apiHost.toLowerCase();
  }
  const f = frontendHost.toLowerCase();
  const a = apiHost.toLowerCase();
  const d = cookie.domain.toLowerCase();
  const matchesFrontend = f === d || f.endsWith(`.${d}`);
  const matchesApi = a === d || a.endsWith(`.${d}`);
  return matchesFrontend && matchesApi;
}

describe('Cross-subdomain CSRF & Session Cookie Integration (NestFactory + AuthController + OAuthController)', () => {
  const originalEnv = process.env;
  let appsToClose: NestExpressApplication[] = [];

  const authServiceMock = {
    login: vi.fn(),
    googleSignIn: vi.fn(),
    logout: vi.fn(),
  };
  const turnstileServiceMock = {
    verify: vi.fn(),
  };
  const googleTokenVerifierServiceMock = {
    verify: vi.fn(),
  };
  const sessionManagerMock = {
    validateSession: vi.fn(),
    destroySession: vi.fn(),
  };
  const userRepositoryMock = {
    findById: vi.fn(),
  };
  const memberRepoMock = {
    findByWorkspaceAndUserId: vi.fn(),
    findMembershipsByUserId: vi.fn(),
  };
  const oauthServiceMock = {
    generateAuthUrl: vi.fn(),
  };
  const entitlementsServiceMock = {
    assertWorkspaceWritable: vi.fn(),
  };

  @Module({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 100 }])],
    controllers: [AuthController, OAuthController],
    providers: [
      { provide: AuthService, useValue: authServiceMock },
      { provide: WorkspaceMemberRepository, useValue: memberRepoMock },
      {
        provide: AuditService,
        useValue: { logAction: vi.fn(), logActionBestEffort: vi.fn() },
      },
      { provide: TurnstileService, useValue: turnstileServiceMock },
      {
        provide: GoogleTokenVerifierService,
        useValue: googleTokenVerifierServiceMock,
      },
      { provide: SessionManager, useValue: sessionManagerMock },
      { provide: UserRepository, useValue: userRepositoryMock },
      { provide: OAuthService, useValue: oauthServiceMock },
      { provide: EntitlementsService, useValue: entitlementsServiceMock },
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
      {
        provide: PinoLogger,
        useValue: { error: vi.fn(), setContext: vi.fn() },
      },
      { provide: APP_GUARD, useClass: ThrottlerGuard },
    ],
  })
  class TestCookieDomainModule {}

  const bootApp = async (envOverrides: Record<string, string | undefined>) => {
    process.env = { ...originalEnv };
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    delete process.env.ALLOW_INSECURE_HTTP_AUTH;

    const app = await NestFactory.create<NestExpressApplication>(
      TestCookieDomainModule,
      { ...NEST_APP_OPTIONS, logger: false },
    );
    await configureApp(app);
    await app.init();
    appsToClose.push(app);
    return app;
  };

  const validWorkspaceId = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    authServiceMock.login.mockResolvedValue({
      sessionId: 'sess-prod-123',
      user: { id: 'user-1', email: 'user@example.com' },
    });
    authServiceMock.googleSignIn.mockResolvedValue({
      sessionId: 'sess-google-123',
      user: { id: 'user-1', email: 'user@example.com' },
    });
    authServiceMock.logout.mockResolvedValue(undefined);
    googleTokenVerifierServiceMock.verify.mockResolvedValue({
      email: 'user@example.com',
      name: 'Test User',
    });
    sessionManagerMock.validateSession.mockResolvedValue({
      userId: 'user-1',
      securityEpoch: 1,
    });
    userRepositoryMock.findById.mockResolvedValue({
      id: 'user-1',
      email: 'user@example.com',
      emailVerified: true,
      securityEpoch: 1,
    });
    memberRepoMock.findByWorkspaceAndUserId.mockResolvedValue({
      role: 'OWNER',
      clientId: null,
    });
    entitlementsServiceMock.assertWorkspaceWritable.mockResolvedValue(
      undefined,
    );
    oauthServiceMock.generateAuthUrl.mockResolvedValue(
      'https://www.linkedin.com/oauth/v2/authorization?state=abc',
    );
  });

  afterEach(async () => {
    await Promise.all(appsToClose.map((app) => app.close()));
    appsToClose = [];
    process.env = originalEnv;
  });

  it('POST without readable csrfToken cookie returns 403; login sets shared Domain in production so logout returns 200 and LinkedIn connect succeeds', async () => {
    const app = await bootApp({
      NODE_ENV: 'production',
      TRUST_PROXY: '2',
      FRONTEND_URL: 'https://example.com',
      API_PUBLIC_URL: 'https://api.example.com',
    });

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.10, 127.0.0.1')
      .send({ email: 'user@example.com', password: 'Password123!' });

    expect(loginRes.status).toBe(200);
    const setCookies = getSetCookieHeaders(loginRes.headers);
    expect(setCookies.length).toBeGreaterThan(0);

    const parsedCookies = setCookies.map(parseSetCookie);
    const sessionCookie = parsedCookies.find((c) => c.name === 'session');
    const csrfCookie = parsedCookies.find((c) => c.name === 'csrfToken');

    expect(sessionCookie).toBeDefined();
    expect(csrfCookie).toBeDefined();

    // Verify shared domain & unchanged security attributes
    expect(sessionCookie!.domain).toBe('example.com');
    expect(sessionCookie!.httpOnly).toBe(true);
    expect(sessionCookie!.secure).toBe(true);
    expect(sessionCookie!.sameSite).toBe('lax');
    expect(sessionCookie!.maxAge).toBe(String(7 * 24 * 60 * 60));

    expect(csrfCookie!.domain).toBe('example.com');
    expect(csrfCookie!.httpOnly).toBe(false);
    expect(csrfCookie!.secure).toBe(true);
    expect(csrfCookie!.sameSite).toBe('lax');
    expect(csrfCookie!.maxAge).toBe(String(7 * 24 * 60 * 60));

    const cookieHeader = `session=${sessionCookie!.value}; csrfToken=${csrfCookie!.value}`;

    // Red case simulation: when frontend JS cannot read csrfToken, no x-csrf-token header is sent -> 403
    const logoutWithoutHeader = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.10, 127.0.0.1')
      .set('Cookie', cookieHeader);
    expect(logoutWithoutHeader.status).toBe(403);
    expect(logoutWithoutHeader.body.error?.message).toBe('CSRF token mismatch');

    const linkedinWithoutHeader = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${validWorkspaceId}/oauth/linkedin/connect`)
      .query({ scopes: 'w_member_social' })
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.10, 127.0.0.1')
      .set('Cookie', cookieHeader);
    expect(linkedinWithoutHeader.status).toBe(403);
    expect(linkedinWithoutHeader.body.error?.message).toBe(
      'CSRF token mismatch',
    );

    // Green case: frontend JS on apex example.com reads csrfToken because Domain=example.com
    expect(
      isCookieReadableByFrontendJs(
        csrfCookie!,
        'example.com',
        'api.example.com',
      ),
    ).toBe(true);

    const linkedinWithHeader = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${validWorkspaceId}/oauth/linkedin/connect`)
      .query({ scopes: 'w_member_social' })
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.10, 127.0.0.1')
      .set('Cookie', cookieHeader)
      .set('x-csrf-token', csrfCookie!.value);
    expect(linkedinWithHeader.status).toBe(201);
    expect(linkedinWithHeader.body.url).toContain('linkedin.com');

    const logoutWithHeader = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.10, 127.0.0.1')
      .set('Cookie', cookieHeader)
      .set('x-csrf-token', csrfCookie!.value);
    expect(logoutWithHeader.status).toBe(200);

    const clearCookies = getSetCookieHeaders(logoutWithHeader.headers).map(
      parseSetCookie,
    );
    const clearedSession = clearCookies.find(
      (c) => c.name === 'session' && c.domain === 'example.com',
    );
    const clearedCsrf = clearCookies.find(
      (c) => c.name === 'csrfToken' && c.domain === 'example.com',
    );
    expect(clearedSession?.domain).toBe('example.com');
    expect(clearedSession?.httpOnly).toBe(true);
    expect(clearedSession?.secure).toBe(true);
    expect(clearedSession?.sameSite).toBe('lax');
    expect(clearedSession?.value).toBe('');
    expect(clearedCsrf?.domain).toBe('example.com');
    expect(clearedCsrf?.httpOnly).toBe(false);
    expect(clearedCsrf?.secure).toBe(true);
    expect(clearedCsrf?.sameSite).toBe('lax');
    expect(clearedCsrf?.value).toBe('');
  });

  it('purges legacy host-only cookies when a returning browser logs in again under production shared-domain config', async () => {
    const app = await bootApp({
      NODE_ENV: 'production',
      TRUST_PROXY: '2',
      FRONTEND_URL: 'https://example.com',
      API_PUBLIC_URL: 'https://api.example.com',
    });

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.15, 127.0.0.1')
      .set('Cookie', 'session=stale-host-only; csrfToken=stale-host-only-csrf')
      .send({ email: 'user@example.com', password: 'Password123!' });

    expect(loginRes.status).toBe(200);
    const parsedCookies = getSetCookieHeaders(loginRes.headers).map(
      parseSetCookie,
    );
    const sharedSession = parsedCookies.find(
      (c) => c.name === 'session' && c.domain === 'example.com',
    );
    const sharedCsrf = parsedCookies.find(
      (c) => c.name === 'csrfToken' && c.domain === 'example.com',
    );
    const clearedHostSession = parsedCookies.find(
      (c) => c.name === 'session' && !c.domain,
    );
    const clearedHostCsrf = parsedCookies.find(
      (c) => c.name === 'csrfToken' && !c.domain,
    );

    expect(sharedSession?.value).toBe('sess-prod-123');
    expect(sharedCsrf?.value).toMatch(/^[a-f0-9]{64}$/);
    expect(clearedHostSession?.value).toBe('');
    expect(clearedHostSession?.expires).toBeDefined();
    expect(clearedHostCsrf?.value).toBe('');
    expect(clearedHostCsrf?.expires).toBeDefined();
  });

  it('googleSignIn (Google signup/login) sets shared Domain in production apex+api config and clearSessionCookies matches', async () => {
    const app = await bootApp({
      NODE_ENV: 'production',
      TRUST_PROXY: '2',
      FRONTEND_URL: 'https://example.com',
      API_PUBLIC_URL: 'https://api.example.com',
    });

    const googleRes = await request(app.getHttpServer())
      .post('/api/v1/auth/google')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.11, 127.0.0.1')
      .send({
        credential: 'valid-google-token',
        termsAccepted: true,
        ageConfirmed: true,
      });

    expect(googleRes.status).toBe(200);
    const parsedCookies = getSetCookieHeaders(googleRes.headers).map(
      parseSetCookie,
    );
    const sessionCookie = parsedCookies.find((c) => c.name === 'session');
    const csrfCookie = parsedCookies.find((c) => c.name === 'csrfToken');

    expect(sessionCookie?.domain).toBe('example.com');
    expect(sessionCookie?.httpOnly).toBe(true);
    expect(sessionCookie?.secure).toBe(true);
    expect(sessionCookie?.sameSite).toBe('lax');

    expect(csrfCookie?.domain).toBe('example.com');
    expect(csrfCookie?.httpOnly).toBe(false);
    expect(csrfCookie?.secure).toBe(true);
    expect(csrfCookie?.sameSite).toBe('lax');

    expect(
      isCookieReadableByFrontendJs(
        csrfCookie!,
        'example.com',
        'api.example.com',
      ),
    ).toBe(true);

    const logoutRes = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.11, 127.0.0.1')
      .set(
        'Cookie',
        `session=${sessionCookie!.value}; csrfToken=${csrfCookie!.value}`,
      )
      .set('x-csrf-token', csrfCookie!.value);

    expect(logoutRes.status).toBe(200);
    const clearCookies = getSetCookieHeaders(logoutRes.headers).map(
      parseSetCookie,
    );
    expect(clearCookies.find((c) => c.name === 'session')?.domain).toBe(
      'example.com',
    );
    expect(clearCookies.find((c) => c.name === 'csrfToken')?.domain).toBe(
      'example.com',
    );
  });

  it('omits Domain on localhost in development for login, googleSignIn, and logout', async () => {
    const app = await bootApp({
      NODE_ENV: 'development',
      FRONTEND_URL: 'http://localhost:3000',
      API_PUBLIC_URL: 'http://localhost:3001',
    });

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: 'user@example.com', password: 'Password123!' });
    expect(loginRes.status).toBe(200);

    const loginHeaders = getSetCookieHeaders(loginRes.headers);
    for (const h of loginHeaders) {
      expect(h).not.toMatch(/;\s*Domain=/i);
    }

    const parsed = loginHeaders.map(parseSetCookie);
    const sessionCookie = parsed.find((c) => c.name === 'session')!;
    const csrfCookie = parsed.find((c) => c.name === 'csrfToken')!;
    expect(sessionCookie.secure).toBe(false);
    expect(csrfCookie.secure).toBe(false);

    const googleRes = await request(app.getHttpServer())
      .post('/api/v1/auth/google')
      .send({
        credential: 'valid-google-token',
        termsAccepted: true,
        ageConfirmed: true,
      });
    expect(googleRes.status).toBe(200);
    for (const h of getSetCookieHeaders(googleRes.headers)) {
      expect(h).not.toMatch(/;\s*Domain=/i);
    }

    const logoutRes = await request(app.getHttpServer())
      .post('/api/v1/auth/logout')
      .set(
        'Cookie',
        `session=${sessionCookie.value}; csrfToken=${csrfCookie.value}`,
      )
      .set('x-csrf-token', csrfCookie.value);
    expect(logoutRes.status).toBe(200);
    for (const h of getSetCookieHeaders(logoutRes.headers)) {
      expect(h).not.toMatch(/;\s*Domain=/i);
    }
  });

  it('omits Domain on same-origin production ingress (frontend and api share host) while keeping Secure=true', async () => {
    const app = await bootApp({
      NODE_ENV: 'production',
      TRUST_PROXY: '2',
      FRONTEND_URL: 'https://staging.example.com',
      API_PUBLIC_URL: 'https://staging.example.com',
    });

    const loginRes = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('X-Forwarded-Proto', 'https')
      .set('X-Forwarded-For', '203.0.113.12, 127.0.0.1')
      .send({ email: 'user@example.com', password: 'Password123!' });
    expect(loginRes.status).toBe(200);

    const setCookies = getSetCookieHeaders(loginRes.headers);
    for (const h of setCookies) {
      expect(h).not.toMatch(/;\s*Domain=/i);
    }
    const parsed = setCookies.map(parseSetCookie);
    const csrfCookie = parsed.find((c) => c.name === 'csrfToken')!;
    expect(csrfCookie.secure).toBe(true);
    expect(
      isCookieReadableByFrontendJs(
        csrfCookie,
        'staging.example.com',
        'staging.example.com',
      ),
    ).toBe(true);
  });
});

describe('resolveCookieDomain unit cases', () => {
  it('derives shared registrable domain for apex frontend and api subdomain', () => {
    expect(
      resolveCookieDomain('https://example.com', 'https://api.example.com'),
    ).toBe('example.com');
  });

  it('derives shared domain for sibling subdomains and multi-level subdomains', () => {
    expect(
      resolveCookieDomain('https://app.example.com', 'https://api.example.com'),
    ).toBe('example.com');
    expect(
      resolveCookieDomain(
        'https://staging.example.com',
        'https://api.staging.example.com',
      ),
    ).toBe('staging.example.com');
    expect(
      resolveCookieDomain(
        'https://app.example.co.uk',
        'https://api.example.co.uk',
      ),
    ).toBe('example.co.uk');
  });

  it('normalizes mixed case and trailing dots', () => {
    expect(
      resolveCookieDomain(
        'HTTPS://Example.COM./dashboard',
        'https://API.example.com/',
      ),
    ).toBe('example.com');
  });

  it('omits domain (returns undefined) on localhost, loopback, and IP hosts', () => {
    expect(
      resolveCookieDomain('http://localhost:3000', 'http://localhost:3001'),
    ).toBeUndefined();
    expect(
      resolveCookieDomain(
        'http://app.localhost:3000',
        'http://api.localhost:3001',
      ),
    ).toBeUndefined();
    expect(
      resolveCookieDomain('http://127.0.0.1:3000', 'http://127.0.0.1:3001'),
    ).toBeUndefined();
    expect(
      resolveCookieDomain('http://[::1]:3000', 'http://[::1]:3001'),
    ).toBeUndefined();
    expect(
      resolveCookieDomain('http://10.0.1.5:3000', 'http://192.168.1.5:3001'),
    ).toBeUndefined();
  });

  it('omits domain on identical hosts (same-origin ingress)', () => {
    expect(
      resolveCookieDomain(
        'https://staging.example.com',
        'https://staging.example.com',
      ),
    ).toBeUndefined();
  });

  it('omits domain for unrelated domains, public ccTLD suffixes, missing, or malformed URLs', () => {
    expect(
      resolveCookieDomain('https://app.foo.com', 'https://api.bar.com'),
    ).toBeUndefined();
    expect(
      resolveCookieDomain('https://foo.co.uk', 'https://bar.co.uk'),
    ).toBeUndefined();
    expect(resolveCookieDomain(undefined, undefined)).toBeUndefined();
    expect(
      resolveCookieDomain('https://example.com', undefined),
    ).toBeUndefined();
    expect(
      resolveCookieDomain('not-a-url', 'https://api.example.com'),
    ).toBeUndefined();
  });
});
