import { Test, TestingModule } from '@nestjs/testing';
import {
  PrismaClient,
  PostStatus,
  SocialAccountStatus,
} from '@agency-os/database';
import { ProviderRegistry } from '@agency-os/providers';
import { getLoggerToken } from 'nestjs-pino';
import { PublishingProcessor } from './publishing.processor';
import { ExecutionValidator } from './execution.validator';
import { TokenService } from './token.service';

describe('PublishingProcessor TRANSIENT retry policy (unit)', () => {
  let processor: PublishingProcessor;
  let mockQueue: { add: jest.Mock };
  let mockAdapter: { publish: jest.Mock };
  let variantState: any;
  let attemptsState: any[];

  const createPrismaMock = () => {
    const prisma: any = {
      postPlatformVariant: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(
            variantState.id === where.id &&
              variantState.workspaceId === where.workspaceId
              ? { ...variantState }
              : null,
          ),
        ),
        findUnique: jest.fn(() => Promise.resolve({ ...variantState })),
        findUniqueOrThrow: jest.fn(() => Promise.resolve({ ...variantState })),
        updateMany: jest.fn(({ where, data }: any) => {
          if (variantState.id !== where.id) {
            return Promise.resolve({ count: 0 });
          }
          if (where.status && variantState.status !== where.status) {
            return Promise.resolve({ count: 0 });
          }
          if (
            where.dispatchVersion !== undefined &&
            variantState.dispatchVersion !== where.dispatchVersion
          ) {
            return Promise.resolve({ count: 0 });
          }
          if (data.status !== undefined) variantState.status = data.status;
          if (data.executionMetadata !== undefined) {
            variantState.executionMetadata = data.executionMetadata;
          }
          if (data.dispatchVersion?.increment) {
            variantState.dispatchVersion += data.dispatchVersion.increment;
          }
          return Promise.resolve({ count: 1 });
        }),
        update: jest.fn(({ data }: any) => {
          Object.assign(variantState, data);
          return Promise.resolve({ ...variantState });
        }),
      },
      publicationAttempt: {
        findFirst: jest.fn(({ where }: any) => {
          const filtered = attemptsState
            .filter((a) => (!where.status ? true : a.status === where.status))
            .sort((a, b) => b.attemptNumber - a.attemptNumber);
          return Promise.resolve(filtered[0] ? { ...filtered[0] } : null);
        }),
        create: jest.fn(({ data }: any) => {
          const rec = { ...data };
          attemptsState.push(rec);
          return Promise.resolve({ ...rec });
        }),
        update: jest.fn(({ where, data }: any) => {
          const target = attemptsState.find((a) => a.id === where.id);
          if (target) Object.assign(target, data);
          return Promise.resolve({ ...target });
        }),
        updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
      },
      socialAccount: { update: jest.fn(() => Promise.resolve({})) },
      workspace: { findUnique: jest.fn(() => Promise.resolve(null)) },
      auditLog: { create: jest.fn(() => Promise.resolve({})) },
      $transaction: jest.fn((cb: (tx: any) => Promise<unknown>) => cb(prisma)),
    };
    return prisma;
  };

  beforeEach(async () => {
    variantState = {
      id: 'var-1',
      workspaceId: 'ws-1',
      socialAccountId: 'acc-1',
      status: PostStatus.QUEUED,
      dispatchVersion: 1,
      executionMetadata: null,
      content: 'Hello IG',
      providerOptions: {},
      post: {
        content: 'Hello IG',
        media: [
          {
            media: {
              storageKey: 'k1',
              mimeType: 'image/jpeg',
              byteSize: 1000,
            },
          },
        ],
      },
      socialAccount: {
        id: 'acc-1',
        provider: 'INSTAGRAM',
        externalId: 'ig-1',
        status: SocialAccountStatus.ACTIVE,
      },
    };
    attemptsState = [];
    mockQueue = { add: jest.fn().mockResolvedValue({}) };
    mockAdapter = { publish: jest.fn() };

    const moduleRef: TestingModule = await Test.createTestingModule({
      providers: [
        PublishingProcessor,
        { provide: PrismaClient, useValue: createPrismaMock() },
        {
          provide: ProviderRegistry,
          useValue: { getPublishingAdapter: jest.fn(() => mockAdapter) },
        },
        {
          provide: ExecutionValidator,
          useValue: { validate: jest.fn(() => ({ valid: true })) },
        },
        {
          provide: TokenService,
          useValue: {
            getExecutionCredentials: jest
              .fn()
              .mockResolvedValue({ accessToken: 'tok' }),
          },
        },
        { provide: 'IObjectStorage', useValue: { getStream: jest.fn() } },
        { provide: 'BullQueue_publish', useValue: mockQueue },
        {
          provide: getLoggerToken(PublishingProcessor.name),
          useValue: {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn(),
          },
        },
      ],
    }).compile();

    processor = moduleRef.get(PublishingProcessor);
  });

  it('retries TRANSIENT errors with 30s then 2m backoff up to 3 attempts total', async () => {
    mockAdapter.publish.mockResolvedValue({
      success: false,
      failureCategory: 'TRANSIENT',
      failureCode: 'NETWORK_ERROR',
      message: 'Socket dropped',
    });

    // Attempt 1
    await processor.process({
      id: 'job-1',
      data: { workspaceId: 'ws-1', publicationId: 'var-1', dispatchVersion: 1 },
    } as any);

    expect(variantState.status).toBe(PostStatus.PUBLISHING);
    expect(variantState.dispatchVersion).toBe(3);
    expect(mockQueue.add).toHaveBeenCalledTimes(1);
    expect(mockQueue.add.mock.calls[0][1]).toMatchObject({
      dispatchVersion: 3,
      transientRetryCount: 1,
    });
    expect(mockQueue.add.mock.calls[0][2]).toMatchObject({
      delay: 30_000,
      attempts: 1,
    });

    // Stale job rejected cleanly without calling provider again
    await processor.process({
      id: 'job-stale',
      data: { workspaceId: 'ws-1', publicationId: 'var-1', dispatchVersion: 1 },
    } as any);
    expect(mockAdapter.publish).toHaveBeenCalledTimes(1);

    // Attempt 2
    await processor.process({
      id: 'job-2',
      data: mockQueue.add.mock.calls[0][1],
    } as any);

    expect(variantState.status).toBe(PostStatus.PUBLISHING);
    expect(variantState.dispatchVersion).toBe(4);
    expect(mockQueue.add).toHaveBeenCalledTimes(2);
    expect(mockQueue.add.mock.calls[1][1]).toMatchObject({
      dispatchVersion: 4,
      transientRetryCount: 2,
    });
    expect(mockQueue.add.mock.calls[1][2]).toMatchObject({
      delay: 120_000,
      attempts: 1,
    });

    // Attempt 3 -> fails terminally without enqueueing a 4th job
    await processor.process({
      id: 'job-3',
      data: mockQueue.add.mock.calls[1][1],
    } as any);

    expect(variantState.status).toBe(PostStatus.FAILED);
    expect(mockQueue.add).toHaveBeenCalledTimes(2);
    expect(attemptsState).toHaveLength(3);
    expect(attemptsState.every((a) => a.failureCategory === 'TRANSIENT')).toBe(
      true,
    );
  });

  it('succeeds on retry attempt 2 when transient blip clears', async () => {
    mockAdapter.publish
      .mockResolvedValueOnce({
        success: false,
        failureCategory: 'TRANSIENT',
        failureCode: 'NETWORK_ERROR',
        message: 'Socket dropped',
      })
      .mockResolvedValueOnce({
        success: true,
        externalPostId: 'ig-live-999',
        processingState: 'PUBLISHED',
      });

    await processor.process({
      id: 'job-1',
      data: { workspaceId: 'ws-1', publicationId: 'var-1', dispatchVersion: 1 },
    } as any);
    await processor.process({
      id: 'job-2',
      data: mockQueue.add.mock.calls[0][1],
    } as any);

    expect(variantState.status).toBe(PostStatus.PUBLISHED);
    expect(variantState.externalPostId).toBe('ig-live-999');
    expect(attemptsState).toHaveLength(2);
    expect(attemptsState[0].status).toBe('FAILED');
    expect(attemptsState[1].status).toBe('SUCCESS');
  });

  it('does not retry VALIDATION, PERMANENT, or AUTH_REQUIRED failures', async () => {
    for (const failureCategory of [
      'VALIDATION',
      'PERMANENT',
      'AUTH_REQUIRED',
    ] as const) {
      variantState.status = PostStatus.QUEUED;
      variantState.dispatchVersion = 1;
      variantState.executionMetadata = null;
      attemptsState = [];
      mockQueue.add.mockClear();

      mockAdapter.publish.mockResolvedValueOnce({
        success: false,
        failureCategory,
        failureCode: 'TEST_CODE',
        message: 'Failed',
      });

      await processor.process({
        id: `job-${failureCategory}`,
        data: {
          workspaceId: 'ws-1',
          publicationId: 'var-1',
          dispatchVersion: 1,
        },
      } as any);

      expect(variantState.status).toBe(PostStatus.FAILED);
      expect(mockQueue.add).not.toHaveBeenCalled();
    }
  });

  it('never retries post-checkpoint TRANSIENT failure (transitions to AMBIGUOUS/UNKNOWN)', async () => {
    mockAdapter.publish.mockImplementationOnce(
      async (
        _c: unknown,
        _i: unknown,
        _s: unknown,
        ctx: { beforeFinalMutation: () => Promise<void> },
      ) => {
        await ctx.beforeFinalMutation();
        return {
          success: false,
          failureCategory: 'TRANSIENT',
          failureCode: 'NETWORK_ERROR',
          message: 'Dropped during media_publish',
        };
      },
    );

    await processor.process({
      id: 'job-post-checkpoint',
      data: { workspaceId: 'ws-1', publicationId: 'var-1', dispatchVersion: 1 },
    } as any);

    expect(variantState.status).toBe(PostStatus.UNKNOWN);
    expect(mockQueue.add).not.toHaveBeenCalled();
  });
});
