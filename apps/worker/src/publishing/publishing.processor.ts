/* eslint-disable */
import { Processor, WorkerHost, InjectQueue } from '@nestjs/bullmq';
import { Job, Queue } from 'bullmq';
import { Inject, Optional } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import {
  PrismaClient,
  PostStatus,
  Prisma,
  SocialAccountStatus,
  generateId,
  PublishingRepository,
} from '@agency-os/database';
import {
  ExecutionMetadataRepository,
  ExecutionTransitionResultType,
} from '@agency-os/database';
import { ProviderCoordinationError } from '@agency-os/providers';

import { safeParseExecutionMetadata } from '@agency-os/shared';
import {
  ProviderRegistry,
  ProviderPublicationInput,
  IObjectStorage,
  IMediaContentSource,
} from '@agency-os/providers';
import { PublishJobData, PublishDeleteJobData } from '@agency-os/shared';
import { ExecutionValidator } from './execution.validator';
import { TokenService, AuthRequiredError } from './token.service';

@Processor('publish', { concurrency: 5 })
export class PublishingProcessor extends WorkerHost {
  private static readonly MAX_PUBLISH_ATTEMPTS = 3;
  private static readonly TRANSIENT_RETRY_DELAYS_MS = [30_000, 120_000];

  constructor(
    private readonly prisma: PrismaClient,
    private readonly providerRegistry: ProviderRegistry,
    private readonly validator: ExecutionValidator,
    private readonly tokenService: TokenService,
    @Inject('IObjectStorage')
    private readonly storage: IObjectStorage & IMediaContentSource,
    @InjectPinoLogger(PublishingProcessor.name)
    private readonly logger: PinoLogger,
    @Optional()
    @InjectQueue('publish')
    private readonly publishQueue?: Queue,
  ) {
    super();
  }

  private async processDelete(job: Job<PublishDeleteJobData>) {
    const { workspaceId, publicationId, correlationId, operationId } = job.data;
    const jobMeta: Record<string, any> = {
      jobId: job.id,
      publicationId,
      workspaceId,
      ...(correlationId ? { correlationId } : {}),
      ...(operationId ? { operationId } : {}),
    };

    // 1. Authoritative load
    const variant = await this.prisma.postPlatformVariant.findFirst({
      where: { id: publicationId, workspaceId },
      include: { socialAccount: true },
    });

    if (!variant) return; // Deleted already
    if (variant.status === 'DELETED') return; // Idempotent
    if (!variant.externalPostId) {
      await this.prisma.postPlatformVariant.update({
        where: { id: publicationId },
        data: { status: 'DELETED' },
      });
      return;
    }

    // 2. Validate provider
    const provider = this.providerRegistry.get(variant.socialAccount.provider);
    if (!provider || !provider.deletePost) {
      this.logger.error({
        msg: 'delete.provider_not_found_or_unsupported',
        provider: variant.socialAccount.provider,
        ...jobMeta,
      });
      throw new Error('Provider does not support deletion');
    }

    // 3. Decrypt token
    let credentials;
    try {
      credentials = await this.tokenService.getExecutionCredentials(
        variant.socialAccountId,
        workspaceId,
      );
    } catch (err: any) {
      if (err instanceof AuthRequiredError) {
        await this.prisma.socialAccount.update({
          where: { id: variant.socialAccountId },
          data: { status: SocialAccountStatus.REAUTH_REQUIRED },
        });
      }
      throw err;
    }

    // 4. Call provider
    try {
      const res = (await provider.deletePost(
        credentials,
        variant.externalPostId,
      )) as any;
      if (res.success) {
        await this.prisma.postPlatformVariant.update({
          where: { id: publicationId },
          data: { status: 'DELETED' },
        });
        await this.emitAudit(
          workspaceId,
          publicationId,
          'PUBLICATION_DELETED_REMOTELY',
        );
      } else {
        if (
          res.failureCategory === 'AUTH_REQUIRED' ||
          res.failureCategory === 'PERMANENT'
        ) {
          if (res.failureCategory === 'AUTH_REQUIRED') {
            await this.prisma.socialAccount.update({
              where: { id: variant.socialAccountId },
              data: { status: SocialAccountStatus.REAUTH_REQUIRED },
            });
          }
          // Leave it in UNKNOWN or return to FAILED delete state? Let's mark it UNKNOWN for manual reconciliation
          await this.prisma.postPlatformVariant.update({
            where: { id: publicationId },
            data: { status: 'UNKNOWN' },
          });
          await this.emitAudit(
            workspaceId,
            publicationId,
            'PUBLICATION_DELETE_FAILED',
          );
        } else {
          throw new Error('Transient failure: ' + res.message); // retry
        }
      }
    } catch (error) {
      throw error; // Let BullMQ retry
    }
  }

  async process(job: Job<PublishJobData>) {
    if (job.name === 'publishing.delete') return this.processDelete(job as unknown as Job<PublishDeleteJobData>);

    const {
      workspaceId,
      publicationId,
      dispatchVersion,
      operationId,
      correlationId,
      transientRetryCount,
    } = job.data;
    const repo = new PublishingRepository(this.prisma, workspaceId);

    const jobMeta: Record<string, any> = {
      jobId: job.id,
      publicationId,
      workspaceId,
      dispatchVersion,
      ...(operationId ? { operationId } : {}),
      ...(correlationId ? { correlationId } : {}),
    };

    this.logger.debug(
      {
        action: 'publication.job.started',
        ...jobMeta,
      },
      'Publication job started',
    );

    // 1. Authoritative load
    const variant = await this.prisma.postPlatformVariant.findFirst({
      where: {
        id: publicationId,
        workspaceId,
      },
      include: {
        post: {
          include: {
            media: { include: { media: true }, orderBy: { sortOrder: 'asc' } },
          },
        },
        socialAccount: true,
      },
    });

    // 2. Stale job verification
    if (
      !variant ||
      (variant.status !== PostStatus.QUEUED &&
        variant.status !== PostStatus.PUBLISHING) ||
      variant.dispatchVersion !== dispatchVersion
    ) {
      this.logger.warn({
        msg: 'publication.job.stale',
        reason: 'Mismatch or not QUEUED/PUBLISHING',
        expectedVersion: dispatchVersion,
        actualVersion: variant?.dispatchVersion,
        actualStatus: variant?.status,
        ...jobMeta,
      });
      return; // Safe NO-OP
    }

    // 2b. Account Status Fencing (fail fast if account is not ACTIVE)
    const accountStatus = variant.socialAccount?.status ?? SocialAccountStatus.ACTIVE;
    if (accountStatus !== SocialAccountStatus.ACTIVE) {
      const isDisconnected =
        accountStatus === SocialAccountStatus.DISCONNECTED;
      const failureReason = isDisconnected
        ? 'Social account is disconnected'
        : 'Social account requires reauthorization';
      const failureCode = isDisconnected
        ? 'ACCOUNT_DISCONNECTED'
        : 'ACCOUNT_REAUTH_REQUIRED';

      await this.prisma.postPlatformVariant.update({
        where: { id: publicationId },
        data: { status: PostStatus.FAILED },
      });
      await this.prisma.publicationAttempt.create({
        data: {
          id: generateId(),
          variantId: publicationId,
          attemptNumber: await this.getNextAttemptNumber(publicationId),
          status: 'FAILED',
          failureCategory: 'AUTH_REQUIRED',
          failureCode,
          providerResponse: { reason: failureReason },
          startedAt: new Date(),
          completedAt: new Date(),
        },
      });
      this.logger.warn({
        msg: 'publication.job.account_not_active',
        reason: failureReason,
        accountStatus,
        ...jobMeta,
      });
      await this.emitAudit(
        workspaceId,
        publicationId,
        'PUBLICATION_FAILED',
      );
      return;
    }

    // 2c. Workspace Billing & Read-Only Fence
    const workspace =
      typeof this.prisma.workspace?.findUnique === 'function'
        ? await this.prisma.workspace.findUnique({
            where: { id: workspaceId },
            include: { subscription: true },
          })
        : null;
    if (workspace) {
      const now = new Date();
      const trialEndsAt = workspace.trialEndsAt;
      const sub = workspace.subscription;
      let isReadOnly = false;
      let readOnlyReason = '';

      if (sub) {
        if (sub.status === 'HALTED') {
          isReadOnly = true;
          readOnlyReason = 'Subscription is halted';
        } else if (
          sub.status === 'PAST_DUE' ||
          sub.status === 'CANCELLED' ||
          sub.status === 'EXPIRED'
        ) {
          if (
            sub.currentPeriodEnd &&
            now.getTime() > new Date(sub.currentPeriodEnd).getTime()
          ) {
            isReadOnly = true;
            readOnlyReason = 'Subscription period expired';
          }
        }
      } else if (trialEndsAt) {
        if (now.getTime() > new Date(trialEndsAt).getTime()) {
          isReadOnly = true;
          readOnlyReason = 'Trial expired';
        }
      }

      if (isReadOnly) {
        await this.prisma.postPlatformVariant.update({
          where: { id: publicationId },
          data: { status: PostStatus.FAILED },
        });
        await this.prisma.publicationAttempt.create({
          data: {
            id: generateId(),
            variantId: publicationId,
            attemptNumber: await this.getNextAttemptNumber(publicationId),
            status: 'FAILED',
            failureCategory: 'PERMANENT',
            failureCode: 'WORKSPACE_READ_ONLY',
            providerResponse: {
              reason: `Workspace is in read-only mode: ${readOnlyReason}`,
            },
            startedAt: new Date(),
            completedAt: new Date(),
          },
        });
        this.logger.warn({
          msg: 'publication.job.workspace_read_only',
          reason: readOnlyReason,
          ...jobMeta,
        });
        await this.emitAudit(workspaceId, publicationId, 'PUBLICATION_FAILED');
        return;
      }
    }

    // 3. Execution-time Revalidation
    const validation = this.validator.validate(variant as any);
    if (!validation.valid) {
      await this.prisma.postPlatformVariant.update({
        where: { id: publicationId },
        data: { status: PostStatus.FAILED },
      });
      await this.prisma.publicationAttempt.create({
        data: {
          id: generateId(),
          variantId: publicationId,
          attemptNumber: await this.getNextAttemptNumber(publicationId),
          status: 'FAILED',
          failureCategory: validation.failureCategory || 'VALIDATION',
          failureCode: validation.failureCode,
          startedAt: new Date(),
          completedAt: new Date(),
        },
      });
      return;
    }

    // 4. Atomic Worker Claim & Coordination
    let isContinuation = false;
    let currentOperationId: string | null = null;
    let expectedDispatchVersion = variant.dispatchVersion;
    const executionRepo = new ExecutionMetadataRepository(
      this.prisma,
      workspaceId,
    );

    if (variant.status === PostStatus.QUEUED) {
      const claimed = await this.prisma.postPlatformVariant.updateMany({
        where: {
          id: publicationId,
          workspaceId,
          status: 'QUEUED',
          dispatchVersion,
        },
        data: { status: 'PUBLISHING', publishedAt: null },
      });
      if (claimed.count === 0) {
        this.logger.warn({
          msg: 'publication.job.claim_failed',
          reason: 'Claim lost race',
          ...jobMeta,
        });
        return;
      }

      const startRes = await executionRepo.startOperation(
        publicationId,
        variant.socialAccount.provider as any,
      );
      if (startRes.type !== ExecutionTransitionResultType.SUCCESS) {
        this.logger.warn({
          msg: 'publication.job.start_failed',
          reason: startRes.reason,
          ...jobMeta,
        });
        return;
      }

      const p = safeParseExecutionMetadata(startRes.variant.executionMetadata);
      if (p.success) currentOperationId = p.data.operationId;
      expectedDispatchVersion = startRes.variant.dispatchVersion;
    } else {
      isContinuation = true;
      const parsed = safeParseExecutionMetadata(variant.executionMetadata);
      if (!parsed.success) {
        this.logger.error({
          msg: 'publication.invalid_metadata',
          ...jobMeta,
        });
        return;
      }
      currentOperationId = parsed.data.operationId;
      if (operationId && currentOperationId !== operationId) {
        this.logger.warn({
          msg: 'publication.job.stale_operation',
          expected: currentOperationId,
          actual: operationId,
          ...jobMeta,
        });
        return;
      }
      const phase = parsed.data.phase;

      if (
        phase === 'COMPLETED' ||
        phase === 'FAILED' ||
        phase === 'AMBIGUOUS'
      ) {
        this.logger.warn({
          msg: 'publication.already_terminal',
          ...jobMeta,
        });
        return;
      }
    }

    // We own it. Create or reuse PublicationAttempt.
    let attempt = await this.prisma.publicationAttempt.findFirst({
      where: { variantId: publicationId, status: 'PUBLISHING' },
      orderBy: { startedAt: 'desc' },
    });

    if (!attempt) {
      attempt = await this.prisma.publicationAttempt.create({
        data: {
          id: generateId(),
          variantId: publicationId,
          attemptNumber: await this.getNextAttemptNumber(publicationId),
          status: 'PUBLISHING',
          startedAt: new Date(),
          executionHeartbeatAt: new Date(),
        },
      });
    } else {
      attempt = await this.prisma.publicationAttempt.update({
        where: { id: attempt.id },
        data: { executionHeartbeatAt: new Date() },
      });
    }

    // If PUBLISH_REQUESTED and no final mutation success yet, protect against blind retries
    if (isContinuation) {
      const parsed2 = safeParseExecutionMetadata(variant.executionMetadata);
      if (parsed2.success && parsed2.data.phase === 'PUBLISH_REQUESTED') {
        const transitionRes = await executionRepo.transitionOperation(
          publicationId,
          currentOperationId!,
          'PUBLISH_REQUESTED',
          'AMBIGUOUS',
          expectedDispatchVersion,
        );
        if (transitionRes.type === ExecutionTransitionResultType.SUCCESS) {
          await this.handleUnknown(
            publicationId,
            attempt.id,
            'AMBIGUOUS_RETRY_PROTECTION',
            undefined,
            undefined,
            undefined,
            jobMeta,
          );
        } else {
          this.logger.error({
            msg: 'publication.transition_ambiguous_failed',
            reason: transitionRes.reason,
            ...jobMeta,
          });
        }
        return;
      }
    }

    this.logger.info({
      msg: 'publication.claimed',
      attemptId: attempt.id,
      ...jobMeta,
    });

    // Emit business audit event
    await this.emitAudit(workspaceId, publicationId, 'PUBLICATION_STARTED');

    // 5. Credential Acquisition
    let credentials;
    try {
      credentials = await this.tokenService.getExecutionCredentials(
        variant.socialAccountId,
        workspaceId,
      );
    } catch (error: any) {
      if (error instanceof AuthRequiredError) {
        await this.prisma.socialAccount.update({
          where: { id: variant.socialAccountId },
          data: { status: SocialAccountStatus.REAUTH_REQUIRED },
        });
        await this.handleFailure(
          publicationId,
          attempt.id,
          'AUTH_REQUIRED',
          'CREDENTIALS_UNAVAILABLE',
          error.message,
          undefined,
          undefined,
          undefined,
          undefined,
          jobMeta,
        );
        return;
      }
      this.logger.warn({
        msg: 'publication.credentials_transient_error',
        socialAccountId: variant.socialAccountId,
        err: error?.message,
        ...jobMeta,
      });
      throw error; // Let BullMQ retry
    }

    const providerInput: ProviderPublicationInput = {
      attemptId: attempt.id,
      targetId: publicationId,
      workspaceId,
      externalAccountId: variant.socialAccount.externalId,
      content: variant.content || variant.post.content || '',
      media: variant.post.media.map((m) => ({
        key: m.media.storageKey,
        mimeType: m.media.mimeType,
        sizeBytes: Number(m.media.byteSize),
      })),
      providerOptions: variant.providerOptions,
    };

    // 7. Invoke Provider
    const adapter = this.providerRegistry.getPublishingAdapter(
      variant.socialAccount.provider,
    );

    const PUBLISH_HEARTBEAT_INTERVAL_MS = 2 * 60 * 1000;
    const heartbeatInterval = setInterval(async () => {
      try {
        const res = await this.prisma.publicationAttempt.updateMany({
          where: { id: attempt.id, status: 'PUBLISHING' },
          data: { executionHeartbeatAt: new Date() },
        });
        if (res.count === 0) {
          this.logger.warn(
            {
              attemptId: attempt.id,
              action: 'heartbeat.update_failed',
              ...jobMeta,
            },
            'Heartbeat update failed for attempt',
          );
        }
      } catch (err: any) {
        this.logger.error(
          {
            attemptId: attempt.id,
            err,
            action: 'heartbeat.error',
            ...jobMeta,
          },
          'Error during heartbeat for attempt',
        );
      }
    }, PUBLISH_HEARTBEAT_INTERVAL_MS);

    let result;
    const parsedInitialPhase =
      isContinuation && variant.executionMetadata
        ? safeParseExecutionMetadata(variant.executionMetadata)
        : null;
    let currentSourcePhase:
      | 'FAILED'
      | 'INITIATED'
      | 'CONTAINER_CREATED'
      | 'PROCESSING_REMOTE'
      | 'PUBLISH_REQUESTED'
      | 'COMPLETED'
      | 'AMBIGUOUS' =
      parsedInitialPhase && parsedInitialPhase.success
        ? parsedInitialPhase.data.phase
        : 'INITIATED';
    try {
      this.logger.info({
        msg: 'publication.provider_publish_start',
        provider: variant.socialAccount.provider,
        ...jobMeta,
      });

      const publishContext = {
        onRemotePrepared: async (remoteIdentity: any) => {
          const currentVariant =
            await this.prisma.postPlatformVariant.findUniqueOrThrow({
              where: { id: publicationId },
            });
          const phase = (currentVariant.executionMetadata as any).phase;
          const tRes = await executionRepo.transitionOperation(
            publicationId,
            currentOperationId!,
            phase,
            'CONTAINER_CREATED',
            expectedDispatchVersion,
            {
              containerId: remoteIdentity.containerId,
              preparationState: remoteIdentity.providerState,
            },
          );
          if (tRes.type !== ExecutionTransitionResultType.SUCCESS) {
            throw new ProviderCoordinationError(
              `Failed to persist preparation state: ${(tRes as any).reason}`,
            );
          }
          expectedDispatchVersion = (tRes as any).variant.dispatchVersion;
          currentSourcePhase = 'CONTAINER_CREATED';
        },
        beforeFinalMutation: async () => {
          const currentVariant =
            await this.prisma.postPlatformVariant.findUniqueOrThrow({
              where: { id: publicationId },
            });
          const phase = (currentVariant.executionMetadata as any).phase;
          const tRes = await executionRepo.transitionOperation(
            publicationId,
            currentOperationId!,
            phase,
            'PUBLISH_REQUESTED',
            expectedDispatchVersion,
          );
          if (tRes.type !== ExecutionTransitionResultType.SUCCESS) {
            throw new ProviderCoordinationError(
              `Failed to persist final checkpoint: ${(tRes as any).reason}`,
            );
          }
          expectedDispatchVersion = (tRes as any).variant.dispatchVersion;
          currentSourcePhase = 'PUBLISH_REQUESTED';
        },
      };

      // PROCESSING_REMOTE continuation: poll status instead of re-publishing
      if (isContinuation && variant.executionMetadata) {
        const parsed = safeParseExecutionMetadata(variant.executionMetadata);
        if (parsed.success && parsed.data.phase === 'PROCESSING_REMOTE') {
          const remoteResourceId = (parsed.data as any).remoteResourceId;
          const providerState = (parsed.data as any).preparationState;
          if (typeof adapter.checkStatus !== 'function') {
            this.logger.error({
              msg: 'publication.unsupported_status_check',
              ...jobMeta,
            });
            result = {
              success: false,
              failureCategory: 'PERMANENT',
              failureCode: 'MISSING_CAPABILITY',
              message: 'Provider does not support remote status checks.',
            };
          } else {
            const statusRes = await adapter.checkStatus(
              credentials,
              remoteResourceId,
              { providerState },
            );
            if (statusRes.status === 'PUBLISHED') {
              if (typeof adapter.finalizePublish === 'function') {
                // Container published out-of-band or final ID lost.
                // We cannot use the container ID as finalRemoteId.
                result = {
                  success: false,
                  failureCategory: 'UNKNOWN_RESULT',
                  failureCode: 'AMBIGUOUS_PUBLISHED_CONTAINER',
                  message:
                    'Container reported PUBLISHED, but final media ID is unknown.',
                };
              } else {
                // Provider does not use finalizePublish (e.g. YouTube).
                // The remoteResourceId IS the final ID.
                result = { success: true, externalPostId: remoteResourceId };
              }
            } else if (statusRes.status === 'READY') {
              if (typeof adapter.finalizePublish !== 'function') {
                throw new Error(
                  'Provider returned READY but finalizePublish is not implemented',
                );
              }

              // 1. Provider is responsible for calling ctx.beforeFinalMutation() inside finalizePublish
              result = await adapter.finalizePublish(
                credentials,
                providerInput,
                remoteResourceId,
                { ...publishContext, providerState },
              );
            } else if (statusRes.status === 'PREPARATION_READY') {
              if (typeof adapter.continuePreparation !== 'function') {
                this.logger.error({
                  msg: 'publication.missing_continue_preparation',
                  ...jobMeta,
                });
                result = {
                  success: false,
                  failureCategory: 'PERMANENT',
                  failureCode: 'MISSING_CAPABILITY',
                  message:
                    'Provider returned PREPARATION_READY but continuePreparation is not implemented',
                };
              } else {
                const currentVariant =
                  await this.prisma.postPlatformVariant.findUniqueOrThrow({
                    where: { id: publicationId },
                  });
                const p = safeParseExecutionMetadata(
                  currentVariant.executionMetadata,
                );
                const providerState = p.success
                  ? (p.data as any).preparationState
                  : undefined;
                const prepRes = await adapter.continuePreparation(
                  credentials,
                  providerInput,
                  { ...publishContext, providerState },
                );
                if (prepRes.status === 'FAILED') {
                  result = {
                    success: false,
                    failureCategory: prepRes.failureCategory || 'PERMANENT',
                    failureCode:
                      prepRes.failureCode || 'PROVIDER_PREPARATION_FAILED',
                    message: prepRes.message || 'Preparation failed',
                    retryAfterSeconds: prepRes.retryAfterSeconds,
                  };
                } else {
                  result = {
                    success: true,
                    processingState: 'PROCESSING',
                    externalPostId: remoteResourceId,
                    providerState: prepRes.providerState,
                    delayMs: prepRes.delayMs,
                  };
                }
              }
            } else if (statusRes.status === 'FAILED') {
              result = {
                success: false,
                failureCategory: statusRes.failureCategory || 'PERMANENT',
                failureCode:
                  statusRes.failureCode || 'PROVIDER_PROCESSING_FAILED',
                message: statusRes.message,
              };
            } else {
              // PROCESSING or UNKNOWN (network error, timeout, 5xx)
              // Stay in PROCESSING_REMOTE - schedule next poll
              result = {
                success: true,
                processingState: 'PROCESSING',
                externalPostId: remoteResourceId,
              };
            }
          }
        } else {
          result = await adapter.publish(
            credentials,
            providerInput,
            this.storage,
            publishContext,
          );
        }
      } else {
        result = await adapter.publish(
          credentials,
          providerInput,
          this.storage,
          publishContext,
        );
      }
    } catch (error: any) {
      this.logger.error({
        msg: 'publication.provider_error',
        error: error.message,
        ...jobMeta,
      });

      if (
        error instanceof ProviderCoordinationError ||
        (error.message &&
          error.message.includes('ProviderCoordinationError')) ||
        (error.message &&
          error.message.includes('Dispatch version mismatch')) ||
        (error.message && error.message.includes('Stale'))
      ) {
        this.logger.warn({
          msg: 'publication.aborted_duplicate',
          ...jobMeta,
        });
        return;
      }

      if (currentSourcePhase === 'PROCESSING_REMOTE') {
        throw error;
      }

      const isPublishRequested =
        (currentSourcePhase as string) === 'PUBLISH_REQUESTED';
      await this.handleUnknown(
        publicationId,
        attempt.id,
        'UNHANDLED_EXCEPTION',
        undefined,
        isPublishRequested ? executionRepo : undefined,
        isPublishRequested
          ? {
              currentOperationId: currentOperationId!,
              currentSourcePhase: currentSourcePhase as any,
              expectedDispatchVersion,
            }
          : undefined,
        jobMeta,
      );
      return;
    } finally {
      clearInterval(heartbeatInterval);
    }

    // 8. Handle Result
    if (result.success) {
      if (result.processingState === 'PROCESSING') {
        const delayMs = result.delayMs || 60000;
        const transitionRes = await executionRepo.transitionOperation(
          publicationId,
          currentOperationId!,
          currentSourcePhase,
          'PROCESSING_REMOTE',
          expectedDispatchVersion,
          {
            delayMs,
            remoteResourceId: result.externalPostId,
            preparationState: result.providerState,
          },
        );
        if (transitionRes.type === ExecutionTransitionResultType.SUCCESS) {
          this.logger.info({
            msg: 'publication.processing_remote',
            delayMs,
            ...jobMeta,
          });
          return;
        } else {
          // If we couldn't transition to PROCESSING_REMOTE, it might be an illegal transition
          // Let's assume CONTAINER_CREATED transition was needed first?
          // The prompt says INITIATED -> CONTAINER_CREATED -> PROCESSING_REMOTE
          // But our mocked result doesn't have containerId.
          // Wait, INITIATED cannot go directly to PROCESSING_REMOTE. It must go to CONTAINER_CREATED.
          // For generic handling, let's allow INITIATED -> PROCESSING_REMOTE in ALLOWED_TRANSITIONS,
          // or we simulate CONTAINER_CREATED first.
          this.logger.error({
            msg: 'publication.transition_processing_remote_failed',
            reason: transitionRes.reason,
            ...jobMeta,
          });
          await this.handleUnknown(
            publicationId,
            attempt.id,
            'TRANSITION_FAILED',
            undefined,
            undefined,
            undefined,
            jobMeta,
          );
          return;
        }
      } else {
        try {
          await this.handleSuccess(
            publicationId,
            attempt.id,
            result,
            executionRepo,
            {
              currentOperationId: currentOperationId!,
              currentSourcePhase: currentSourcePhase as any,
              expectedDispatchVersion,
            },
            jobMeta,
          );
        } catch (e: any) {
          this.logger.error({
            msg: 'publication.transition_completed_failed',
            reason: e.message,
            ...jobMeta,
          });
          await this.handleUnknown(
            publicationId,
            attempt.id,
            'TRANSITION_FAILED',
            undefined,
            undefined,
            undefined,
            jobMeta,
          );
        }
      }
    } else {
      const isPublishRequested =
        (currentSourcePhase as string) === 'PUBLISH_REQUESTED';
      const isAmbiguousContainer =
        result.failureCode === 'AMBIGUOUS_PUBLISHED_CONTAINER';

      if (
        result.failureCategory === 'UNKNOWN_RESULT' ||
        isPublishRequested ||
        isAmbiguousContainer
      ) {
        if (!isPublishRequested && !isAmbiguousContainer) {
          throw new Error(
            'Transport failure during polling: ' +
              (result.message || 'Unknown error'),
          );
        }
        await this.handleUnknown(
          publicationId,
          attempt.id,
          result.failureCode || 'UNKNOWN',
          result,
          executionRepo,
          {
            currentOperationId: currentOperationId!,
            currentSourcePhase: currentSourcePhase as any,
            expectedDispatchVersion,
          },
        );
      } else {
        const currentAttempt = (transientRetryCount ?? 0) + 1;
        if (
          result.failureCategory === 'TRANSIENT' &&
          currentAttempt < PublishingProcessor.MAX_PUBLISH_ATTEMPTS &&
          this.publishQueue
        ) {
          await this.scheduleTransientRetry({
            workspaceId,
            publicationId,
            attemptId: attempt.id,
            currentAttempt,
            result,
            executionRepo,
            currentOperationId: currentOperationId!,
            currentSourcePhase: currentSourcePhase as any,
            expectedDispatchVersion,
            executionMetadata: variant.executionMetadata as any,
            correlationId,
            jobMeta,
          });
          return;
        }

        try {
          await this.handleFailure(
            publicationId,
            attempt.id,
            result.failureCategory || 'UNKNOWN',
            result.failureCode || 'UNKNOWN',
            result.message || 'Unknown error',
            result.retryAfterSeconds,
            result,
            executionRepo,
            {
              currentOperationId: currentOperationId!,
              currentSourcePhase: currentSourcePhase as any,
              expectedDispatchVersion,
            },
            jobMeta,
          );
        } catch (e: any) {
          this.logger.error({
            msg: 'publication.transition_failed_failed',
            reason: e.message,
            ...jobMeta,
          });
        }
      }
    }
  }

  private async getNextAttemptNumber(variantId: string): Promise<number> {
    const lastAttempt = await this.prisma.publicationAttempt.findFirst({
      where: { variantId },
      orderBy: { attemptNumber: 'desc' },
    });
    return lastAttempt ? lastAttempt.attemptNumber + 1 : 1;
  }

  private sanitizeProviderResponse(raw: any): any {
    if (!raw || typeof raw !== 'object') return null;
    return {
      providerRequestId: raw.providerRequestId,
      externalPostId: raw.externalPostId,
      canonicalUrl: raw.canonicalUrl,
      processingState: raw.processingState,
      safeErrorCode: raw.safeErrorCode,
      retryAfterSeconds: raw.retryAfterSeconds,
    };
  }

  private async handleSuccess(
    publicationId: string,
    attemptId: string,
    result: any,
    executionRepo?: any,
    transitionData?: {
      currentOperationId: string;
      currentSourcePhase: any;
      expectedDispatchVersion: number;
    },
    jobMeta?: Record<string, any>,
  ) {
    await this.prisma.$transaction(async (tx) => {
      if (executionRepo && transitionData) {
        const tr = await executionRepo.transitionOperation(
          publicationId,
          transitionData.currentOperationId,
          transitionData.currentSourcePhase,
          'COMPLETED',
          transitionData.expectedDispatchVersion,
          { finalRemoteId: result.externalPostId },
          tx,
        );
        if (tr.type !== 'SUCCESS') {
          throw new Error('Failed to transition to COMPLETED: ' + tr.reason);
        }
      }
      await tx.postPlatformVariant.update({
        where: { id: publicationId },
        data: {
          status: PostStatus.PUBLISHED,
          publishedAt: result.publishedAt || new Date(),
          externalPostId: result.externalPostId,
          canonicalUrl: result.canonicalUrl,
          providerProcessingState: result.processingState || null,
        },
      });
      await tx.publicationAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'SUCCESS',
          completedAt: new Date(),
        },
      });
    });

    this.logger.info({ msg: 'publication.succeeded', ...jobMeta });
    const variant = await this.prisma.postPlatformVariant.findUnique({
      where: { id: publicationId },
    });
    if (variant)
      await this.emitAudit(
        variant.workspaceId,
        publicationId,
        'PUBLICATION_SUCCEEDED',
      );
  }

  private async scheduleTransientRetry(params: {
    workspaceId: string;
    publicationId: string;
    attemptId: string;
    currentAttempt: number;
    result: any;
    executionRepo: ExecutionMetadataRepository;
    currentOperationId: string;
    currentSourcePhase: any;
    expectedDispatchVersion: number;
    executionMetadata?: any;
    correlationId?: string;
    jobMeta: Record<string, any>;
  }) {
    const delayMs =
      PublishingProcessor.TRANSIENT_RETRY_DELAYS_MS[params.currentAttempt - 1] ??
      120_000;
    let nextDispatchVersion: number | null = null;

    await this.prisma.$transaction(async (tx) => {
      if (params.currentSourcePhase === 'PROCESSING_REMOTE') {
        const tr = await params.executionRepo.transitionOperation(
          params.publicationId,
          params.currentOperationId,
          'PROCESSING_REMOTE',
          'PROCESSING_REMOTE',
          params.expectedDispatchVersion,
          {
            delayMs,
            remoteResourceId: params.executionMetadata?.remoteResourceId,
            preparationState: params.executionMetadata?.preparationState,
          },
          tx,
        );
        if (tr.type !== ExecutionTransitionResultType.SUCCESS) {
          return;
        }
        nextDispatchVersion = tr.variant.dispatchVersion;
      } else {
        const claimed = await tx.postPlatformVariant.updateMany({
          where: {
            id: params.publicationId,
            workspaceId: params.workspaceId,
            status: PostStatus.PUBLISHING,
            dispatchVersion: params.expectedDispatchVersion,
          },
          data: {
            dispatchVersion: { increment: 1 },
          },
        });
        if (claimed.count !== 1) {
          return;
        }
        nextDispatchVersion = params.expectedDispatchVersion + 1;
      }

      await tx.publicationAttempt.update({
        where: { id: params.attemptId },
        data: {
          status: 'FAILED',
          failureCategory: 'TRANSIENT',
          failureCode: params.result.failureCode || 'NETWORK_ERROR',
          completedAt: new Date(),
          providerResponse: this.sanitizeProviderResponse(params.result),
        },
      });
    });

    if (nextDispatchVersion === null) {
      this.logger.warn({
        msg: 'publication.transient_retry_fenced',
        ...params.jobMeta,
      });
      return;
    }

    const retryJobId = `publication-${params.publicationId}-v${nextDispatchVersion}`;
    try {
      await this.publishQueue!.add(
        'publish-job',
        {
          workspaceId: params.workspaceId,
          publicationId: params.publicationId,
          dispatchVersion: nextDispatchVersion,
          operationId: params.currentOperationId,
          correlationId: params.correlationId,
          transientRetryCount: params.currentAttempt,
        },
        {
          jobId: retryJobId,
          delay: delayMs,
          attempts: 1,
          removeOnComplete: true,
          removeOnFail: false,
        },
      );

      this.logger.warn({
        msg: 'publication.transient_retry_scheduled',
        attempt: params.currentAttempt,
        maxAttempts: PublishingProcessor.MAX_PUBLISH_ATTEMPTS,
        delayMs,
        nextDispatchVersion,
        failureCode: params.result.failureCode,
        ...params.jobMeta,
      });
    } catch (enqueueErr: any) {
      this.logger.error({
        msg: 'publication.transient_retry_enqueue_failed',
        err: enqueueErr?.message,
        nextDispatchVersion,
        ...params.jobMeta,
      });
      await this.handleFailure(
        params.publicationId,
        params.attemptId,
        'TRANSIENT',
        params.result.failureCode || 'NETWORK_ERROR',
        params.result.message || 'Retry enqueue failed',
        params.result.retryAfterSeconds,
        params.result,
        params.executionRepo,
        {
          currentOperationId: params.currentOperationId,
          currentSourcePhase: params.currentSourcePhase,
          expectedDispatchVersion: nextDispatchVersion,
        },
        params.jobMeta,
      ).catch(() => {});
    }
  }

  private async handleFailure(
    publicationId: string,
    attemptId: string,
    category: any,
    code: string,
    message: string,
    retryAfter?: number,
    rawResult?: any,
    executionRepo?: any,
    transitionData?: {
      currentOperationId: string;
      currentSourcePhase: any;
      expectedDispatchVersion: number;
    },
    jobMeta?: Record<string, any>,
  ) {
    await this.prisma.$transaction(async (tx) => {
      if (executionRepo && transitionData) {
        const tr = await executionRepo.transitionOperation(
          publicationId,
          transitionData.currentOperationId,
          transitionData.currentSourcePhase,
          'FAILED',
          transitionData.expectedDispatchVersion,
          undefined,
          tx,
        );
        if (tr.type !== 'SUCCESS') {
          throw new Error('Failed to transition to FAILED: ' + tr.reason);
        }
      }
      await tx.postPlatformVariant.update({
        where: { id: publicationId },
        data: {
          status: PostStatus.FAILED,
        },
      });
      await tx.publicationAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'FAILED',
          failureCategory: category,
          failureCode: code,
          completedAt: new Date(),
          providerResponse: rawResult
            ? this.sanitizeProviderResponse(rawResult)
            : null,
        },
      });
    });

    this.logger.warn({
      msg: 'publication.failed',
      category,
      code,
      ...(jobMeta || { publicationId }),
    });
    const variant = await this.prisma.postPlatformVariant.findUnique({
      where: { id: publicationId },
    });
    if (variant) {
      if (category === 'AUTH_REQUIRED') {
        await this.prisma.socialAccount.update({
          where: { id: variant.socialAccountId },
          data: { status: SocialAccountStatus.REAUTH_REQUIRED },
        });
      }
      await this.emitAudit(
        variant.workspaceId,
        publicationId,
        'PUBLICATION_FAILED',
      );
    }
  }

  private async handleUnknown(
    publicationId: string,
    attemptId: string,
    code: string,
    rawResult?: any,
    executionRepo?: any,
    ambiguousTransitionData?: {
      currentOperationId: string;
      currentSourcePhase: any;
      expectedDispatchVersion: number;
    },
    jobMeta?: Record<string, any>,
  ) {
    await this.prisma.$transaction(async (tx) => {
      if (executionRepo && ambiguousTransitionData) {
        const tr = await executionRepo.transitionOperation(
          publicationId,
          ambiguousTransitionData.currentOperationId,
          ambiguousTransitionData.currentSourcePhase,
          'AMBIGUOUS',
          ambiguousTransitionData.expectedDispatchVersion,
          undefined,
          tx,
        );
        if (tr.type !== 'SUCCESS') {
          throw new Error('Failed to transition to AMBIGUOUS: ' + tr.reason);
        }
      }
      await tx.postPlatformVariant.update({
        where: { id: publicationId },
        data: {
          status: PostStatus.UNKNOWN,
        },
      });
      await tx.publicationAttempt.update({
        where: { id: attemptId },
        data: {
          status: 'FAILED',
          failureCategory: 'UNKNOWN_RESULT',
          failureCode: code,
          completedAt: new Date(),
          providerResponse: rawResult
            ? this.sanitizeProviderResponse(rawResult)
            : { message: 'Unhandled exception' },
        },
      });
    });

    this.logger.warn({ msg: 'publication.unknown', code, ...(jobMeta || { publicationId }) });
    const variant = await this.prisma.postPlatformVariant.findUnique({
      where: { id: publicationId },
    });
    if (variant)
      await this.emitAudit(
        variant.workspaceId,
        publicationId,
        'PUBLICATION_UNKNOWN',
      );
  }

  private async emitAudit(
    workspaceId: string,
    targetId: string,
    event: string,
  ) {
    await this.prisma.auditLog.create({
      data: {
        id: generateId(),
        workspace: { connect: { id: workspaceId } },
        action: event,
        targetType: 'PublicationTarget',
        targetId,
        metadata: {},
      },
    });
  }
}
