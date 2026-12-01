import { AllExceptionsFilter } from '../src/filters/all-exceptions.filter';
import { PinoLogger } from 'nestjs-pino';
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import * as argon2 from '@node-rs/argon2';
import * as _cookieParser from 'cookie-parser';
const cookieParser = (_cookieParser as any).default || _cookieParser;
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { AppModule } from '../src/app.module';
import {
  PrismaClient,
  SocialAccountRepository,
  SocialProvider,
  SocialAccountStatus,
  PostStatus,
  AuditAction,
  generateId,
  assertTestDatabaseUrl,
} from '@agency-os/database';
import { providerRegistry } from '@agency-os/providers';
import { loginAndGetSession } from './helpers';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Cross-Workspace OAuth Account Collision (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let socialAccountRepo: SocialAccountRepository;
  let redis: any;
  let syncQueue: Queue;

  let orgId: string;
  let userAId: string;
  let userBId: string;
  let wsA: string;
  let wsB: string;
  let emailA: string;
  let emailB: string;
  let sessionA: { combinedCookie: string; csrfToken: string };
  let sessionB: { combinedCookie: string; csrfToken: string };

  let prevMetaId: string | undefined;
  let prevMetaSecret: string | undefined;
  let prevApiPublicUrl: string | undefined;
  let prevFrontendUrl: string | undefined;

  const createdAccountIds: string[] = [];
  const createdPostIds: string[] = [];

  // Mocked Meta Graph responses keyed by authorization code or page id
  const metaRoutes: {
    codeToShortToken: Record<string, string>;
    shortToLongToken: Record<string, string>;
    longTokenToPages: Record<
      string,
      Array<{ id: string; name: string; access_token: string }>
    >;
    publishedRequests: Array<{ url: string; body: string }>;
    revokedCalls: string[];
  } = {
    codeToShortToken: {},
    shortToLongToken: {},
    longTokenToPages: {},
    publishedRequests: [],
    revokedCalls: [],
  };

  let fetchSpy: jest.SpyInstance;

  beforeAll(async () => {
    assertTestDatabaseUrl(process.env.DATABASE_URL);

    prevMetaId = process.env.META_CLIENT_ID;
    prevMetaSecret = process.env.META_CLIENT_SECRET;
    prevApiPublicUrl = process.env.API_PUBLIC_URL;
    prevFrontendUrl = process.env.FRONTEND_URL;

    process.env.META_CLIENT_ID = 'e2e-meta-client-id';
    process.env.META_CLIENT_SECRET = 'e2e-meta-client-secret';
    process.env.API_PUBLIC_URL = 'http://localhost:3001';
    process.env.FRONTEND_URL = 'http://localhost:3000';

    const realFetch = global.fetch.bind(global);
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (input: any, init?: RequestInit) => {
        const rawUrl = typeof input === 'string' ? input : input.toString();
        if (!rawUrl.startsWith('https://graph.facebook.com/')) {
          return realFetch(input, init);
        }

        const parsed = new URL(rawUrl);

        if (parsed.pathname.endsWith('/oauth/access_token')) {
          const grantType = parsed.searchParams.get('grant_type');
          if (grantType === 'fb_exchange_token') {
            const shortTok = parsed.searchParams.get('fb_exchange_token') || '';
            const longTok = metaRoutes.shortToLongToken[shortTok];
            if (!longTok) {
              return jsonResponse(
                { error: { message: 'Unknown short token' } },
                400,
              );
            }
            return jsonResponse({
              access_token: longTok,
              expires_in: 5184000,
            });
          }

          const code = parsed.searchParams.get('code') || '';
          const shortTok = metaRoutes.codeToShortToken[code];
          if (!shortTok) {
            return jsonResponse({ error: { message: 'Unknown code' } }, 400);
          }
          return jsonResponse({ access_token: shortTok });
        }

        if (parsed.pathname.endsWith('/me/accounts')) {
          const accessToken = parsed.searchParams.get('access_token') || '';
          const pages = metaRoutes.longTokenToPages[accessToken];
          if (!pages) {
            return jsonResponse(
              { error: { message: 'Unknown long token' } },
              401,
            );
          }
          return jsonResponse({ data: pages });
        }

        if (parsed.pathname.endsWith('/me/permissions')) {
          metaRoutes.revokedCalls.push(rawUrl);
          return jsonResponse({ success: true });
        }

        if (parsed.pathname.endsWith('/feed') && init?.method === 'POST') {
          const bodyStr = typeof init.body === 'string' ? init.body : '';
          metaRoutes.publishedRequests.push({ url: rawUrl, body: bodyStr });
          return jsonResponse({ id: `fb_post_${Date.now()}` });
        }

        return jsonResponse(
          { error: { message: `Unhandled mock Meta URL: ${rawUrl}` } },
          404,
        );
      });

    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalFilters(
      new AllExceptionsFilter(await app.resolve(PinoLogger)),
    );
    app.setGlobalPrefix('api');
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();

    prisma = moduleFixture.get(PrismaClient);
    socialAccountRepo = moduleFixture.get(SocialAccountRepository);
    redis = moduleFixture.get('REDIS_CLIENT');
    syncQueue = moduleFixture.get<Queue>(getQueueToken('sync'));

    const runSuffix = generateId().slice(0, 8);
    orgId = generateId();
    userAId = generateId();
    userBId = generateId();
    wsA = generateId();
    wsB = generateId();
    emailA = `oauth-collision-a-${runSuffix}@example.com`;
    emailB = `oauth-collision-b-${runSuffix}@example.com`;

    const passwordHash = await argon2.hash('password123');
    await prisma.user.createMany({
      data: [
        {
          id: userAId,
          email: emailA,
          hashedPassword: passwordHash,
          emailVerified: true,
          securityEpoch: 1,
        },
        {
          id: userBId,
          email: emailB,
          hashedPassword: passwordHash,
          emailVerified: true,
          securityEpoch: 1,
        },
      ],
    });

    await prisma.organization.create({
      data: {
        id: orgId,
        name: `OAuth Collision Org ${runSuffix}`,
      },
    });

    await prisma.workspace.create({
      data: {
        id: wsA,
        organizationId: orgId,
        name: 'Workspace A',
        members: {
          create: { id: generateId(), userId: userAId, role: 'OWNER' },
        },
      },
    });

    await prisma.workspace.create({
      data: {
        id: wsB,
        organizationId: orgId,
        name: 'Workspace B',
        members: {
          create: { id: generateId(), userId: userBId, role: 'OWNER' },
        },
      },
    });

    sessionA = await loginAndGetSession(app, emailA, 'password123');
    sessionB = await loginAndGetSession(app, emailB, 'password123');
  });

  afterAll(async () => {
    fetchSpy?.mockRestore();

    if (prevMetaId === undefined) delete process.env.META_CLIENT_ID;
    else process.env.META_CLIENT_ID = prevMetaId;
    if (prevMetaSecret === undefined) delete process.env.META_CLIENT_SECRET;
    else process.env.META_CLIENT_SECRET = prevMetaSecret;
    if (prevApiPublicUrl === undefined) delete process.env.API_PUBLIC_URL;
    else process.env.API_PUBLIC_URL = prevApiPublicUrl;
    if (prevFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = prevFrontendUrl;

    if (prisma) {
      try {
        await prisma.auditLog.deleteMany({
          where: { workspaceId: { in: [wsA, wsB] } },
        });
        await prisma.postPlatformVariant.deleteMany({
          where: { workspaceId: { in: [wsA, wsB] } },
        });
        await prisma.post.deleteMany({
          where: {
            OR: [
              { id: { in: createdPostIds } },
              { workspaceId: { in: [wsA, wsB] } },
            ],
          },
        });
        await prisma.socialAccount.deleteMany({
          where: {
            OR: [
              { id: { in: createdAccountIds } },
              { workspaceId: { in: [wsA, wsB] } },
            ],
          },
        });
        await prisma.workspaceMember.deleteMany({
          where: { workspaceId: { in: [wsA, wsB] } },
        });
        await prisma.workspace.deleteMany({
          where: { id: { in: [wsA, wsB] } },
        });
        await prisma.organization.deleteMany({ where: { id: orgId } });
        await prisma.user.deleteMany({
          where: { id: { in: [userAId, userBId] } },
        });
      } finally {
        if (redis) {
          const keys = await redis.keys('oauth:*');
          if (keys.length > 0) await redis.del(...keys);
        }

        if (app) {
          await app.close();
        }
      }
    } else if (app) {
      await app.close();
    }
  });

  async function initiateConnect(
    workspaceId: string,
    session: { combinedCookie: string; csrfToken: string },
  ): Promise<string> {
    const res = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${workspaceId}/oauth/facebook/connect`)
      .set('Cookie', session.combinedCookie)
      .set('x-csrf-token', session.csrfToken)
      .send({});

    expect(res.status).toBe(201);
    const state = new URL(res.body.url).searchParams.get('state');
    expect(state).toBeTruthy();
    return state!;
  }

  it('rejects single-profile Facebook callback in Workspace B, keeps Workspace A row & token byte-identical, and preserves Workspace A publishing', async () => {
    const runTag = generateId().slice(0, 8);
    const externalPageId = `fb-page-single-${runTag}`;
    const tokenA = `PAGE_TOKEN_A_${runTag}`;
    const tokenB = `PAGE_TOKEN_B_SHOULD_NOT_OVERWRITE_${runTag}`;

    metaRoutes.codeToShortToken[`code-single-a-${runTag}`] =
      `short-a-${runTag}`;
    metaRoutes.shortToLongToken[`short-a-${runTag}`] = `long-a-${runTag}`;
    metaRoutes.longTokenToPages[`long-a-${runTag}`] = [
      {
        id: externalPageId,
        name: `Workspace A Page ${runTag}`,
        access_token: tokenA,
      },
    ];

    metaRoutes.codeToShortToken[`code-single-b-${runTag}`] =
      `short-b-${runTag}`;
    metaRoutes.shortToLongToken[`short-b-${runTag}`] = `long-b-${runTag}`;
    metaRoutes.longTokenToPages[`long-b-${runTag}`] = [
      {
        id: externalPageId,
        name: `Workspace B Hijack Name ${runTag}`,
        access_token: tokenB,
      },
    ];

    // 1. Workspace A connects Page first
    const stateA = await initiateConnect(wsA, sessionA);
    const callbackA = await request(app.getHttpServer())
      .get('/api/v1/oauth/facebook/callback')
      .query({ code: `code-single-a-${runTag}`, state: stateA })
      .set('Cookie', sessionA.combinedCookie);

    expect(callbackA.status).toBe(302);
    expect(callbackA.headers.location).toBe(
      `http://localhost:3000/${wsA}/accounts`,
    );

    const accountBefore = await prisma.socialAccount.findUniqueOrThrow({
      where: {
        provider_externalId: {
          provider: SocialProvider.FACEBOOK,
          externalId: externalPageId,
        },
      },
      include: { connection: true },
    });
    createdAccountIds.push(accountBefore.id);
    expect(accountBefore.workspaceId).toBe(wsA);
    expect(accountBefore.connection).not.toBeNull();

    // 2. Workspace B tries to connect the SAME Page
    const syncSpy = jest.spyOn(syncQueue, 'add');
    const revokeCountBefore = metaRoutes.revokedCalls.length;
    const stateB = await initiateConnect(wsB, sessionB);

    const callbackB = await request(app.getHttpServer())
      .get('/api/v1/oauth/facebook/callback')
      .query({ code: `code-single-b-${runTag}`, state: stateB })
      .set('Cookie', sessionB.combinedCookie);

    expect(callbackB.status).toBe(302);
    expect(callbackB.headers.location).toBe(
      `http://localhost:3000/${wsB}/accounts?error=account_already_connected`,
    );

    // Zero sync jobs for Workspace B, zero revokeToken() calls to Meta
    const syncCallsForWsB = syncSpy.mock.calls.filter(
      (call) => call[1]?.workspaceId === wsB,
    );
    expect(syncCallsForWsB).toHaveLength(0);
    syncSpy.mockRestore();
    expect(metaRoutes.revokedCalls).toHaveLength(revokeCountBefore);

    // Workspace B got zero accounts; audit shows OAUTH_CONNECTION_FAILED (not OAUTH_RECONNECTED)
    const wsBAccounts = await prisma.socialAccount.findMany({
      where: { workspaceId: wsB, externalId: externalPageId },
    });
    expect(wsBAccounts).toHaveLength(0);

    const wsBFailureAudit = await prisma.auditLog.findFirst({
      where: {
        workspaceId: wsB,
        action: AuditAction.OAUTH_CONNECTION_FAILED,
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(wsBFailureAudit).not.toBeNull();
    expect((wsBFailureAudit!.metadata as any)?.reason).toBe(
      'ACCOUNT_ALREADY_CONNECTED',
    );

    const wsBReconnectAudit = await prisma.auditLog.findFirst({
      where: {
        workspaceId: wsB,
        action: AuditAction.OAUTH_RECONNECTED,
      },
    });
    expect(wsBReconnectAudit).toBeNull();

    // 3. Assert Workspace A row and stored connection are byte-identical
    const accountAfter = await prisma.socialAccount.findUniqueOrThrow({
      where: { id: accountBefore.id },
      include: { connection: true },
    });
    expect(accountAfter).toEqual(accountBefore);
    expect(accountAfter.connection).toEqual(accountBefore.connection);

    // 4. Publish regression: Workspace A publishes cleanly using Token A
    const createPostRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA}/posts`)
      .set('Cookie', sessionA.combinedCookie)
      .set('x-csrf-token', sessionA.csrfToken)
      .send({ content: `Publish regression after B attempt ${runTag}` });
    expect(createPostRes.status).toBe(201);
    const postId = createPostRes.body.id;
    createdPostIds.push(postId);

    const addPubRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA}/posts/${postId}/publications`)
      .set('Cookie', sessionA.combinedCookie)
      .set('x-csrf-token', sessionA.csrfToken)
      .send({ socialAccountId: accountAfter.id });
    expect(addPubRes.status).toBe(201);
    const variantId = addPubRes.body.id;

    const publishRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsA}/publications/${variantId}/publish`)
      .set('Cookie', sessionA.combinedCookie)
      .set('x-csrf-token', sessionA.csrfToken)
      .send();
    expect(publishRes.status).toBe(202);
    expect(publishRes.body.status).toBe(PostStatus.QUEUED);

    // Decrypt Workspace A's stored credentials and invoke Facebook publishing adapter
    const creds = await socialAccountRepo.getDecryptedCredentials(
      accountAfter.id,
    );
    expect(creds?.accessToken).toBe(tokenA);

    const fbAdapter = providerRegistry.getPublishingAdapter('FACEBOOK');
    const pubResult = await fbAdapter.publish(
      { accessToken: creds!.accessToken },
      {
        attemptId: `att-${runTag}`,
        targetId: variantId,
        workspaceId: wsA,
        externalAccountId: externalPageId,
        content: `Publish regression after B attempt ${runTag}`,
        media: [],
        providerOptions: {},
      },
      {
        getStream: async () => {
          throw new Error('Not used for text post');
        },
        getSignedReadUrl: async () => {
          throw new Error('Not used for text post');
        },
      },
      {
        onRemotePrepared: async () => {},
        beforeFinalMutation: async () => {},
      },
    );

    expect(pubResult.success).toBe(true);
    expect(metaRoutes.publishedRequests).toHaveLength(1);
    expect(metaRoutes.publishedRequests[0].url).toContain(
      `/${externalPageId}/feed`,
    );
    expect(metaRoutes.publishedRequests[0].body).toContain(
      `access_token=${encodeURIComponent(tokenA)}`,
    );
    expect(metaRoutes.publishedRequests[0].body).not.toContain(
      encodeURIComponent(tokenB),
    );
  });

  it('returns HTTP 409 on Workspace B discovery selection, preserves Redis discovery session, keeps Workspace A byte-identical, and lets Workspace B retry without the conflicting Page', async () => {
    const runTag = generateId().slice(0, 8);
    const ownedByAPageId = `fb-page-multi-a-${runTag}`;
    const freeForBPageId = `fb-page-multi-b-${runTag}`;
    const tokenMultiA = `PAGE_TOKEN_MULTI_A_${runTag}`;
    const tokenMultiBConflict = `PAGE_TOKEN_MULTI_B_CONFLICT_${runTag}`;
    const tokenMultiBFree = `PAGE_TOKEN_MULTI_B_FREE_${runTag}`;

    metaRoutes.codeToShortToken[`code-owner-a-${runTag}`] =
      `short-owner-a-${runTag}`;
    metaRoutes.shortToLongToken[`short-owner-a-${runTag}`] =
      `long-owner-a-${runTag}`;
    metaRoutes.longTokenToPages[`long-owner-a-${runTag}`] = [
      {
        id: ownedByAPageId,
        name: `Owned Multi Page A ${runTag}`,
        access_token: tokenMultiA,
      },
    ];

    metaRoutes.codeToShortToken[`code-multi-b-${runTag}`] =
      `short-multi-b-${runTag}`;
    metaRoutes.shortToLongToken[`short-multi-b-${runTag}`] =
      `long-multi-b-${runTag}`;
    metaRoutes.longTokenToPages[`long-multi-b-${runTag}`] = [
      {
        id: ownedByAPageId,
        name: `Conflicting Page ${runTag}`,
        access_token: tokenMultiBConflict,
      },
      {
        id: freeForBPageId,
        name: `Free Page For B ${runTag}`,
        access_token: tokenMultiBFree,
      },
    ];

    // 1. Workspace A connects ownedByAPageId
    const stateA = await initiateConnect(wsA, sessionA);
    const callbackA = await request(app.getHttpServer())
      .get('/api/v1/oauth/facebook/callback')
      .query({ code: `code-owner-a-${runTag}`, state: stateA })
      .set('Cookie', sessionA.combinedCookie);
    expect(callbackA.status).toBe(302);
    expect(callbackA.headers.location).toBe(
      `http://localhost:3000/${wsA}/accounts`,
    );

    const accountBefore = await prisma.socialAccount.findUniqueOrThrow({
      where: {
        provider_externalId: {
          provider: SocialProvider.FACEBOOK,
          externalId: ownedByAPageId,
        },
      },
      include: { connection: true },
    });
    createdAccountIds.push(accountBefore.id);

    // 2. Workspace B hits multi-profile callback -> discovery redirect
    const stateB = await initiateConnect(wsB, sessionB);
    const callbackB = await request(app.getHttpServer())
      .get('/api/v1/oauth/facebook/callback')
      .query({ code: `code-multi-b-${runTag}`, state: stateB })
      .set('Cookie', sessionB.combinedCookie);

    expect(callbackB.status).toBe(302);
    const redirectUrl = new URL(callbackB.headers.location);
    expect(redirectUrl.pathname).toBe(`/${wsB}/accounts/discovery`);
    const discoveryId = redirectUrl.searchParams.get('id');
    expect(discoveryId).toBeTruthy();

    // 3. Workspace B tries selecting BOTH ownedByAPageId + freeForBPageId -> 409 Conflict
    const syncSpy = jest.spyOn(syncQueue, 'add');
    const revokeCountBefore = metaRoutes.revokedCalls.length;

    const conflictRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsB}/oauth/discoveries/${discoveryId}/select`)
      .set('Cookie', sessionB.combinedCookie)
      .set('x-csrf-token', sessionB.csrfToken)
      .send({ profileIds: [ownedByAPageId, freeForBPageId] });

    expect(conflictRes.status).toBe(409);
    expect(JSON.stringify(conflictRes.body)).toMatch(
      /already connected to another workspace/i,
    );

    // Neither freeForBPageId nor ownedByAPageId written to Workspace B; zero sync jobs; zero revokeToken calls
    expect(
      await prisma.socialAccount.findUnique({
        where: {
          provider_externalId: {
            provider: SocialProvider.FACEBOOK,
            externalId: freeForBPageId,
          },
        },
      }),
    ).toBeNull();
    expect(
      syncSpy.mock.calls.filter((call) => call[1]?.workspaceId === wsB),
    ).toHaveLength(0);
    syncSpy.mockRestore();
    expect(metaRoutes.revokedCalls).toHaveLength(revokeCountBefore);

    // Workspace A row & encrypted token remain byte-identical
    const accountAfterConflict = await prisma.socialAccount.findUniqueOrThrow({
      where: { id: accountBefore.id },
      include: { connection: true },
    });
    expect(accountAfterConflict).toEqual(accountBefore);
    expect(accountAfterConflict.connection).toEqual(accountBefore.connection);

    // Discovery session preserved in Redis for retry
    const getDiscoveryRes = await request(app.getHttpServer())
      .get(`/api/v1/workspaces/${wsB}/oauth/discoveries/${discoveryId}`)
      .set('Cookie', sessionB.combinedCookie);
    expect(getDiscoveryRes.status).toBe(200);
    expect(getDiscoveryRes.body.profiles).toHaveLength(2);

    // 4. Workspace B retries selecting ONLY freeForBPageId -> succeeds
    const retryRes = await request(app.getHttpServer())
      .post(`/api/v1/workspaces/${wsB}/oauth/discoveries/${discoveryId}/select`)
      .set('Cookie', sessionB.combinedCookie)
      .set('x-csrf-token', sessionB.csrfToken)
      .send({ profileIds: [freeForBPageId] });
    expect(retryRes.status).toBe(201);
    expect(retryRes.body).toEqual({ success: true });

    const createdFreeB = await prisma.socialAccount.findUniqueOrThrow({
      where: {
        provider_externalId: {
          provider: SocialProvider.FACEBOOK,
          externalId: freeForBPageId,
        },
      },
    });
    createdAccountIds.push(createdFreeB.id);
    expect(createdFreeB.workspaceId).toBe(wsB);
    expect(createdFreeB.status).toBe(SocialAccountStatus.ACTIVE);

    // Workspace A still untouched
    const accountFinal = await prisma.socialAccount.findUniqueOrThrow({
      where: { id: accountBefore.id },
      include: { connection: true },
    });
    expect(accountFinal).toEqual(accountBefore);
    expect(
      (await socialAccountRepo.getDecryptedCredentials(accountBefore.id))
        ?.accessToken,
    ).toBe(tokenMultiA);
  });
});
