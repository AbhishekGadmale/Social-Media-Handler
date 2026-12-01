import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  PrismaClient,
  SocialProvider,
  SocialAccountStatus,
} from '@prisma/client';
import { SocialAccountRepository } from './SocialAccountRepository';
import { SocialAccountWorkspaceConflictError } from './SocialAccountRepository';
import { encrypt, decrypt } from '../crypto/encryption';
import { generateId } from '../id';
import { assertTestDatabaseUrl } from '../check-test-db';

const prisma = new PrismaClient();

describe('SocialAccountRepository cross-workspace collision guard', () => {
  let repo: SocialAccountRepository;
  let orgId: string;
  let wsAId: string;
  let wsBId: string;

  beforeAll(() => {
    assertTestDatabaseUrl(process.env.DATABASE_URL);
    repo = new SocialAccountRepository(prisma);
  });

  beforeEach(async () => {
    orgId = generateId();
    wsAId = generateId();
    wsBId = generateId();

    await prisma.organization.create({
      data: { id: orgId, name: 'Repo Conflict Test Org' },
    });
    await prisma.workspace.createMany({
      data: [
        { id: wsAId, name: 'Workspace A', organizationId: orgId },
        { id: wsBId, name: 'Workspace B', organizationId: orgId },
      ],
    });
  });

  afterEach(async () => {
    await prisma.socialAccount.deleteMany({
      where: { workspaceId: { in: [wsAId, wsBId] } },
    });
    await prisma.workspace.deleteMany({
      where: { id: { in: [wsAId, wsBId] } },
    });
    await prisma.organization.deleteMany({ where: { id: orgId } });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('rejects upsertWithConnection from workspace B when (provider, externalId) belongs to workspace A and leaves workspace A row & token byte-identical', async () => {
    const encA = encrypt('page_token_workspace_a_secret');
    const accAId = generateId();
    const connAId = generateId();
    const externalId = `fb-page-${generateId()}`;

    await repo.upsertWithConnection(
      wsAId,
      {
        id: accAId,
        provider: SocialProvider.FACEBOOK,
        externalId,
        name: 'Workspace A Page',
        capabilities: ['ACCOUNT_READ', 'POST_PUBLISH'],
        status: SocialAccountStatus.ACTIVE,
      },
      {
        id: connAId,
        encryptedAccessToken: encA.encrypted,
        accessTokenIv: encA.iv,
        accessTokenAuthTag: encA.authTag,
        keyVersion: encA.keyVersion,
        grantedScopes: ['pages_manage_posts'],
      },
    );

    const beforeAccount = await prisma.socialAccount.findUniqueOrThrow({
      where: { id: accAId },
      include: { connection: true },
    });

    const encB = encrypt('page_token_workspace_b_hijack');
    await expect(
      repo.upsertWithConnection(
        wsBId,
        {
          id: generateId(),
          provider: SocialProvider.FACEBOOK,
          externalId,
          name: 'Workspace B Hijack Name',
          capabilities: ['ACCOUNT_READ'],
          status: SocialAccountStatus.ACTIVE,
        },
        {
          id: generateId(),
          encryptedAccessToken: encB.encrypted,
          accessTokenIv: encB.iv,
          accessTokenAuthTag: encB.authTag,
          keyVersion: encB.keyVersion,
          grantedScopes: ['pages_show_list'],
        },
      ),
    ).rejects.toThrow(SocialAccountWorkspaceConflictError);

    const afterAccount = await prisma.socialAccount.findUniqueOrThrow({
      where: { id: accAId },
      include: { connection: true },
    });

    expect(afterAccount).toEqual(beforeAccount);
    expect(
      decrypt({
        encrypted: afterAccount.connection!.encryptedAccessToken!,
        iv: afterAccount.connection!.accessTokenIv!,
        authTag: afterAccount.connection!.accessTokenAuthTag!,
        keyVersion: afterAccount.connection!.keyVersion,
      }),
    ).toBe('page_token_workspace_a_secret');

    const wsBAccounts = await prisma.socialAccount.findMany({
      where: { workspaceId: wsBId },
    });
    expect(wsBAccounts).toHaveLength(0);
  });

  it('rejects upsertManyWithConnection atomically if any profile belongs to another workspace', async () => {
    const encA = encrypt('ig_token_workspace_a');
    const accAId = generateId();
    const sharedExternalId = `ig-shared-${generateId()}`;
    const newBExternalId = `fb-new-b-${generateId()}`;

    await repo.upsertWithConnection(
      wsAId,
      {
        id: accAId,
        provider: SocialProvider.INSTAGRAM,
        externalId: sharedExternalId,
        name: 'Workspace A IG',
        capabilities: ['ACCOUNT_READ', 'POST_PUBLISH'],
        status: SocialAccountStatus.ACTIVE,
      },
      {
        id: generateId(),
        encryptedAccessToken: encA.encrypted,
        accessTokenIv: encA.iv,
        accessTokenAuthTag: encA.authTag,
        keyVersion: encA.keyVersion,
        grantedScopes: ['instagram_content_publish'],
      },
    );

    const beforeConn = await prisma.socialConnection.findUniqueOrThrow({
      where: { socialAccountId: accAId },
    });

    const encB1 = encrypt('fb_b_only_token');
    const encB2 = encrypt('ig_b_hijack_token');

    await expect(
      repo.upsertManyWithConnection(wsBId, [
        {
          accountData: {
            id: generateId(),
            provider: SocialProvider.FACEBOOK,
            externalId: newBExternalId,
            name: 'New Page For B',
            capabilities: ['ACCOUNT_READ'],
            status: SocialAccountStatus.ACTIVE,
          },
          connectionData: {
            id: generateId(),
            encryptedAccessToken: encB1.encrypted,
            accessTokenIv: encB1.iv,
            accessTokenAuthTag: encB1.authTag,
            keyVersion: encB1.keyVersion,
          },
        },
        {
          accountData: {
            id: generateId(),
            provider: SocialProvider.INSTAGRAM,
            externalId: sharedExternalId,
            name: 'Hijacked IG',
            capabilities: ['ACCOUNT_READ'],
            status: SocialAccountStatus.ACTIVE,
          },
          connectionData: {
            id: generateId(),
            encryptedAccessToken: encB2.encrypted,
            accessTokenIv: encB2.iv,
            accessTokenAuthTag: encB2.authTag,
            keyVersion: encB2.keyVersion,
          },
        },
      ]),
    ).rejects.toThrow(SocialAccountWorkspaceConflictError);

    // Neither profile exists in workspace B and workspace A connection is untouched
    expect(
      await prisma.socialAccount.findMany({ where: { workspaceId: wsBId } }),
    ).toHaveLength(0);
    expect(
      await prisma.socialConnection.findUniqueOrThrow({
        where: { socialAccountId: accAId },
      }),
    ).toEqual(beforeConn);
  });

  it('handles concurrent race between two workspaces for a brand-new externalId: exactly one wins and the loser fails without overwriting', async () => {
    const raceExternalId = `fb-race-${generateId()}`;
    const encA = encrypt('race_token_a');
    const encB = encrypt('race_token_b');

    const [resA, resB] = await Promise.allSettled([
      repo.upsertWithConnection(
        wsAId,
        {
          id: generateId(),
          provider: SocialProvider.FACEBOOK,
          externalId: raceExternalId,
          name: 'Race Winner A',
          capabilities: ['ACCOUNT_READ', 'POST_PUBLISH'],
          status: SocialAccountStatus.ACTIVE,
        },
        {
          id: generateId(),
          encryptedAccessToken: encA.encrypted,
          accessTokenIv: encA.iv,
          accessTokenAuthTag: encA.authTag,
          keyVersion: encA.keyVersion,
        },
      ),
      repo.upsertWithConnection(
        wsBId,
        {
          id: generateId(),
          provider: SocialProvider.FACEBOOK,
          externalId: raceExternalId,
          name: 'Race Winner B',
          capabilities: ['ACCOUNT_READ', 'POST_PUBLISH'],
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
    ]);

    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(
      SocialAccountWorkspaceConflictError,
    );

    const persisted = await prisma.socialAccount.findUniqueOrThrow({
      where: {
        provider_externalId: {
          provider: SocialProvider.FACEBOOK,
          externalId: raceExternalId,
        },
      },
      include: { connection: true },
    });

    const winnerWorkspaceId =
      resA.status === 'fulfilled' ? wsAId : wsBId;
    const expectedToken =
      resA.status === 'fulfilled' ? 'race_token_a' : 'race_token_b';

    expect(persisted.workspaceId).toBe(winnerWorkspaceId);
    expect(
      decrypt({
        encrypted: persisted.connection!.encryptedAccessToken!,
        iv: persisted.connection!.accessTokenIv!,
        authTag: persisted.connection!.accessTokenAuthTag!,
        keyVersion: persisted.connection!.keyVersion,
      }),
    ).toBe(expectedToken);
  });

  it('allows same-workspace reconnect when account is DISCONNECTED', async () => {
    const accId = generateId();
    const externalId = `li-reauth-${generateId()}`;
    const enc1 = encrypt('li_token_1');

    await repo.upsertWithConnection(
      wsAId,
      {
        id: accId,
        provider: SocialProvider.LINKEDIN,
        externalId,
        name: 'LinkedIn User',
        capabilities: ['ACCOUNT_READ'],
        status: SocialAccountStatus.ACTIVE,
      },
      {
        id: generateId(),
        encryptedAccessToken: enc1.encrypted,
        accessTokenIv: enc1.iv,
        accessTokenAuthTag: enc1.authTag,
        keyVersion: enc1.keyVersion,
      },
    );

    await repo.disconnect(wsAId, accId);

    const enc2 = encrypt('li_token_2');
    const reconnected = await repo.upsertWithConnection(
      wsAId,
      {
        id: generateId(),
        provider: SocialProvider.LINKEDIN,
        externalId,
        name: 'LinkedIn User Restored',
        capabilities: ['ACCOUNT_READ', 'POST_PUBLISH'],
        status: SocialAccountStatus.ACTIVE,
      },
      {
        id: generateId(),
        encryptedAccessToken: enc2.encrypted,
        accessTokenIv: enc2.iv,
        accessTokenAuthTag: enc2.authTag,
        keyVersion: enc2.keyVersion,
      },
    );

    expect(reconnected.isNew).toBe(false);
    expect(reconnected.account.id).toBe(accId);
    expect(reconnected.account.workspaceId).toBe(wsAId);
    expect(reconnected.account.status).toBe(SocialAccountStatus.ACTIVE);
  });
});
