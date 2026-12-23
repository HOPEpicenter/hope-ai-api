import assert from "node:assert/strict";
import {
  constants,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt
} from "node:crypto";

import {
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES,
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS,
  isCommunityIntelligenceEncryptedTokenCacheRecordV1
} from "../../src/contracts/communityIntelligenceEncryptedTokenCache.v1";
import {
  CommunityIntelligenceSessionRepository,
  type CommunityIntelligenceSessionEntity,
  type CommunityIntelligenceSessionTablePort,
  type CommunityIntelligenceSessionWriteEntity,
  type CommunityIntelligenceSyntheticIdentity
} from "../../src/repositories/communityIntelligenceSessionRepository";
import {
  CommunityIntelligenceEncryptedTokenCacheRepository,
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
  type CommunityIntelligenceTokenCacheEntity,
  type CommunityIntelligenceTokenCacheTablePort,
  type CommunityIntelligenceTokenCacheWriteEntity
} from "../../src/repositories/communityIntelligenceEncryptedTokenCacheRepository";
import type {
  OAuthKeyWrapClient,
  OAuthKeyWrapPolicy
} from "../../src/services/authorization/oauthKeyVaultWrapping";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const identity: CommunityIntelligenceSyntheticIdentity = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  entraObjectId: "22222222-2222-4222-8222-222222222222",
  canonicalStaffId: "canonical-synthetic-pastor"
};
const cacheId = "33333333-3333-4333-8333-333333333333";
const keyReference =
  "https://hope-test-vault.vault.azure.net/keys/oauth-key/" +
  "0123456789abcdef0123456789abcdef";
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
let beforeUnwrap: (() => Promise<void>) | null = null;
const keyClient: OAuthKeyWrapClient = {
  async wrapKey(reference, algorithm, dataKey) {
    return {
      keyReference: reference,
      algorithm,
      result: publicEncrypt({
        key: pair.publicKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256"
      }, dataKey)
    };
  },
  async unwrapKey(reference, algorithm, wrappedKey) {
    const hook = beforeUnwrap;
    beforeUnwrap = null;
    await hook?.();
    return {
      keyReference: reference,
      algorithm,
      result: privateDecrypt({
        key: pair.privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256"
      }, wrappedKey)
    };
  }
};
const keyPolicy: OAuthKeyWrapPolicy = {
  currentKeyReference: keyReference,
  permittedKeyReferences: [keyReference]
};

class MemoryTable implements CommunityIntelligenceTokenCacheTablePort {
  readonly entities = new Map<string, CommunityIntelligenceTokenCacheEntity>();
  createCalls = 0;
  updateCalls = 0;
  failReads = false;
  failWrites = false;
  beforeGetEntity: (() => Promise<void>) | null = null;
  afterCreateEntity: (() => Promise<void>) | null = null;
  afterUpdateEntity: (() => Promise<void>) | null = null;
  private revision = 0;

  async getEntity(
    partitionKey: string,
    rowKey: string
  ): Promise<CommunityIntelligenceTokenCacheEntity> {
    const beforeRead = this.beforeGetEntity;
    this.beforeGetEntity = null;
    await beforeRead?.();
    if (this.failReads) {
      throw Object.assign(new Error("unavailable"), { statusCode: 503 });
    }
    const entity = this.entities.get(`${partitionKey}/${rowKey}`);
    if (!entity) throw Object.assign(new Error("missing"), { statusCode: 404 });
    return { ...entity };
  }

  async createEntity(
    entity: CommunityIntelligenceTokenCacheWriteEntity
  ): Promise<unknown> {
    this.createCalls += 1;
    if (this.failWrites) {
      throw Object.assign(new Error("unavailable"), { statusCode: 503 });
    }
    const key = `${entity.partitionKey}/${entity.rowKey}`;
    if (this.entities.has(key)) {
      throw Object.assign(new Error("conflict"), { statusCode: 409 });
    }
    this.revision += 1;
    this.entities.set(key, { ...entity, etag: `"${this.revision}"` });
    const afterWrite = this.afterCreateEntity;
    this.afterCreateEntity = null;
    await afterWrite?.();
    return {};
  }

  async updateEntity(
    entity: CommunityIntelligenceTokenCacheWriteEntity,
    _mode: "Replace",
    options: { etag: string }
  ): Promise<unknown> {
    this.updateCalls += 1;
    if (this.failWrites) {
      throw Object.assign(new Error("unavailable"), { statusCode: 503 });
    }
    const key = `${entity.partitionKey}/${entity.rowKey}`;
    const existing = this.entities.get(key);
    if (!existing) throw Object.assign(new Error("missing"), { statusCode: 404 });
    if (existing.etag !== options.etag) {
      throw Object.assign(new Error("etag conflict"), { statusCode: 412 });
    }
    this.revision += 1;
    this.entities.set(key, { ...entity, etag: `"${this.revision}"` });
    const afterWrite = this.afterUpdateEntity;
    this.afterUpdateEntity = null;
    await afterWrite?.();
    return {};
  }
}

class SessionMemoryTable implements CommunityIntelligenceSessionTablePort {
  readonly entities = new Map<string, CommunityIntelligenceSessionEntity>();
  private revision = 0;

  async getEntity(
    partitionKey: string,
    rowKey: string
  ): Promise<CommunityIntelligenceSessionEntity> {
    const entity = this.entities.get(`${partitionKey}/${rowKey}`);
    if (!entity) throw Object.assign(new Error("missing"), { statusCode: 404 });
    return { ...entity };
  }

  async createEntity(
    entity: CommunityIntelligenceSessionWriteEntity
  ): Promise<unknown> {
    this.revision += 1;
    this.entities.set(`${entity.partitionKey}/${entity.rowKey}`, {
      ...entity,
      etag: `"${this.revision}"`
    });
    return {};
  }

  async updateEntity(
    entity: CommunityIntelligenceSessionWriteEntity,
    _mode: "Replace",
    options: { etag: string }
  ): Promise<unknown> {
    const key = `${entity.partitionKey}/${entity.rowKey}`;
    const existing = this.entities.get(key);
    if (!existing) throw Object.assign(new Error("missing"), { statusCode: 404 });
    if (existing.etag !== options.etag) {
      throw Object.assign(new Error("etag conflict"), { statusCode: 412 });
    }
    this.revision += 1;
    this.entities.set(key, { ...entity, etag: `"${this.revision}"` });
    return {};
  }
}

async function createFixture(): Promise<{
  repository: CommunityIntelligenceEncryptedTokenCacheRepository;
  sessionRepository: CommunityIntelligenceSessionRepository;
  cacheTable: MemoryTable;
  identity: CommunityIntelligenceSyntheticIdentity;
  sessionBindingId: string;
  setNow: (value: number) => void;
}> {
  let now = NOW;
  const sessionTable = new SessionMemoryTable();
  const sessionRepository = new CommunityIntelligenceSessionRepository(
    sessionTable,
    () => now
  );
  const created = await sessionRepository.create(identity);
  assert.equal(created.status, "created");
  if (created.status !== "created") throw new Error("Session setup failed");

  const cacheTable = new MemoryTable();
  return {
    repository: new CommunityIntelligenceEncryptedTokenCacheRepository(
      cacheTable,
      sessionRepository,
      keyClient,
      keyPolicy,
      () => now
    ),
    sessionRepository,
    cacheTable,
    identity,
    sessionBindingId: created.session.sessionBindingId,
    setNow(value) {
      now = value;
    }
  };
}

async function main(): Promise<void> {
  const fixture = await createFixture();
  const { repository, cacheTable, sessionBindingId } = fixture;
  const payload = Buffer.from("synthetic-cache-payload-only", "utf8");
  const acquired = await repository.acquireRefreshLease(
    cacheId, identity, sessionBindingId,
    "44444444-4444-4444-8444-444444444444"
  );
  assert.equal(acquired.status, "acquired");
  if (acquired.status !== "acquired") throw new Error("Lease setup failed");

  const saved = await repository.saveEncryptedCache(
    cacheId, identity, sessionBindingId, acquired.lease, payload
  );
  assert.deepEqual(saved, {
    status: "saved",
    revision: 1,
    fencingToken: 1
  });
  const stored = await cacheTable.getEntity(
    COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
    cacheId
  );
  assert.equal(stored.recordJson.includes(payload.toString("utf8")), false);
  assert.equal(stored.recordJson.includes('"accessToken"'), false);
  const record = JSON.parse(stored.recordJson);
  assert.equal(record.purpose, "community-intelligence-msal-cache-v1");
  assert.equal(record.lease, null);
  assert.ok(record.encryptedCache);

  const read = await repository.readEncryptedCache(
    cacheId, identity, sessionBindingId
  );
  assert.equal(read.status, "active");
  if (read.status !== "active") throw new Error("Cache read failed");
  assert.deepEqual(read.payload, payload);
  read.payload.fill(0);

  const mutationCount = cacheTable.createCalls + cacheTable.updateCalls;
  assert.equal(
    (await repository.readEncryptedCache(
      cacheId,
      { ...identity, canonicalStaffId: "another-synthetic-staff" },
      sessionBindingId
    )).status,
    "denied"
  );
  assert.equal(
    cacheTable.createCalls + cacheTable.updateCalls,
    mutationCount,
    "Identity denial must not mutate cache storage"
  );

  const beforeOversizedPayload =
    cacheTable.createCalls + cacheTable.updateCalls;
  assert.equal(
    (await repository.saveEncryptedCache(
      cacheId,
      identity,
      sessionBindingId,
      acquired.lease,
      Buffer.alloc(COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES + 1)
    )).status,
    "malformed"
  );
  assert.equal(
    cacheTable.createCalls + cacheTable.updateCalls,
    beforeOversizedPayload,
    "An oversized payload must be rejected before cache storage mutation"
  );

  const staleReadFixture = await createFixture();
  const staleReadInitialLease =
    await staleReadFixture.repository.acquireRefreshLease(
      cacheId,
      identity,
      staleReadFixture.sessionBindingId,
      "12121212-1212-4212-8212-121212121212"
    );
  assert.equal(staleReadInitialLease.status, "acquired");
  if (staleReadInitialLease.status !== "acquired") {
    throw new Error("Stale-read initial lease acquisition failed");
  }
  assert.equal(
    (await staleReadFixture.repository.saveEncryptedCache(
      cacheId,
      identity,
      staleReadFixture.sessionBindingId,
      staleReadInitialLease.lease,
      payload
    )).status,
    "saved"
  );
  const refreshedPayload = Buffer.from(
    "synthetic-concurrent-refresh-payload",
    "utf8"
  );
  beforeUnwrap = async () => {
    const refreshLease =
      await staleReadFixture.repository.acquireRefreshLease(
        cacheId,
        identity,
        staleReadFixture.sessionBindingId,
        "13131313-1313-4313-8313-131313131313"
      );
    assert.equal(refreshLease.status, "acquired");
    if (refreshLease.status !== "acquired") {
      throw new Error("Concurrent refresh lease acquisition failed");
    }
    assert.equal(
      (await staleReadFixture.repository.saveEncryptedCache(
        cacheId,
        identity,
        staleReadFixture.sessionBindingId,
        refreshLease.lease,
        refreshedPayload
      )).status,
      "saved"
    );
  };
  assert.equal(
    (await staleReadFixture.repository.readEncryptedCache(
      cacheId,
      identity,
      staleReadFixture.sessionBindingId
    )).status,
    "conflict",
    "A refresh committed during decryption must invalidate the stale read"
  );
  const currentRead = await staleReadFixture.repository.readEncryptedCache(
    cacheId,
    identity,
    staleReadFixture.sessionBindingId
  );
  assert.equal(currentRead.status, "active");
  if (currentRead.status !== "active") {
    throw new Error("Refreshed cache could not be read");
  }
  assert.deepEqual(currentRead.payload, refreshedPayload);
  currentRead.payload.fill(0);
  refreshedPayload.fill(0);
  console.log(
    "stale-read regression: refresh committed during decrypt; stale read rejected"
  );

  const previousLease = acquired.lease;
  fixture.setNow(NOW + 31_000);
  const next = await repository.acquireRefreshLease(
    cacheId, identity, sessionBindingId,
    "55555555-5555-4555-8555-555555555555"
  );
  assert.equal(next.status, "acquired");
  if (next.status !== "acquired") throw new Error("Lease reacquisition failed");
  assert.equal(next.lease.lease.fencingToken, 2);
  assert.equal(
    (await repository.saveEncryptedCache(
      cacheId, identity, sessionBindingId, previousLease, payload
    )).status,
    "conflict",
    "A stale lease must not overwrite the newer fence"
  );
  assert.equal(
    (await repository.saveEncryptedCache(
      cacheId, identity, sessionBindingId, next.lease, payload
    )).status,
    "saved"
  );

  const maximumFixture = await createFixture();
  const maximumLease = await maximumFixture.repository.acquireRefreshLease(
    cacheId,
    identity,
    maximumFixture.sessionBindingId,
    "77777777-7777-4777-8777-777777777777"
  );
  assert.equal(maximumLease.status, "acquired");
  if (maximumLease.status !== "acquired") {
    throw new Error("Maximum-size lease acquisition failed");
  }
  const maximumPayload = Buffer.alloc(
    COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES,
    0x61
  );
  assert.equal(
    (await maximumFixture.repository.saveEncryptedCache(
      cacheId,
      identity,
      maximumFixture.sessionBindingId,
      maximumLease.lease,
      maximumPayload
    )).status,
    "saved",
    "The documented maximum payload must fit the bounded storage record"
  );
  const maximumStored = await maximumFixture.cacheTable.getEntity(
    COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
    cacheId
  );
  assert.ok(maximumStored.recordJson.length <=
    COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS);
  console.log(
    `capacity: accepted payload=${maximumPayload.length} bytes; ` +
    `serialized record=${maximumStored.recordJson.length} UTF-16 code units; ` +
    `record ceiling=${COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS}`
  );
  const oversizedRecord = JSON.parse(maximumStored.recordJson);
  oversizedRecord.encryptedCache.ciphertext = "A".repeat(
    COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS
  );
  const oversizedRecordJson = JSON.stringify(oversizedRecord);
  assert.ok(oversizedRecordJson.length >
    COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS);
  assert.equal(
    isCommunityIntelligenceEncryptedTokenCacheRecordV1(oversizedRecord),
    false,
    "Record contract must reject the serialized UTF-16 code-unit ceiling"
  );
  maximumFixture.cacheTable.entities.set(
    `${COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION}/${cacheId}`,
    { ...maximumStored, recordJson: oversizedRecordJson }
  );
  const beforeOversizedRecordRead =
    maximumFixture.cacheTable.createCalls +
    maximumFixture.cacheTable.updateCalls;
  assert.equal(
    (await maximumFixture.repository.readEncryptedCache(
      cacheId,
      identity,
      maximumFixture.sessionBindingId
    )).status,
    "malformed"
  );
  assert.equal(
    maximumFixture.cacheTable.createCalls +
      maximumFixture.cacheTable.updateCalls,
    beforeOversizedRecordRead
  );
  maximumPayload.fill(0);

  const failingFixture = await createFixture();
  const failingLease = await failingFixture.repository.acquireRefreshLease(
    cacheId,
    identity,
    failingFixture.sessionBindingId,
    "88888888-8888-4888-8888-888888888888"
  );
  assert.equal(failingLease.status, "acquired");
  if (failingLease.status !== "acquired") {
    throw new Error("Fail-closed lease acquisition failed");
  }
  failingFixture.cacheTable.failWrites = true;
  assert.equal(
    (await failingFixture.repository.saveEncryptedCache(
      cacheId,
      identity,
      failingFixture.sessionBindingId,
      failingLease.lease,
      payload
    )).status,
    "unavailable",
    "Storage failure must fail closed"
  );

  const failingReadFixture = await createFixture();
  failingReadFixture.cacheTable.failReads = true;
  assert.equal(
    (await failingReadFixture.repository.readEncryptedCache(
      cacheId,
      identity,
      failingReadFixture.sessionBindingId
    )).status,
    "unavailable"
  );

  const expiredFixture = await createFixture();
  expiredFixture.setNow(NOW + 31 * 60 * 1000);
  assert.equal(
    (await expiredFixture.repository.acquireRefreshLease(
      cacheId,
      identity,
      expiredFixture.sessionBindingId,
      "99999999-9999-4999-8999-999999999999"
    )).status,
    "expired"
  );
  assert.equal(expiredFixture.cacheTable.createCalls, 0);
  assert.equal(expiredFixture.cacheTable.updateCalls, 0);

  const revokedBeforeLeaseWrite = await createFixture();
  revokedBeforeLeaseWrite.cacheTable.beforeGetEntity = async () => {
    assert.equal(
      (await revokedBeforeLeaseWrite.sessionRepository.revoke(
        revokedBeforeLeaseWrite.sessionBindingId,
        identity,
        0
      )).status,
      "revoked"
    );
  };
  assert.equal(
    (await revokedBeforeLeaseWrite.repository.acquireRefreshLease(
      cacheId,
      identity,
      revokedBeforeLeaseWrite.sessionBindingId,
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
    )).status,
    "revoked"
  );
  assert.equal(revokedBeforeLeaseWrite.cacheTable.createCalls, 0);
  assert.equal(revokedBeforeLeaseWrite.cacheTable.updateCalls, 0);

  const revokedBeforeLeaseRenewal = await createFixture();
  assert.equal(
    (await revokedBeforeLeaseRenewal.repository.acquireRefreshLease(
      cacheId,
      identity,
      revokedBeforeLeaseRenewal.sessionBindingId,
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    )).status,
    "acquired"
  );
  revokedBeforeLeaseRenewal.setNow(NOW + 31_000);
  revokedBeforeLeaseRenewal.cacheTable.beforeGetEntity = async () => {
    assert.equal(
      (await revokedBeforeLeaseRenewal.sessionRepository.revoke(
        revokedBeforeLeaseRenewal.sessionBindingId,
        identity,
        0
      )).status,
      "revoked"
    );
  };
  assert.equal(
    (await revokedBeforeLeaseRenewal.repository.acquireRefreshLease(
      cacheId,
      identity,
      revokedBeforeLeaseRenewal.sessionBindingId,
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
    )).status,
    "revoked"
  );
  assert.equal(revokedBeforeLeaseRenewal.cacheTable.createCalls, 1);
  assert.equal(revokedBeforeLeaseRenewal.cacheTable.updateCalls, 0);

  const revokedBeforeLeaseConfirmation = await createFixture();
  revokedBeforeLeaseConfirmation.cacheTable.afterCreateEntity = async () => {
    assert.equal(
      (await revokedBeforeLeaseConfirmation.sessionRepository.revoke(
        revokedBeforeLeaseConfirmation.sessionBindingId,
        identity,
        0
      )).status,
      "revoked"
    );
  };
  assert.equal(
    (await revokedBeforeLeaseConfirmation.repository.acquireRefreshLease(
      cacheId,
      identity,
      revokedBeforeLeaseConfirmation.sessionBindingId,
      "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
    )).status,
    "revoked"
  );
  assert.equal(revokedBeforeLeaseConfirmation.cacheTable.createCalls, 1);
  assert.equal(revokedBeforeLeaseConfirmation.cacheTable.updateCalls, 0);

  const expiredBeforeLeaseConfirmation = await createFixture();
  assert.equal(
    (await expiredBeforeLeaseConfirmation.repository.acquireRefreshLease(
      cacheId,
      identity,
      expiredBeforeLeaseConfirmation.sessionBindingId,
      "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
    )).status,
    "acquired"
  );
  expiredBeforeLeaseConfirmation.setNow(NOW + 31_000);
  expiredBeforeLeaseConfirmation.cacheTable.afterUpdateEntity = async () => {
    expiredBeforeLeaseConfirmation.setNow(NOW + 61_001);
  };
  assert.equal(
    (await expiredBeforeLeaseConfirmation.repository.acquireRefreshLease(
      cacheId,
      identity,
      expiredBeforeLeaseConfirmation.sessionBindingId,
      "ffffffff-ffff-4fff-8fff-ffffffffffff"
    )).status,
    "conflict",
    "An expired lease must not be returned after confirmation"
  );
  assert.equal(expiredBeforeLeaseConfirmation.cacheTable.updateCalls, 1);
  console.log(
    "confirmLease regressions: post-write revocation and expiration rejected"
  );

  const revokedFixture = await createFixture();
  const revokedAcquire = await revokedFixture.repository.acquireRefreshLease(
    cacheId,
    identity,
    revokedFixture.sessionBindingId,
    "66666666-6666-4666-8666-666666666666"
  );
  assert.equal(revokedAcquire.status, "acquired");
  const revokedCacheMutations =
    revokedFixture.cacheTable.createCalls +
    revokedFixture.cacheTable.updateCalls;
  const activeSession = await revokedFixture.sessionRepository.resolve(
    revokedFixture.sessionBindingId,
    identity
  );
  assert.equal(activeSession.status, "active");
  if (activeSession.status !== "active") throw new Error("Session missing");
  assert.equal(
    (await revokedFixture.sessionRepository.revoke(
      revokedFixture.sessionBindingId,
      identity,
      activeSession.session.revision
    )).status,
    "revoked"
  );
  assert.equal(
    (await revokedFixture.repository.readEncryptedCache(
      cacheId, identity, revokedFixture.sessionBindingId
    )).status,
    "revoked"
  );
  assert.equal(
    revokedFixture.cacheTable.createCalls +
      revokedFixture.cacheTable.updateCalls,
    revokedCacheMutations,
    "Revoked session must not mutate cache storage"
  );

  console.log(
    "communityIntelligenceEncryptedTokenCacheRepository synthetic tests passed"
  );
}

main().catch((error: unknown) => {
  console.error("Encrypted token cache repository tests failed");
  console.error(error);
  process.exitCode = 1;
});
