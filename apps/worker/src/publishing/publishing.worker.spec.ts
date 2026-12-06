/* eslint-disable @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument */
import { Test, TestingModule } from '@nestjs/testing';
import {
  PrismaClient,
  PostStatus,
  SocialAccountStatus,
  SocialAccountRepository,
  SocialAccountWorkspaceConflictError,
  SocialProvider,
  generateId,
} from '@agency-os/database';
import { encrypt } from '@agency-os/database/src/crypto/encryption';
import { PublishingProcessor } from './publishing.processor';
import { PublishingDispatcher } from './publishing.dispatcher';
import { ExecutionValidator } from './execution.validator';
import { TokenService, AuthRequiredError } from './token.service';
import {
  ProviderRegistry,
  providerRegistry,
  IPublishingProvider,
  ProviderPublishResult,
  ProviderOptionsValidationResult,
  PublishingCapabilities,
  ProviderExecutionCredentials,
  ProviderPublicationInput,
} from '@agency-os/providers';
import { Queue } from 'bullmq';
import { assertTestDatabaseUrl } from '@agency-os/database';
import { getLoggerToken } from 'nestjs-pino';

// --- TEST PUBLISHING PROVIDER ---
class TestPublishingProvider implements IPublishingProvider {
  getPublishingCapabilities(): PublishingCapabilities {
    return {
      contentTypes: {
        TEXT_POST: { supported: true, maxLength: 5000 },
        IMAGE_POST: { supported: true, maxCount: 1 },
        MULTI_IMAGE_POST: { supported: false },
        VIDEO_POST: { supported: true },
        LINK_POST: { supported: true },
        DOCUMENT_POST: {
          supported: true,
          mimeTypes: ['application/pdf'],
          maxBytes: 104857600,
        },
      },
      features: [],
    };
  }
  deletePost = jest.fn();
  validateProviderOptions(options: unknown): ProviderOptionsValidationResult {
    return { valid: true, issues: [] };
  }
  async publish(
    credentials: ProviderExecutionCredentials,
    input: ProviderPublicationInput,
    mediaSource?: any,
    context?: any,
  ): Promise<ProviderPublishResult> {
    await Promise.resolve();
    if (input.content.includes('trigger-post-checkpoint-auth-fail')) {
      if (context?.beforeFinalMutation) {
        await context.beforeFinalMutation();
      }
      return {
        success: false,
        failureCategory: 'AUTH_REQUIRED',
        failureCode: 'PROVIDER_SCOPE_REQUIRED',
        message: 'Insufficient scopes',
      };
    }
    if (input.content.includes('trigger-validation-fail')) {
      return {
        success: false,
        failureCategory: 'VALIDATION',
        failureCode: 'BAD_CONTENT',
        message: 'Bad',
      };
    }
    if (input.content.includes('trigger-auth-fail')) {
      return {
        success: false,
        failureCategory: 'AUTH_REQUIRED',
        failureCode: 'TOKEN_EXPIRED',
        message: 'Expired',
      };
    }
    if (input.content.includes('trigger-unknown')) {
      return {
        success: false,
        failureCategory: 'UNKNOWN_RESULT',
        failureCode: 'TIMED_OUT',
        message: 'Timeout',
      };
    }
    if (input.content.includes('trigger-throw')) {
      throw new Error('Unhandled random explosion');
    }
    return {
      success: true,
      externalPostId: 'ext-' + input.targetId,
      publishedAt: new Date(),
    };
  }
}

// Ensure the fake provider is registered globally for tests
providerRegistry.register(
  'LINKEDIN',
  () => new TestPublishingProvider() as any,
);

describe('Publishing Worker (e2e)', () => {
  let moduleRef: TestingModule;
  let processor: PublishingProcessor;
  let dispatcher: PublishingDispatcher;
  let prisma: PrismaClient;
  let mockQueue: any;
  let tokenService: TokenService;

  beforeAll(async () => {
    const url = assertTestDatabaseUrl(
      process.env.TEST_DATABASE_URL ||
        'postgresql://postgres:password@localhost:5432/agency_os_test?schema=public',
    );

    prisma = new PrismaClient({
      datasources: {
        db: {
          url,
        },
      },
    });

    mockQueue = {
      add: jest.fn(),
    };

    const mockLogger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      setContext: jest.fn(),
    } as any;

    tokenService = new TokenService(prisma, mockLogger);
    jest
      .spyOn(tokenService, 'getExecutionCredentials')
      .mockImplementation((accountId) => {
        if (accountId === 'auth-fail-acc')
          return Promise.reject(new Error('Token is expired'));
        return Promise.resolve({ accessToken: 'fake-token' });
      });

    moduleRef = await Test.createTestingModule({
      providers: [
        PublishingProcessor,
        PublishingDispatcher,
        ExecutionValidator,
        { provide: TokenService, useValue: tokenService },
        { provide: PrismaClient, useValue: prisma },
        { provide: 'BullQueue_publish', useValue: mockQueue },
        { provide: ProviderRegistry, useValue: providerRegistry },
        { provide: 'IObjectStorage', useValue: { getStream: jest.fn() } },
        {
          provide: getLoggerToken(PublishingProcessor.name),
          useValue: mockLogger,
        },
        {
          provide: getLoggerToken(PublishingDispatcher.name),
          useValue: mockLogger,
        },
      ],
    })
      .overrideProvider(ProviderRegistry)
      .useValue(providerRegistry)
      .compile();

    processor = moduleRef.get(PublishingProcessor);
    dispatcher = moduleRef.get(PublishingDispatcher);
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await moduleRef.close();
  });

  beforeEach(async () => {
    mockQueue.add.mockClear();
    await prisma.publicationAttempt.deleteMany({});
    await prisma.postPlatformVariant.deleteMany({});
    await prisma.postMedia.deleteMany({});
    await prisma.mediaAsset.deleteMany({});
    await prisma.post.deleteMany({});
    await prisma.socialAccount.deleteMany({});
    await prisma.workspace.deleteMany({});
    await prisma.user.deleteMany({
      where: { email: { startsWith: 'worker-test' } },
    });
  });

  async function createFixture(
    status: PostStatus = PostStatus.QUEUED,
    content = 'Hello',
  ) {
    const wsId = generateId();
    await prisma.workspace.create({
      data: {
        id: wsId,
        name: 'Worker Test WS',
        organization: { create: { id: generateId(), name: 'Org' } },
      },
    });

    const accountId = generateId();
    await prisma.socialAccount.create({
      data: {
        id: accountId,
        workspaceId: wsId,
        provider: 'LINKEDIN',
        name: 'Test Acc',
        status: 'ACTIVE',
        externalId: generateId(),
        connection: {
          create: {
            encryptedAccessToken: 'enc',
            accessTokenIv: 'iv',
            accessTokenAuthTag: 'tag',
            keyVersion: 1,
            id: generateId(),
          },
        },
      },
    });

    const user = await prisma.user.create({
      data: {
        id: generateId(),
        email: `worker-test-${generateId()}@test.com`,
        hashedPassword: 'hash',
      },
    });

    const postId = generateId();
    await prisma.post.create({
      data: {
        id: postId,
        workspaceId: wsId,
        authorId: user.id,
        content,
        status: PostStatus.QUEUED,
      },
    });

    const variantId = generateId();
    const variant = await prisma.postPlatformVariant.create({
      data: {
        id: variantId,
        postId,
        workspaceId: wsId,
        socialAccountId: accountId,
        status,
        dispatchVersion: 1,
        queuedAt: status === PostStatus.QUEUED ? new Date() : null,
        scheduledAt:
          status === PostStatus.SCHEDULED ? new Date(Date.now() - 1000) : null, // Past due
      },
    });

    return { wsId, accountId, postId, variantId, variant };
  }

  describe('Publishing Dispatcher', () => {
    it('promotes due SCHEDULED to QUEUED and increments dispatchVersion', async () => {
      const { variantId, variant } = await createFixture(PostStatus.SCHEDULED);

      await dispatcher['promoteScheduled']();

      const updated = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(updated.status).toBe(PostStatus.QUEUED);
      expect(updated.dispatchVersion).toBe(2);
      expect(updated.queuedAt).not.toBeNull();
    });

    it('enqueues QUEUED targets with deterministic jobId', async () => {
      const { variantId, wsId, variant } = await createFixture(
        PostStatus.QUEUED,
      );

      await dispatcher['dispatchQueued']();

      expect(mockQueue.add).toHaveBeenCalledTimes(1);
      const [name, payload, options] = mockQueue.add.mock.calls[0];
      expect(name).toBe('publish-job');
      expect(payload).toEqual({
        workspaceId: wsId,
        publicationId: variantId,
        dispatchVersion: 1,
      });
      expect(options.jobId).toBe(`publication-${variantId}-v1`);
    });

    it('recovers stale PUBLISHING to UNKNOWN (heartbeat lost)', async () => {
      const { variantId } = await createFixture(PostStatus.PUBLISHING);

      await prisma.publicationAttempt.create({
        data: {
          id: generateId(),
          variantId,
          attemptNumber: 1,
          status: 'PUBLISHING',
          startedAt: new Date(Date.now() - 40 * 60 * 1000),
          executionHeartbeatAt: new Date(Date.now() - 10 * 60 * 1000), // 10 mins ago (stale > 5 mins)
        },
      });

      await dispatcher['recoverStalePublishing']();

      const updated = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(updated.status).toBe(PostStatus.UNKNOWN);

      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
      });
      expect(attempt?.status).toBe('FAILED');
      expect(attempt?.failureCategory).toBe('UNKNOWN_RESULT');
    });

    it('does NOT recover long-running job if heartbeat is recent', async () => {
      const { variantId } = await createFixture(PostStatus.PUBLISHING);

      await prisma.postPlatformVariant.update({
        where: { id: variantId },
        data: { publishingStartedAt: new Date(Date.now() - 40 * 60 * 1000) }, // 40 mins ago
      });

      await prisma.publicationAttempt.create({
        data: {
          id: generateId(),
          variantId,
          attemptNumber: 1,
          status: 'PUBLISHING',
          startedAt: new Date(Date.now() - 40 * 60 * 1000),
          executionHeartbeatAt: new Date(Date.now() - 1 * 60 * 1000), // 1 min ago (active < 5 mins)
        },
      });

      await dispatcher['recoverStalePublishing']();

      const updated = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(updated.status).toBe(PostStatus.PUBLISHING);

      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
      });
      expect(attempt?.status).toBe('PUBLISHING');
    });
  });

  describe('Publishing Processor', () => {
    it('successfully processes a valid job and reaches PUBLISHED', async () => {
      const { variantId, wsId } = await createFixture(PostStatus.QUEUED);

      await processor.process({
        id: 'job-1',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const updated = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(updated.status).toBe(PostStatus.PUBLISHED);
      expect(updated.externalPostId).toBe('ext-' + variantId);

      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
      });
      expect(attempt?.status).toBe('SUCCESS');
    });

    it('no-ops if job is stale (dispatchVersion mismatch)', async () => {
      const { variantId, wsId } = await createFixture(PostStatus.QUEUED);

      await processor.process({
        id: 'job-2',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 999,
        }, // Mismatch
      } as any);

      const updated = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(updated.status).toBe(PostStatus.QUEUED); // Unchanged
      const count = await prisma.publicationAttempt.count({
        where: { variantId },
      });
      expect(count).toBe(0); // No attempt created
    });

    it('transitions to FAILED on execution validation failure', async () => {
      // Content shape is unsupported if empty
      const { variantId, wsId } = await createFixture(PostStatus.QUEUED, '');
      await prisma.post.update({
        where: {
          id: (await prisma.postPlatformVariant.findUnique({
            where: { id: variantId },
          }))!.postId,
        },
        data: { content: '' },
      });

      await processor.process({
        id: 'job-3',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const updated = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(updated.status).toBe(PostStatus.FAILED);

      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
      });
      expect(attempt?.failureCategory).toBe('VALIDATION');
    });

    it('transitions to UNKNOWN on unhandled exception from provider', async () => {
      const { variantId, wsId } = await createFixture(
        PostStatus.QUEUED,
        'trigger-throw',
      );

      await processor.process({
        id: 'job-4',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const updated = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(updated.status).toBe(PostStatus.UNKNOWN);

      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
      });
      expect(attempt?.failureCategory).toBe('UNKNOWN_RESULT');
    });

    it('handles atomic claim correctly (two workers race)', async () => {
      const { variantId, wsId } = await createFixture(PostStatus.QUEUED);

      // Simulate first worker winning
      await prisma.postPlatformVariant.update({
        where: { id: variantId },
        data: { status: PostStatus.PUBLISHING },
      });

      // Second worker tries to process the SAME QUEUED job
      await processor.process({
        id: 'job-5',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      // Should NO-OP because status is no longer QUEUED
      const count = await prisma.publicationAttempt.count({
        where: { variantId },
      });
      expect(count).toBe(0);
    });

    it('sanitizes providerResponse and prevents leakage of arbitrary data', async () => {
      const { variantId, wsId } = await createFixture(
        PostStatus.QUEUED,
        'trigger-leak',
      );

      // Intercept provider publish to return a leaky response
      const adapter = moduleRef
        .get(ProviderRegistry)
        .getPublishingAdapter('LINKEDIN');
      jest.spyOn(adapter, 'publish').mockImplementationOnce(async () => {
        await Promise.resolve();
        await Promise.resolve();
        return {
          success: false,
          failureCategory: 'AUTH_REQUIRED',
          failureCode: 'TEST_LEAK',
          message: 'message containing SECRET_TEST_VALUE',
          // The leaky fields
          accessToken: 'SECRET_TEST_VALUE_TOKEN',
          refreshToken: 'SECRET_TEST_VALUE_REFRESH',
          authorization: 'Bearer SECRET_TEST_VALUE',
          cookie: 'session=SECRET_TEST_VALUE',
          oauthCode: 'SECRET_TEST_VALUE_CODE',
          oauthState: 'SECRET_TEST_VALUE_STATE',
          clientSecret: 'SECRET_TEST_VALUE_SECRET',
          nested: {
            arbitrary: 'SECRET_TEST_VALUE_ARBITRARY',
          },
        } as any;
      });

      await processor.process({
        id: 'job-leak',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const attempt = await prisma.publicationAttempt.findFirstOrThrow({
        where: { variantId },
      });

      const serialized = JSON.stringify(attempt.providerResponse);
      expect(serialized).not.toContain('SECRET_TEST_VALUE');
    });

    it('transitions socialAccount to REAUTH_REQUIRED when provider returns AUTH_REQUIRED', async () => {
      const { variantId, wsId } = await createFixture(
        PostStatus.QUEUED,
        'trigger-auth-fail',
      );

      await processor.process({
        id: 'job-auth-fail',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const variant = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
        include: { socialAccount: true },
      });
      expect(variant.status).toBe(PostStatus.FAILED);
      expect(variant.socialAccount.status).toBe(
        SocialAccountStatus.REAUTH_REQUIRED,
      );

      const attempt = await prisma.publicationAttempt.findFirstOrThrow({
        where: { variantId },
      });
      expect(attempt.failureCategory).toBe('AUTH_REQUIRED');
    });

    it('transitions socialAccount to REAUTH_REQUIRED when TokenService throws AuthRequiredError', async () => {
      const { variantId, wsId } = await createFixture(
        PostStatus.QUEUED,
        'valid content',
      );

      const tokenService = moduleRef.get(TokenService);
      jest
        .spyOn(tokenService, 'getExecutionCredentials')
        .mockRejectedValueOnce(
          new AuthRequiredError('Token expired and refresh token is invalid'),
        );

      await processor.process({
        id: 'job-token-auth-error',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const variant = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
        include: { socialAccount: true },
      });
      expect(variant.status).toBe(PostStatus.FAILED);
      expect(variant.socialAccount.status).toBe(
        SocialAccountStatus.REAUTH_REQUIRED,
      );

      const attempt = await prisma.publicationAttempt.findFirstOrThrow({
        where: { variantId },
      });
      expect(attempt.failureCategory).toBe('AUTH_REQUIRED');
      expect(attempt.failureCode).toBe('CREDENTIALS_UNAVAILABLE');
    });

    it('routes post-checkpoint failure result (phase PUBLISH_REQUESTED) with AUTH_REQUIRED to handleUnknown and preserves failureCode', async () => {
      const { variantId, wsId } = await createFixture(
        PostStatus.QUEUED,
        'trigger-post-checkpoint-auth-fail',
      );

      await processor.process({
        id: 'job-post-checkpoint-fail',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const variant = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
        include: { socialAccount: true },
      });
      expect(variant.status).toBe(PostStatus.UNKNOWN);

      const attempt = await prisma.publicationAttempt.findFirstOrThrow({
        where: { variantId },
      });
      expect(attempt.status).toBe('FAILED');
      expect(attempt.failureCategory).toBe('UNKNOWN_RESULT');
      expect(attempt.failureCode).toBe('PROVIDER_SCOPE_REQUIRED');

      const metadata = variant.executionMetadata as any;
      expect(metadata.phase).toBe('AMBIGUOUS');
    });

    it('routes pre-checkpoint failure result (phase INITIATED) to handleFailure and ends in FAILED', async () => {
      const { variantId, wsId } = await createFixture(
        PostStatus.QUEUED,
        'trigger-auth-fail',
      );

      await processor.process({
        id: 'job-pre-checkpoint-fail',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const variant = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(variant.status).toBe(PostStatus.FAILED);

      const attempt = await prisma.publicationAttempt.findFirstOrThrow({
        where: { variantId },
      });
      expect(attempt.status).toBe('FAILED');
      expect(attempt.failureCategory).toBe('AUTH_REQUIRED');
      expect(attempt.failureCode).toBe('TOKEN_EXPIRED');

      const metadata = variant.executionMetadata as any;
      expect(metadata.phase).toBe('FAILED');
    });
  });

  describe('Delete Processing', () => {
    it('should successfully delete a post and transition to DELETED', async () => {
      const workspaceId = generateId();
      const publicationId = generateId();
      const variant = await prisma.workspace.create({
        data: {
          id: workspaceId,
          name: 'w',
          organization: { create: { id: generateId(), name: 'o' } },
        },
      });
      const postId = generateId();
      const socialAccountId = generateId();
      await prisma.post.create({
        data: { id: postId, workspaceId, content: 'test', status: 'PUBLISHED' },
      });
      await prisma.socialAccount.create({
        data: {
          id: socialAccountId,
          workspaceId,
          provider: 'LINKEDIN',
          externalId: '123',
          name: 'Test',
          status: 'ACTIVE',
        },
      });
      await prisma.postPlatformVariant.create({
        data: {
          id: publicationId,
          workspaceId,
          postId,
          socialAccountId,
          status: 'DELETING',
          externalPostId: 'urn:li:ugcPost:123',
        },
      });
      const provider = providerRegistry.get(
        'LINKEDIN',
      ) as unknown as import('@agency-os/providers').IPublishingProvider;
      if (!provider) throw new Error('Provider not found');
      const deletePostSpy = jest.spyOn(provider, 'deletePost');
      deletePostSpy.mockResolvedValueOnce({
        success: true,
      } as unknown as import('@agency-os/providers').ProviderDeleteResult);
      jest
        .spyOn(tokenService, 'getExecutionCredentials')
        .mockResolvedValueOnce({ accessToken: 'test-token' });
      await processor.process({
        name: 'publishing.delete',
        data: { workspaceId, publicationId, dispatchVersion: 1 },
      } as unknown as import('bullmq').Job);
      const updated = await prisma.postPlatformVariant.findUnique({
        where: { id: publicationId },
      });
      expect(updated?.status).toBe('DELETED');
      expect(deletePostSpy).toHaveBeenCalledWith(
        { accessToken: 'test-token' },
        'urn:li:ugcPost:123',
      );
    });

    it('should handle already deleted (no external ID)', async () => {
      const provider = providerRegistry.get(
        'LINKEDIN',
      ) as unknown as import('@agency-os/providers').IPublishingProvider;
      if (!provider) throw new Error('Provider not found');
      const deletePostSpy = jest.spyOn(provider, 'deletePost');
      deletePostSpy.mockClear();
      const workspaceId = generateId();
      const publicationId = generateId();
      await prisma.workspace.create({
        data: {
          id: workspaceId,
          name: 'w',
          organization: { create: { id: generateId(), name: 'o' } },
        },
      });
      const postId = generateId();
      const socialAccountId = generateId();
      await prisma.post.create({
        data: { id: postId, workspaceId, content: 'test', status: 'PUBLISHED' },
      });
      await prisma.socialAccount.create({
        data: {
          id: socialAccountId,
          workspaceId,
          provider: 'LINKEDIN',
          externalId: '123',
          name: 'Test',
          status: 'ACTIVE',
        },
      });
      await prisma.postPlatformVariant.create({
        data: {
          id: publicationId,
          workspaceId,
          postId,
          socialAccountId,
          status: 'DELETING',
          externalPostId: null,
        },
      });
      await processor.process({
        name: 'publishing.delete',
        data: { workspaceId, publicationId, dispatchVersion: 1 },
      } as unknown as import('bullmq').Job);
      const updated = await prisma.postPlatformVariant.findUnique({
        where: { id: publicationId },
      });
      expect(updated?.status).toBe('DELETED');
      expect(deletePostSpy).not.toHaveBeenCalled();
    });

    it('should transition to UNKNOWN on permanent failure', async () => {
      const workspaceId = generateId();
      const publicationId = generateId();
      await prisma.workspace.create({
        data: {
          id: workspaceId,
          name: 'w',
          organization: { create: { id: generateId(), name: 'o' } },
        },
      });
      const postId = generateId();
      const socialAccountId = generateId();
      await prisma.post.create({
        data: { id: postId, workspaceId, content: 'test', status: 'PUBLISHED' },
      });
      await prisma.socialAccount.create({
        data: {
          id: socialAccountId,
          workspaceId,
          provider: 'LINKEDIN',
          externalId: '123',
          name: 'Test',
          status: 'ACTIVE',
        },
      });
      await prisma.postPlatformVariant.create({
        data: {
          id: publicationId,
          workspaceId,
          postId,
          socialAccountId,
          status: 'DELETING',
          externalPostId: 'urn:li:ugcPost:123',
        },
      });
      const provider = providerRegistry.get(
        'LINKEDIN',
      ) as unknown as import('@agency-os/providers').IPublishingProvider;
      if (!provider) throw new Error('Provider not found');
      const deletePostSpy = jest.spyOn(provider, 'deletePost');
      deletePostSpy.mockResolvedValueOnce({
        success: false,
        failureCategory: 'PERMANENT',
        message: 'Failed',
      } as unknown as import('@agency-os/providers').ProviderDeleteResult);
      jest
        .spyOn(tokenService, 'getExecutionCredentials')
        .mockResolvedValueOnce({ accessToken: 'test-token' });
      await processor.process({
        name: 'publishing.delete',
        data: { workspaceId, publicationId, dispatchVersion: 1 },
      } as unknown as import('bullmq').Job);
      const updated = await prisma.postPlatformVariant.findUnique({
        where: { id: publicationId },
      });
      expect(updated?.status).toBe('UNKNOWN');
    });
  });

  describe('Provider Preparation Contract', () => {
    let continueSpy: jest.Mock;
    let finalizeSpy: jest.Mock;
    let checkSpy: jest.Mock;

    beforeEach(() => {
      continueSpy = jest.fn();
      finalizeSpy = jest.fn();
      checkSpy = jest.fn();

      const adapter = moduleRef
        .get(ProviderRegistry)
        .getPublishingAdapter('LINKEDIN');
      adapter.continuePreparation = continueSpy;
      adapter.finalizePublish = finalizeSpy;
      adapter.checkStatus = checkSpy;
    });

    it('PREPARATION_READY -> continuePreparation exactly once, finalizePublish zero (PROCESSING accepted)', async () => {
      const { variantId, wsId } = await createFixture(PostStatus.QUEUED);
      const adapter = moduleRef
        .get(ProviderRegistry)
        .getPublishingAdapter('LINKEDIN');

      checkSpy.mockResolvedValue({ status: 'PREPARATION_READY' });
      continueSpy.mockResolvedValue({
        status: 'PROCESSING',
        providerState: { step: 1 },
      });
      adapter.publish = jest
        .fn()
        .mockImplementation(async (cred, input, media, ctx) => {
          if (ctx && ctx.onRemotePrepared)
            await ctx.onRemotePrepared({ containerId: '123' });
          return {
            success: true,
            processingState: 'PROCESSING',
            externalPostId: 'ext1',
          };
        });

      // Execute initial publish
      await processor.process({
        id: 'job-1',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      const v = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });

      // Execute poll (checkStatus -> PREPARATION_READY -> continuePreparation)
      await processor.process({
        id: 'job-2',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: v.dispatchVersion,
        },
      } as any);

      expect((adapter.checkStatus as jest.Mock).mock.calls.length).toBe(1);
      expect((adapter.continuePreparation as jest.Mock).mock.calls.length).toBe(
        1,
      );
      expect((adapter.finalizePublish as jest.Mock).mock.calls.length).toBe(0);

      // Verify exactly one CAS update occurred and state was merged
      const v2 = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(v2.status).toBe(PostStatus.PUBLISHING);
      const meta = v2.executionMetadata as any;
      expect(meta.preparationState).toEqual({ step: 1 });
      expect(v2.dispatchVersion).toBe(v.dispatchVersion + 1);
    });

    it('PREPARATION_READY without continuePreparation capability fails closed', async () => {
      const { variantId, wsId } = await createFixture(PostStatus.QUEUED);
      const adapter = moduleRef
        .get(ProviderRegistry)
        .getPublishingAdapter('LINKEDIN');

      delete adapter.continuePreparation;
      checkSpy.mockResolvedValue({ status: 'PREPARATION_READY' });
      adapter.publish = jest
        .fn()
        .mockImplementation(async (cred, input, media, ctx) => {
          if (ctx && ctx.onRemotePrepared)
            await ctx.onRemotePrepared({ containerId: '123' });
          return {
            success: true,
            processingState: 'PROCESSING',
            externalPostId: 'ext1',
          };
        });

      await processor.process({
        id: 'job-1',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);
      const v = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });

      await processor.process({
        id: 'job-2',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: v.dispatchVersion,
        },
      } as any);

      const v2 = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(v2.status).toBe(PostStatus.FAILED);

      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
        orderBy: { attemptNumber: 'desc' },
      });
      expect(attempt?.failureCategory).toBe('PERMANENT');
      expect(attempt?.failureCode).toBe('MISSING_CAPABILITY');
    });

    it('READY -> finalizePublish exactly once, continuePreparation zero', async () => {
      const { variantId, wsId } = await createFixture(PostStatus.QUEUED);
      const adapter = moduleRef
        .get(ProviderRegistry)
        .getPublishingAdapter('LINKEDIN');

      checkSpy.mockResolvedValue({ status: 'READY' });
      finalizeSpy.mockResolvedValue({
        success: true,
        externalPostId: 'ext-final',
      });
      adapter.publish = jest
        .fn()
        .mockImplementation(async (cred, input, media, ctx) => {
          if (ctx && ctx.onRemotePrepared)
            await ctx.onRemotePrepared({ containerId: '123' });
          return {
            success: true,
            processingState: 'PROCESSING',
            externalPostId: 'ext1',
          };
        });

      await processor.process({
        id: 'job-1',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);
      const v = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });

      await processor.process({
        id: 'job-2',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: v.dispatchVersion,
        },
      } as any);

      expect((adapter.checkStatus as jest.Mock).mock.calls.length).toBe(1);
      expect((adapter.continuePreparation as jest.Mock).mock.calls.length).toBe(
        0,
      );
      expect((adapter.finalizePublish as jest.Mock).mock.calls.length).toBe(1);

      const v2 = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(v2.status).toBe(PostStatus.PUBLISHED);
    });

    it('continuePreparation FAILED uses existing atomic failure path', async () => {
      const { variantId, wsId } = await createFixture(PostStatus.QUEUED);
      const adapter = moduleRef
        .get(ProviderRegistry)
        .getPublishingAdapter('LINKEDIN');

      checkSpy.mockResolvedValue({ status: 'PREPARATION_READY' });
      continueSpy.mockResolvedValue({
        status: 'FAILED',
        failureCategory: 'VALIDATION',
        failureCode: 'BAD_PREP',
      });
      adapter.publish = jest
        .fn()
        .mockImplementation(async (cred, input, media, ctx) => {
          if (ctx && ctx.onRemotePrepared)
            await ctx.onRemotePrepared({ containerId: '123' });
          return {
            success: true,
            processingState: 'PROCESSING',
            externalPostId: 'ext1',
          };
        });

      await processor.process({
        id: 'job-1',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);
      const v = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });

      await processor.process({
        id: 'job-2',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: v.dispatchVersion,
        },
      } as any);

      const v2 = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(v2.status).toBe(PostStatus.FAILED);

      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
        orderBy: { attemptNumber: 'desc' },
      });
      expect(attempt?.failureCategory).toBe('VALIDATION');
      expect(attempt?.failureCode).toBe('BAD_PREP');
    });

    it('transient credential error keeps account ACTIVE and rethrows error for BullMQ retry without terminal failure', async () => {
      const { variantId, wsId, accountId } = await createFixture(
        PostStatus.QUEUED,
      );

      const credSpy = jest
        .spyOn(tokenService, 'getExecutionCredentials')
        .mockRejectedValueOnce(
          new Error(
            'Token refresh lock acquisition timed out for social account',
          ),
        );

      await expect(
        processor.process({
          id: 'job-transient-cred',
          data: {
            workspaceId: wsId,
            publicationId: variantId,
            dispatchVersion: 1,
          },
        } as any),
      ).rejects.toThrow('Token refresh lock acquisition timed out');

      // Account must remain ACTIVE
      const account = await prisma.socialAccount.findUniqueOrThrow({
        where: { id: accountId },
      });
      expect(account.status).toBe(SocialAccountStatus.ACTIVE);

      // Attempt must NOT be marked FAILED with AUTH_REQUIRED
      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
        orderBy: { attemptNumber: 'desc' },
      });
      expect(attempt?.failureCategory).not.toBe('AUTH_REQUIRED');

      credSpy.mockRestore();
    });

    it('AuthRequiredError marks account REAUTH_REQUIRED and fails attempt terminally without rethrowing', async () => {
      const { variantId, wsId, accountId } = await createFixture(
        PostStatus.QUEUED,
      );

      const credSpy = jest
        .spyOn(tokenService, 'getExecutionCredentials')
        .mockRejectedValueOnce(
          new AuthRequiredError('Token expired and cannot be refreshed'),
        );

      // Must not throw (BullMQ treats as handled/terminal)
      await processor.process({
        id: 'job-auth-required',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      // Account must be marked REAUTH_REQUIRED
      const account = await prisma.socialAccount.findUniqueOrThrow({
        where: { id: accountId },
      });
      expect(account.status).toBe(SocialAccountStatus.REAUTH_REQUIRED);

      // Variant must be FAILED
      const variant = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(variant.status).toBe(PostStatus.FAILED);

      // Attempt must be marked FAILED with AUTH_REQUIRED
      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
        orderBy: { attemptNumber: 'desc' },
      });
      expect(attempt?.failureCategory).toBe('AUTH_REQUIRED');

      credSpy.mockRestore();
    });
    it('fails fast when social account is DISCONNECTED with ACCOUNT_DISCONNECTED failureCode and zero provider calls', async () => {
      const { variantId, wsId, accountId } = await createFixture(
        PostStatus.QUEUED,
      );

      // Disconnect account
      await prisma.socialAccount.update({
        where: { id: accountId },
        data: { status: SocialAccountStatus.DISCONNECTED },
      });

      const credSpy = jest.spyOn(tokenService, 'getExecutionCredentials');

      await processor.process({
        id: 'job-account-disconnected',
        data: {
          workspaceId: wsId,
          publicationId: variantId,
          dispatchVersion: 1,
        },
      } as any);

      // Provider credentials must NOT be requested
      expect(credSpy).not.toHaveBeenCalled();

      // Variant must be FAILED
      const variant = await prisma.postPlatformVariant.findUniqueOrThrow({
        where: { id: variantId },
      });
      expect(variant.status).toBe(PostStatus.FAILED);

      // Attempt must be marked FAILED with AUTH_REQUIRED and ACCOUNT_DISCONNECTED failureCode
      const attempt = await prisma.publicationAttempt.findFirst({
        where: { variantId },
        orderBy: { attemptNumber: 'desc' },
      });
      expect(attempt?.failureCategory).toBe('AUTH_REQUIRED');
      expect(attempt?.failureCode).toBe('ACCOUNT_DISCONNECTED');
      expect((attempt?.providerResponse as any)?.reason).toBe(
        'Social account is disconnected',
      );

      credSpy.mockRestore();
    });

    it('publish regression: Workspace A publishes with its original encrypted token via real TokenService + MetaProvider after a cross-workspace upsert conflict', async () => {
      const wsA = generateId();
      const wsB = generateId();
      const orgId = generateId();
      await prisma.organization.create({
        data: { id: orgId, name: 'Pub Reg Org' },
      });
      await prisma.workspace.createMany({
        data: [
          { id: wsA, organizationId: orgId, name: 'Pub Reg WS A' },
          { id: wsB, organizationId: orgId, name: 'Pub Reg WS B' },
        ],
      });

      const repo = new SocialAccountRepository(prisma);
      const tokenA = 'WORKER_ORIGINAL_TOKEN_A';
      const tokenB = 'WORKER_CONFLICTING_TOKEN_B';
      const encA = encrypt(tokenA);
      const encB = encrypt(tokenB);
      const externalPageId = `fb-worker-page-${generateId()}`;

      const { account } = await repo.upsertWithConnection(
        wsA,
        {
          id: generateId(),
          provider: SocialProvider.FACEBOOK,
          externalId: externalPageId,
          name: 'Worker Test Page',
          capabilities: ['POST_PUBLISH', 'ACCOUNT_READ'],
          status: SocialAccountStatus.ACTIVE,
        },
        {
          id: generateId(),
          encryptedAccessToken: encA.encrypted,
          accessTokenIv: encA.iv,
          accessTokenAuthTag: encA.authTag,
          keyVersion: encA.keyVersion,
        },
      );

      // Workspace B attempts to upsert the same (FACEBOOK, externalPageId) -> rejected
      await expect(
        repo.upsertWithConnection(
          wsB,
          {
            id: generateId(),
            provider: SocialProvider.FACEBOOK,
            externalId: externalPageId,
            name: 'Hijacked Page Name',
            capabilities: ['POST_PUBLISH', 'ACCOUNT_READ'],
            status: SocialAccountStatus.ACTIVE,
          },
          {
            id: generateId(),
            encryptedAccessToken: encB.encrypted,
            accessTokenIv: encB.iv,
            accessTokenAuthTag: encB.authTag,
            keyVersion: encB.keyVersion,
          },
        ),
      ).rejects.toThrow(SocialAccountWorkspaceConflictError);

      const user = await prisma.user.create({
        data: {
          id: generateId(),
          email: `worker-test-${generateId()}@test.com`,
          hashedPassword: 'hash',
        },
      });
      const postId = generateId();
      await prisma.post.create({
        data: {
          id: postId,
          workspaceId: wsA,
          authorId: user.id,
          content: 'Worker regression publish after collision',
          status: PostStatus.QUEUED,
        },
      });
      const variantId = generateId();
      await prisma.postPlatformVariant.create({
        data: {
          id: variantId,
          postId,
          workspaceId: wsA,
          socialAccountId: account.id,
          status: PostStatus.QUEUED,
          dispatchVersion: 1,
          queuedAt: new Date(),
        },
      });

      // Use real TokenService decryption instead of any suite-level mock
      const realTokenService = new TokenService(prisma, {
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
        setContext: jest.fn(),
      } as any);
      const getCredSpy = jest
        .spyOn(tokenService, 'getExecutionCredentials')
        .mockImplementationOnce(
          (...args: Parameters<TokenService['getExecutionCredentials']>) =>
            realTokenService.getExecutionCredentials(...args),
        );

      const publishedBodies: string[] = [];
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockImplementation((input: any, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input.toString();
          if (url.includes(`/${externalPageId}/feed`)) {
            publishedBodies.push(
              typeof init?.body === 'string' ? init.body : '',
            );
            return Promise.resolve(
              new Response(JSON.stringify({ id: 'fb_worker_pub_1' }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
            );
          }
          return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
        });

      try {
        await processor.process({
          id: 'job-collision-regression',
          data: {
            workspaceId: wsA,
            publicationId: variantId,
            dispatchVersion: 1,
          },
        } as any);

        const variant = await prisma.postPlatformVariant.findUniqueOrThrow({
          where: { id: variantId },
        });
        expect(variant.status).toBe(PostStatus.PUBLISHED);
        expect(variant.externalPostId).toBe('fb_worker_pub_1');
        expect(publishedBodies).toHaveLength(1);
        expect(publishedBodies[0]).toContain(
          `access_token=${encodeURIComponent(tokenA)}`,
        );
        expect(publishedBodies[0]).not.toContain(encodeURIComponent(tokenB));
      } finally {
        fetchSpy.mockRestore();
        getCredSpy.mockRestore();
      }
    });

    it('retries TRANSIENT failures with 30s then 2m backoff up to 3 total attempts and stops without duplicate publish', async () => {
      const { variantId, wsId } = await createFixture(
        PostStatus.QUEUED,
        'transient retry test',
      );
      const adapter = moduleRef
        .get(ProviderRegistry)
        .getPublishingAdapter('LINKEDIN');
      const credSpy = jest
        .spyOn(tokenService, 'getExecutionCredentials')
        .mockResolvedValue({ accessToken: 'test-token' });
      const publishSpy = jest.spyOn(adapter, 'publish').mockResolvedValue({
        success: false,
        failureCategory: 'TRANSIENT',
        failureCode: 'NETWORK_ERROR',
        message: 'Connection dropped',
      });

      try {
        // Attempt 1 -> schedules attempt 2 after 30s
        await processor.process({
          id: 'job-tr-1',
          data: {
            workspaceId: wsId,
            publicationId: variantId,
            dispatchVersion: 1,
          },
        } as any);

        const after1 = await prisma.postPlatformVariant.findUniqueOrThrow({
          where: { id: variantId },
        });
        expect(after1.status).toBe(PostStatus.PUBLISHING);
        expect(after1.dispatchVersion).toBe(3);
        expect(mockQueue.add).toHaveBeenCalledTimes(1);
        expect(mockQueue.add.mock.calls[0][1]).toMatchObject({
          publicationId: variantId,
          dispatchVersion: 3,
          transientRetryCount: 1,
        });
        expect(mockQueue.add.mock.calls[0][2]).toMatchObject({
          delay: 30_000,
          attempts: 1,
        });

        // Stale dispatchVersion job must NO-OP without invoking provider
        const prevPublishCalls = publishSpy.mock.calls.length;
        await processor.process({
          id: 'job-tr-stale',
          data: {
            workspaceId: wsId,
            publicationId: variantId,
            dispatchVersion: 1,
          },
        } as any);
        expect(publishSpy).toHaveBeenCalledTimes(prevPublishCalls);

        // Attempt 2 -> schedules attempt 3 after 2m (120_000ms)
        await processor.process({
          id: 'job-tr-2',
          data: mockQueue.add.mock.calls[0][1],
        } as any);

        const after2 = await prisma.postPlatformVariant.findUniqueOrThrow({
          where: { id: variantId },
        });
        expect(after2.status).toBe(PostStatus.PUBLISHING);
        expect(after2.dispatchVersion).toBe(4);
        expect(mockQueue.add).toHaveBeenCalledTimes(2);
        expect(mockQueue.add.mock.calls[1][1]).toMatchObject({
          dispatchVersion: 4,
          transientRetryCount: 2,
        });
        expect(mockQueue.add.mock.calls[1][2]).toMatchObject({
          delay: 120_000,
          attempts: 1,
        });

        // Attempt 3 -> bounded limit reached -> fails terminally without enqueueing attempt 4
        await processor.process({
          id: 'job-tr-3',
          data: mockQueue.add.mock.calls[1][1],
        } as any);

        const after3 = await prisma.postPlatformVariant.findUniqueOrThrow({
          where: { id: variantId },
        });
        expect(after3.status).toBe(PostStatus.FAILED);
        expect(mockQueue.add).toHaveBeenCalledTimes(2);
        const attempts = await prisma.publicationAttempt.findMany({
          where: { variantId },
          orderBy: { attemptNumber: 'asc' },
        });
        expect(attempts).toHaveLength(3);
        expect(attempts.every((a) => a.failureCategory === 'TRANSIENT')).toBe(
          true,
        );
      } finally {
        publishSpy.mockRestore();
        credSpy.mockRestore();
      }
    });

    it('does not retry VALIDATION, PERMANENT, AUTH_REQUIRED, or post-checkpoint TRANSIENT failures', async () => {
      const adapter = moduleRef
        .get(ProviderRegistry)
        .getPublishingAdapter('LINKEDIN');
      const credSpy = jest
        .spyOn(tokenService, 'getExecutionCredentials')
        .mockResolvedValue({ accessToken: 'test-token' });

      try {
        for (const failureCategory of [
          'VALIDATION',
          'PERMANENT',
          'AUTH_REQUIRED',
        ] as const) {
          mockQueue.add.mockClear();
          const { variantId, wsId } = await createFixture(
            PostStatus.QUEUED,
            `non-retry-${failureCategory}`,
          );
          const spy = jest.spyOn(adapter, 'publish').mockResolvedValueOnce({
            success: false,
            failureCategory,
            failureCode: `CODE_${failureCategory}`,
            message: 'Non-retryable',
          });

          await processor.process({
            id: `job-${failureCategory}`,
            data: {
              workspaceId: wsId,
              publicationId: variantId,
              dispatchVersion: 1,
            },
          } as any);
          spy.mockRestore();

          const updated = await prisma.postPlatformVariant.findUniqueOrThrow({
            where: { id: variantId },
          });
          expect(updated.status).toBe(PostStatus.FAILED);
          expect(mockQueue.add).not.toHaveBeenCalled();
        }

        // Post-checkpoint TRANSIENT -> AMBIGUOUS (UNKNOWN) with zero retries
        mockQueue.add.mockClear();
        const { variantId, wsId } = await createFixture(
          PostStatus.QUEUED,
          'post-checkpoint-transient',
        );
        const checkpointSpy = jest
          .spyOn(adapter, 'publish')
          .mockImplementationOnce(async (_c, _i, _s, ctx: any) => {
            await ctx.beforeFinalMutation();
            return {
              success: false,
              failureCategory: 'TRANSIENT',
              failureCode: 'NETWORK_ERROR',
              message: 'Dropped after PUBLISH_REQUESTED',
            };
          });

        await processor.process({
          id: 'job-post-checkpoint-transient',
          data: {
            workspaceId: wsId,
            publicationId: variantId,
            dispatchVersion: 1,
          },
        } as any);
        checkpointSpy.mockRestore();

        const afterPostCheckpoint =
          await prisma.postPlatformVariant.findUniqueOrThrow({
            where: { id: variantId },
          });
        expect(afterPostCheckpoint.status).toBe(PostStatus.UNKNOWN);
        expect(mockQueue.add).not.toHaveBeenCalled();
      } finally {
        credSpy.mockRestore();
      }
    });
  });
});
