import assert from "node:assert/strict";
import {
  constants,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt
} from "node:crypto";
import type { TransactionAction } from "@azure/data-tables";

import {
  COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS,
  COMMUNITY_INTELLIGENCE_V2_IDLE_MS,
  COMMUNITY_INTELLIGENCE_V2_MAX_EXTERNAL_MS,
  COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES,
  COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS,
  COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW,
  COMMUNITY_INTELLIGENCE_COORDINATION_V2_SESSION_ROW,
  createBrowserPossessionCredential,
  deriveBrowserPossessionDigest,
  deriveCoordinationPartitionKey,
  isCoordinationPartitionKey,
  isCommunityIntelligenceCacheV2,
  isCommunityIntelligenceSessionV2,
  parseBrowserPossessionCredential,
  parseStrictV2Record,
  validateCacheV2Capacity
} from "../../src/contracts/communityIntelligenceSessionCacheCoordination.v2";
import {
  CommunityIntelligenceSessionCacheCoordinationV2Repository,
  type CommunityIntelligenceCoordinationV2TablePort
} from "../../src/repositories/communityIntelligenceSessionCacheCoordinationV2Repository";
import {
  CommunityIntelligenceSessionCacheCoordinationV2,
  type CanonicalBindingResultV2,
  type CoordinationClockSampleV2,
  type SessionCacheCoordinationV2Dependencies,
  type SessionCacheOperationHandleV2,
  type VerifiedMsalAccountV2
} from "../../src/services/communityIntelligence/sessionCacheCoordinationV2";
import type {
  OAuthKeyWrapClient,
  OAuthKeyWrapPolicy
} from "../../src/services/authorization/oauthKeyVaultWrapping";

const BASE_TIME = Date.parse("2026-01-01T12:00:00.000Z");
const identity = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  entraObjectId: "22222222-2222-4222-8222-222222222222",
  canonicalStaffId: "canonical-synthetic-pastor"
};
const account: VerifiedMsalAccountV2 = {
  tenantId: identity.tenantId,
  localAccountId: identity.entraObjectId,
  homeAccountId: "synthetic-home-account"
};
const keyReference =
  "https://hope-test-vault.vault.azure.net/keys/oauth-key/" +
  "0123456789abcdef0123456789abcdef";
const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
let beforeUnwrap: (() => Promise<void>) | null = null;
const keyClient: OAuthKeyWrapClient = {
  async wrapKey(reference, algorithm, dataKey) {
    return {
      keyReference: reference,
      algorithm,
      result: publicEncrypt({
        key: keyPair.publicKey,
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
        key: keyPair.privateKey,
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

type MemoryEntity = Record<string, unknown> & {
  partitionKey: string;
  rowKey: string;
  etag: string;
};

class MemoryTransactionalTable implements CommunityIntelligenceCoordinationV2TablePort {
  private entities = new Map<string, MemoryEntity>();
  private etag = 0;
  private failAfterAction: number | null = null;
  private failedTransactionsRemaining = 0;
  afterCommit: (() => Promise<void>) | null = null;
  transactionCalls = 0;
  transactionActionCounts: number[] = [];

  get rowCount(): number {
    return this.entities.size;
  }

  snapshotRows(): MemoryEntity[] {
    return Array.from(this.entities.values(), entity => ({ ...entity }));
  }

  failNextTransactionAfter(actionCount: number): void {
    this.failAfterAction = actionCount;
  }

  failNextTransactions(count: number): void {
    this.failedTransactionsRemaining = count;
  }

  async getEntity(partitionKey: string, rowKey: string): Promise<unknown> {
    const entity = this.entities.get(`${partitionKey}/${rowKey}`);
    if (!entity) throw Object.assign(new Error("missing"), { statusCode: 404 });
    return { ...entity };
  }

  async submitTransaction(actions: TransactionAction[]): Promise<unknown> {
    this.transactionCalls += 1;
    this.transactionActionCounts.push(actions.length);
    if (this.failedTransactionsRemaining > 0) {
      this.failedTransactionsRemaining -= 1;
      throw Object.assign(new Error("synthetic conditional conflict"), {
        statusCode: 412
      });
    }
    const staged = new Map(this.entities);
    const failAfterAction = this.failAfterAction;
    this.failAfterAction = null;

    for (let index = 0; index < actions.length; index += 1) {
      const action = actions[index];
      const [kind, entity] = action;
      const key = `${entity.partitionKey}/${entity.rowKey}`;
      const existing = staged.get(key);
      if (kind === "create") {
        if (existing) {
          throw Object.assign(new Error("create conflict"), { statusCode: 409 });
        }
        this.etag += 1;
        staged.set(key, {
          ...entity,
          etag: `"${this.etag}"`
        });
      } else if (kind === "update") {
        if (!existing) {
          throw Object.assign(new Error("missing"), { statusCode: 404 });
        }
        if (!action[3] || action[3].etag !== existing.etag) {
          throw Object.assign(new Error("etag conflict"), { statusCode: 412 });
        }
        this.etag += 1;
        staged.set(key, {
          ...entity,
          etag: `"${this.etag}"`
        });
      } else {
        throw new Error("Unsupported transaction action");
      }
      if (failAfterAction === index + 1) {
        throw Object.assign(new Error("synthetic transaction failure"), {
          statusCode: 409
        });
      }
    }

    this.entities = staged;
    const hook = this.afterCommit;
    this.afterCommit = null;
    await hook?.();
    return [];
  }

  async inject(
    partitionKey: string,
    rowKey: string,
    properties: Record<string, unknown>
  ): Promise<void> {
    this.etag += 1;
    this.entities.set(`${partitionKey}/${rowKey}`, {
      partitionKey,
      rowKey,
      ...properties,
      etag: `"${this.etag}"`
    });
  }
}

type Fixture = {
  table: MemoryTransactionalTable;
  repository: CommunityIntelligenceSessionCacheCoordinationV2Repository;
  coordinator: CommunityIntelligenceSessionCacheCoordinationV2;
  createCoordinator: () => CommunityIntelligenceSessionCacheCoordinationV2;
  clock: CoordinationClockSampleV2;
  advance: (milliseconds: number) => void;
  setBinding: (value: CanonicalBindingResultV2) => void;
  setBindingHook: (
    hook: ((call: number) => Promise<void> | void) | null
  ) => void;
  bindingCallCount: () => number;
};

function createFixture(): Fixture {
  const table = new MemoryTransactionalTable();
  const repository = new CommunityIntelligenceSessionCacheCoordinationV2Repository(
    table
  );
  let clock: CoordinationClockSampleV2 = {
    utcEpochMs: BASE_TIME,
    monotonicMs: 0,
    confidence: "trusted"
  };
  let binding: CanonicalBindingResultV2 = {
    status: "authorized",
    ...identity,
    active: true,
    role: "pastor"
  };
  let bindingHook: ((call: number) => Promise<void> | void) | null = null;
  let bindingCalls = 0;
  const clockPort = { sample: () => ({ ...clock }) };
  const createCoordinator = (): CommunityIntelligenceSessionCacheCoordinationV2 => {
    const dependencies: SessionCacheCoordinationV2Dependencies = {
      repository,
      keyClient,
      keyPolicy,
      clock: clockPort,
      resolveCanonicalBinding: async currentAccount => {
        bindingCalls += 1;
        await bindingHook?.(bindingCalls);
        return {
          ...binding,
          tenantId: binding.tenantId ?? currentAccount.tenantId,
          entraObjectId: binding.entraObjectId ?? currentAccount.localAccountId
        };
      }
    };
    return new CommunityIntelligenceSessionCacheCoordinationV2(dependencies);
  };
  return {
    table,
    repository,
    coordinator: createCoordinator(),
    createCoordinator,
    get clock() {
      return { ...clock };
    },
    advance(milliseconds) {
      clock = {
        ...clock,
        utcEpochMs: clock.utcEpochMs + milliseconds,
        monotonicMs: clock.monotonicMs + milliseconds
      };
    },
    setBinding(value) {
      binding = value;
    },
    setBindingHook(hook) {
      bindingHook = hook;
    },
    bindingCallCount() {
      return bindingCalls;
    }
  };
}

async function issue(
  fixture: Fixture,
  payload = Buffer.from("synthetic-initial-cache-payload", "utf8")
): Promise<{
  credential: string;
  partitionKey: ReturnType<typeof deriveCoordinationPartitionKey>;
  cacheId: string;
}> {
  const result = await fixture.coordinator.issueSession({
    account,
    initialCachePayload: payload
  });
  if (result.status !== "issued") {
    throw new Error(`Synthetic session issuance failed: ${result.status}`);
  }
  return {
    credential: result.credential,
    partitionKey: deriveCoordinationPartitionKey(
      deriveBrowserPossessionDigest(result.credential)
    ),
    cacheId: result.cacheId
  };
}

function syntheticPayload(value: string): Buffer {
  return Buffer.from(value, "utf8");
}

async function testContractsAndCapacity(): Promise<void> {
  const credential = createBrowserPossessionCredential();
  assert.equal(parseBrowserPossessionCredential(credential), credential);
  assert.equal(
    parseBrowserPossessionCredential("33333333-3333-4333-8333-333333333333"),
    null
  );
  assert.match(
    deriveCoordinationPartitionKey(deriveBrowserPossessionDigest(credential)),
    /^ci2_[0-9a-f]{64}$/
  );
  assert.equal(parseStrictV2Record('{"x":1,"x":1}', 64), null);
  assert.equal(parseStrictV2Record('{"x":1, "y":2}', 64), null);

  const fixture = createFixture();
  const issued = await issue(fixture);
  const sessionRead = await fixture.repository.readSession(issued.partitionKey);
  const cacheRead = await fixture.repository.readCache(issued.partitionKey);
  assert.equal(sessionRead.status, "found");
  assert.equal(cacheRead.status, "found");
  if (sessionRead.status !== "found" || cacheRead.status !== "found") {
    throw new Error("Issued V2 rows could not be read");
  }
  assert.equal(isCommunityIntelligenceSessionV2(sessionRead.entity.value), true);
  assert.equal(isCommunityIntelligenceCacheV2(cacheRead.entity.value), true);
  assert.equal(validateCacheV2Capacity(cacheRead.entity.value), true);
  const persisted = fixture.table.snapshotRows().map(row => JSON.stringify(row)).join("");
  assert.equal(persisted.includes(issued.credential), false);
  assert.ok(persisted.includes(sessionRead.entity.value.possessionDigest));
  assert.notEqual(
    sessionRead.entity.value.sessionBindingId,
    issued.credential
  );
  assert.equal(
    cacheRead.entity.value.absoluteExpiresAtMs,
    sessionRead.entity.value.createdAtMs + COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS
  );
  assert.equal(
    sessionRead.entity.value.idleExpiresAtMs,
    sessionRead.entity.value.createdAtMs + COMMUNITY_INTELLIGENCE_V2_IDLE_MS
  );

  const beforeUnsafeActiveUpdate = fixture.table.transactionCalls;
  const unsafeActiveUpdate = await fixture.repository.updateSessionAndCache(
    issued.partitionKey,
    sessionRead.entity.value,
    sessionRead.entity.etag,
    cacheRead.entity.value,
    cacheRead.entity.etag,
    null
  );
  assert.equal(unsafeActiveUpdate.status, "malformed");
  assert.equal(fixture.table.transactionCalls, beforeUnsafeActiveUpdate);

  const oversizedEnvelope = {
    ...cacheRead.entity.value.encryptedCache!,
    ciphertext: Buffer.alloc(COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES + 64)
      .toString("base64url")
  };
  const oversizedCache = {
    ...cacheRead.entity.value,
    encryptedCache: oversizedEnvelope
  };
  assert.equal(validateCacheV2Capacity(oversizedCache), false);
  const transactionsBefore = fixture.table.transactionCalls;
  const oversizedWrite = await fixture.repository.updateSessionAndCache(
    issued.partitionKey,
    sessionRead.entity.value,
    sessionRead.entity.etag,
    oversizedCache,
    cacheRead.entity.etag,
    null
  );
  assert.equal(oversizedWrite.status, "malformed");
  assert.equal(fixture.table.transactionCalls, transactionsBefore);
  const inconsistentSession = {
    ...sessionRead.entity.value,
    canonicalStaffId: "different-synthetic-owner"
  };
  const inconsistentBundleWrite = await fixture.repository.updateSessionAndCache(
    issued.partitionKey,
    inconsistentSession,
    sessionRead.entity.etag,
    cacheRead.entity.value,
    cacheRead.entity.etag,
    null
  );
  assert.equal(inconsistentBundleWrite.status, "malformed");
  assert.equal(fixture.table.transactionCalls, transactionsBefore);
  assert.equal(
    isCommunityIntelligenceCacheV2({
      ...cacheRead.entity.value,
      schemaVersion: 1
    }),
    false
  );
  assert.ok(
    JSON.stringify(cacheRead.entity.value).length <=
      COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS
  );
  console.log("V2 contract, canonical JSON, capacity and no-write rejection passed");
}

async function testAtomicIssueAndFixedEstablishmentTime(): Promise<void> {
  const rollback = createFixture();
  rollback.table.failNextTransactionAfter(2);
  const failed = await rollback.coordinator.issueSession({
    account,
    initialCachePayload: syntheticPayload("synthetic-atomic-payload")
  });
  assert.equal(failed.status, "conflict");
  assert.equal(rollback.table.rowCount, 0);

  const delayed = createFixture();
  delayed.table.afterCommit = async () => delayed.advance(31 * 60 * 1000);
  const expired = await delayed.coordinator.issueSession({
    account,
    initialCachePayload: syntheticPayload("synthetic-delayed-confirmation")
  });
  assert.equal(expired.status, "expired");
  assert.equal("credential" in expired, false);
  const credentialFromPartition = await delayed.repository.readSession(
    deriveCoordinationPartitionKey(
      deriveBrowserPossessionDigest(
        createBrowserPossessionCredential()
      )
    )
  );
  assert.equal(credentialFromPartition.status, "missing");
  assert.equal(delayed.table.rowCount, 2);
  const storedRows = delayed.table.snapshotRows();
  const sessionRow = storedRows.find(row => row.rowKey === COMMUNITY_INTELLIGENCE_COORDINATION_V2_SESSION_ROW);
  const cacheRow = storedRows.find(row => row.rowKey === COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW);
  assert.ok(sessionRow && cacheRow);
  const session = JSON.parse(String(sessionRow.sessionJson));
  const cache = JSON.parse(String(cacheRow.recordJson));
  assert.equal(session.createdAtMs, BASE_TIME);
  assert.equal(session.absoluteExpiresAtMs, BASE_TIME + COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS);
  assert.equal(session.status, "expired");
  assert.equal(cache.status, "terminal");
  assert.equal(cache.encryptedCache, null);
  console.log("Atomic initial create and immutable establishment timestamp passed");
}

async function testAcquisitionReleaseAndReclaim(): Promise<void> {
  const fixture = createFixture();
  const issued = await issue(fixture);
  const before = await fixture.repository.readCache(issued.partitionKey);
  assert.equal(before.status, "found");
  if (before.status !== "found") throw new Error("Initial cache missing");

  const firstCoordinator = fixture.coordinator;
  const secondCoordinator = fixture.createCoordinator();
  const outcomes = await Promise.all([
    firstCoordinator.acquire(issued.credential, account),
    secondCoordinator.acquire(issued.credential, account)
  ]);
  const acquired = outcomes.filter(
    (result): result is Extract<typeof result, { status: "acquired" }> =>
      result.status === "acquired"
  );
  assert.equal(acquired.length, 1);
  const winner = outcomes[0].status === "acquired"
    ? firstCoordinator
    : secondCoordinator;
  const operation = acquired[0].operation;
  assert.ok(operation);
  const currentSession = await fixture.repository.readSession(issued.partitionKey);
  const currentCache = await fixture.repository.readCache(issued.partitionKey);
  const currentReceipt = await fixture.repository.readReceipt(
    issued.partitionKey,
    operation.operationId
  );
  assert.equal(currentSession.status, "found");
  assert.equal(currentCache.status, "found");
  assert.equal(currentReceipt.status, "found");
  if (currentSession.status !== "found" ||
      currentCache.status !== "found" ||
      currentReceipt.status !== "found") {
    throw new Error("Acquired coordination bundle missing");
  }
  assert.equal(
    fixture.table.transactionActionCounts[
      fixture.table.transactionActionCounts.length - 1
    ],
    3
  );
  const beforeUnsafeLeaseUpdate = fixture.table.transactionCalls;
  const unsafeLeaseUpdate = await fixture.repository.updateSessionAndCache(
    issued.partitionKey,
    currentSession.entity.value,
    currentSession.entity.etag,
    currentCache.entity.value,
    currentCache.entity.etag,
    currentReceipt.entity.value
  );
  assert.equal(unsafeLeaseUpdate.status, "malformed");
  assert.equal(fixture.table.transactionCalls, beforeUnsafeLeaseUpdate);
  const inconsistentReceipt = {
    ...currentReceipt.entity.value,
    phase: "committed_changed" as const,
    outcomeCacheRevision: currentCache.entity.value.revision
  };
  const transactionsBeforeInvalidReceipt = fixture.table.transactionCalls;
  const invalidReceiptUpdate =
    await fixture.repository.updateSessionCacheReceipt(
      issued.partitionKey,
      currentSession.entity.value,
      currentSession.entity.etag,
      currentCache.entity.value,
      currentCache.entity.etag,
      inconsistentReceipt,
      currentReceipt.entity.etag,
      false
    );
  assert.equal(invalidReceiptUpdate.status, "malformed");
  assert.equal(
    fixture.table.transactionCalls,
    transactionsBeforeInvalidReceipt
  );
  assert.equal((await winner.acquire(issued.credential, account)).status, "conflict");

  const loaded = await winner.loadForLease(operation, issued.credential, account);
  assert.equal(loaded.status, "loaded");
  if (loaded.status !== "loaded") throw new Error("Lease-held load failed");
  assert.equal(loaded.payload.toString("utf8"), "synthetic-initial-cache-payload");
  loaded.payload.fill(0);
  assert.equal(
    (await winner.loadForLease(operation, issued.credential, account)).status,
    "conflict"
  );

  assert.equal(
    (await winner.markExternalIntent(operation, issued.credential, account)).status,
    "acquired"
  );
  const released = await winner.releaseUnchanged(
    operation,
    issued.credential,
    account,
    "known_success_unchanged"
  );
  assert.equal(released.status, "released_unchanged");
  const afterRelease = await fixture.repository.readCache(issued.partitionKey);
  assert.equal(afterRelease.status, "found");
  if (afterRelease.status !== "found") throw new Error("Released cache missing");
  assert.deepEqual(
    afterRelease.entity.value.encryptedCache,
    before.entity.value.encryptedCache
  );
  assert.equal(afterRelease.entity.value.status, "ready");

  const preparedFixture = createFixture();
  const prepared = await issue(preparedFixture);
  const oldLeaseResult = await preparedFixture.coordinator.acquire(
    prepared.credential,
    account
  );
  assert.equal(oldLeaseResult.status, "acquired");
  if (oldLeaseResult.status !== "acquired") throw new Error("Lease missing");
  preparedFixture.advance(31_000);
  const reclaimed = await preparedFixture.coordinator.acquire(
    prepared.credential,
    account
  );
  assert.equal(reclaimed.status, "acquired");
  if (reclaimed.status !== "acquired") throw new Error("Prepared lease was not reclaimed");
  assert.ok(reclaimed.operation.fence > oldLeaseResult.operation.fence);
  assert.equal(
    (await preparedFixture.coordinator.abortBeforeContact(
      reclaimed.operation,
      prepared.credential,
      account
    )).status,
    "aborted"
  );
  console.log("Single-winner acquisition, unchanged release and prepared reclaim passed");
}

async function testLeaseExpiryAndInputSnapshots(): Promise<void> {
  const beforeDecrypt = createFixture();
  const issuedBefore = await issue(beforeDecrypt);
  const acquiredBefore = await beforeDecrypt.coordinator.acquire(
    issuedBefore.credential,
    account
  );
  assert.equal(acquiredBefore.status, "acquired");
  if (acquiredBefore.status !== "acquired") throw new Error("Lease missing");
  let decryptStarted = false;
  beforeUnwrap = async () => {
    decryptStarted = true;
  };
  beforeDecrypt.advance(
    acquiredBefore.leaseExpiresAtMs - beforeDecrypt.clock.utcEpochMs
  );
  const expiredBeforeDecrypt = await beforeDecrypt.coordinator.loadForLease(
    acquiredBefore.operation,
    issuedBefore.credential,
    account
  );
  assert.equal(expiredBeforeDecrypt.status, "conflict");
  assert.equal("payload" in expiredBeforeDecrypt, false);
  assert.equal(decryptStarted, false);
  beforeUnwrap = null;

  const duringDecrypt = createFixture();
  const issuedDuring = await issue(duringDecrypt);
  const acquiredDuring = await duringDecrypt.coordinator.acquire(
    issuedDuring.credential,
    account
  );
  assert.equal(acquiredDuring.status, "acquired");
  if (acquiredDuring.status !== "acquired") throw new Error("Lease missing");
  beforeUnwrap = async () => {
    duringDecrypt.advance(
      acquiredDuring.leaseExpiresAtMs - duringDecrypt.clock.utcEpochMs
    );
  };
  const expiredAfterDecrypt = await duringDecrypt.coordinator.loadForLease(
    acquiredDuring.operation,
    issuedDuring.credential,
    account
  );
  assert.equal(expiredAfterDecrypt.status, "conflict");
  assert.equal("payload" in expiredAfterDecrypt, false);

  const snapshots = createFixture();
  const issued = await issue(snapshots);
  const acquired = await snapshots.coordinator.acquire(issued.credential, account);
  assert.equal(acquired.status, "acquired");
  if (acquired.status !== "acquired") throw new Error("Lease missing");
  const mutableAccount = { ...account };
  const mutableOperation = { ...acquired.operation };
  snapshots.setBindingHook(() => {
    mutableAccount.homeAccountId = "mutated-home-account";
    mutableOperation.fence += 1;
  });
  const loaded = await snapshots.coordinator.loadForLease(
    mutableOperation,
    issued.credential,
    mutableAccount
  );
  assert.equal(loaded.status, "loaded");
  if (loaded.status === "loaded") loaded.payload.fill(0);

  const callsBeforeMalformed = snapshots.bindingCallCount();
  const extraAccount = { ...account, extra: "not-accepted" };
  assert.equal(
    (await snapshots.coordinator.acquire(issued.credential, extraAccount))
      .status,
    "malformed"
  );
  const accessorOperation = { ...acquired.operation };
  Object.defineProperty(accessorOperation, "fence", {
    enumerable: true,
    get: () => {
      throw new Error("getter must not execute");
    }
  });
  assert.equal(
    (await snapshots.coordinator.loadForLease(
      accessorOperation,
      issued.credential,
      account
    )).status,
    "malformed"
  );
  assert.equal(snapshots.bindingCallCount(), callsBeforeMalformed);
  console.log("Lease deadlines and immutable account/operation snapshots passed");
}

async function testFinalAuthorizationDeadlineAndRevocationReconciliation(): Promise<void> {
  const saveFixture = createFixture();
  const saveSession = await issue(saveFixture);
  const saveLease = await saveFixture.coordinator.acquire(
    saveSession.credential,
    account
  );
  assert.equal(saveLease.status, "acquired");
  if (saveLease.status !== "acquired") throw new Error("Lease missing");
  assert.equal(
    (await saveFixture.coordinator.markExternalIntent(
      saveLease.operation,
      saveSession.credential,
      account
    )).status,
    "acquired"
  );
  const saveFinalBindingCall = saveFixture.bindingCallCount() + 3;
  saveFixture.setBindingHook(call => {
    if (call === saveFinalBindingCall) saveFixture.advance(30_000);
  });
  const lateSave = await saveFixture.coordinator.saveChanged(
    saveLease.operation,
    saveSession.credential,
    account,
    syntheticPayload("synthetic-final-auth-save"),
    "known_success"
  );
  assert.equal(lateSave.status, "committed_late");
  assert.equal("usable" in lateSave && lateSave.usable, false);

  const releaseFixture = createFixture();
  const releaseSession = await issue(releaseFixture);
  const releaseLease = await releaseFixture.coordinator.acquire(
    releaseSession.credential,
    account
  );
  assert.equal(releaseLease.status, "acquired");
  if (releaseLease.status !== "acquired") throw new Error("Lease missing");
  assert.equal(
    (await releaseFixture.coordinator.markExternalIntent(
      releaseLease.operation,
      releaseSession.credential,
      account
    )).status,
    "acquired"
  );
  const releaseFinalBindingCall = releaseFixture.bindingCallCount() + 2;
  releaseFixture.setBindingHook(call => {
    if (call === releaseFinalBindingCall) releaseFixture.advance(30_000);
  });
  const lateRelease = await releaseFixture.coordinator.releaseUnchanged(
    releaseLease.operation,
    releaseSession.credential,
    account,
    "known_success_unchanged"
  );
  assert.equal(lateRelease.status, "committed_late");
  assert.equal("usable" in lateRelease && lateRelease.usable, false);

  const retry = createFixture();
  const retrySession = await issue(retry);
  retry.table.failNextTransactions(1);
  assert.deepEqual(
    await retry.coordinator.revokeSession(retrySession.credential, account),
    { status: "terminalized", reason: "revoked" }
  );
  assert.equal(
    retry.table.transactionActionCounts[
      retry.table.transactionActionCounts.length - 1
    ],
    2
  );
  const callsAfterReconcile = retry.table.transactionCalls;
  assert.deepEqual(
    await retry.coordinator.revokeSession(retrySession.credential, account),
    { status: "terminalized", reason: "revoked" }
  );
  assert.equal(retry.table.transactionCalls, callsAfterReconcile);

  const bounded = createFixture();
  const boundedSession = await issue(bounded);
  const callsBeforeBoundedRetry = bounded.table.transactionCalls;
  bounded.table.failNextTransactions(3);
  assert.equal(
    (await bounded.coordinator.revokeSession(
      boundedSession.credential,
      account
    )).status,
    "unavailable"
  );
  assert.equal(
    bounded.table.transactionCalls,
    callsBeforeBoundedRetry + 3
  );
  const stillActive = await bounded.repository.readSession(
    boundedSession.partitionKey
  );
  assert.equal(stillActive.status, "found");
  if (stillActive.status === "found") {
    assert.equal(stillActive.entity.value.status, "active");
  }
  console.log("Final authorization freshness and bounded idempotent revocation passed");
}

async function testConcurrentRefreshDuringDecrypt(): Promise<void> {
  const fixture = createFixture();
  const issued = await issue(fixture);
  const operationResult = await fixture.coordinator.acquire(
    issued.credential,
    account
  );
  assert.equal(operationResult.status, "acquired");
  if (operationResult.status !== "acquired") throw new Error("Lease missing");
  const concurrentCoordinator = fixture.createCoordinator();
  let concurrentSaveStatus = "";
  beforeUnwrap = async () => {
    const intent = await concurrentCoordinator.markExternalIntent(
      operationResult.operation,
      issued.credential,
      account
    );
    assert.equal(intent.status, "acquired");
    const saved = await concurrentCoordinator.saveChanged(
      operationResult.operation,
      issued.credential,
      account,
      syntheticPayload("synthetic-concurrent-refresh"),
      "known_success"
    );
    concurrentSaveStatus = saved.status;
  };

  const staleLoad = await fixture.coordinator.loadForLease(
    operationResult.operation,
    issued.credential,
    account
  );
  assert.equal(concurrentSaveStatus, "committed");
  assert.equal(staleLoad.status, "conflict");
  assert.equal("payload" in staleLoad, false);

  const unverifiable = await fixture.coordinator.reconcileUnknownExternalOutcome(
    operationResult.operation,
    issued.credential,
    account
  );
  assert.equal(unverifiable.status, "committed_late");
  assert.equal(
    "usable" in unverifiable && unverifiable.usable,
    false
  );

  const late = await concurrentCoordinator.reconcileUnknownExternalOutcome(
    operationResult.operation,
    issued.credential,
    account
  );
  assert.equal(late.status, "committed");
  if (late.status !== "committed") {
    throw new Error("Exact committed receipt was not reconciled");
  }
  assert.equal(late.usable, true);
  const next = await fixture.createCoordinator().acquire(
    issued.credential,
    account
  );
  assert.equal(next.status, "acquired");
  if (next.status !== "acquired") throw new Error("Next synthetic acquire failed");
  const priorCommit = await fixture.coordinator.reconcileUnknownExternalOutcome(
    operationResult.operation,
    issued.credential,
    account
  );
  assert.equal(priorCommit.status, "committed_late");
  assert.equal("usable" in priorCommit && priorCommit.usable, false);
  await fixture.createCoordinator().abortBeforeContact(
    next.operation,
    issued.credential,
    account
  );
  console.log("Concurrent commit during decrypt and late-success non-use passed");
}

async function testExpiredMonotonicBudgetCannotRestoreUsability(): Promise<void> {
  const fixture = createFixture();
  const issued = await issue(fixture);
  const acquired = await fixture.coordinator.acquire(issued.credential, account);
  assert.equal(acquired.status, "acquired");
  if (acquired.status !== "acquired") throw new Error("Lease missing");
  assert.equal(
    (await fixture.coordinator.markExternalIntent(
      acquired.operation,
      issued.credential,
      account
    )).status,
    "acquired"
  );
  const committed = await fixture.coordinator.saveChanged(
    acquired.operation,
    issued.credential,
    account,
    syntheticPayload("synthetic-expired-budget-result"),
    "known_success"
  );
  assert.equal(committed.status, "committed");
  fixture.advance(COMMUNITY_INTELLIGENCE_V2_MAX_EXTERNAL_MS + 1);
  const reconciled = await fixture.coordinator.reconcileUnknownExternalOutcome(
    acquired.operation,
    issued.credential,
    account
  );
  assert.equal(reconciled.status, "committed_late");
  assert.equal("usable" in reconciled && reconciled.usable, false);
  console.log("Expired monotonic execution budget cannot restore result usability");
}

async function testIdentityRevocationAndIndeterminateOutcome(): Promise<void> {
  const reassignment = createFixture();
  const issued = await issue(reassignment);
  const acquired = await reassignment.coordinator.acquire(issued.credential, account);
  assert.equal(acquired.status, "acquired");
  if (acquired.status !== "acquired") throw new Error("Lease missing");
  beforeUnwrap = async () => {
    reassignment.setBinding({
      status: "authorized",
      ...identity,
      canonicalStaffId: "different-synthetic-pastor",
      active: true,
      role: "pastor"
    });
  };
  const reassignedLoad = await reassignment.coordinator.loadForLease(
    acquired.operation,
    issued.credential,
    account
  );
  assert.equal(reassignedLoad.status, "reauth_required");
  assert.equal("payload" in reassignedLoad, false);
  const invalidated = await reassignment.repository.readCache(issued.partitionKey);
  assert.equal(invalidated.status, "found");
  if (invalidated.status !== "found") throw new Error("Terminal cache missing");
  assert.equal(invalidated.entity.value.status, "terminal");
  assert.equal(invalidated.entity.value.encryptedCache, null);

  const revoked = createFixture();
  const revokedSession = await issue(revoked);
  const lease = await revoked.coordinator.acquire(revokedSession.credential, account);
  assert.equal(lease.status, "acquired");
  if (lease.status !== "acquired") throw new Error("Lease missing");
  assert.equal(
    (await revoked.coordinator.markExternalIntent(
      lease.operation,
      revokedSession.credential,
      account
    )).status,
    "acquired"
  );
  assert.equal(
    (await revoked.coordinator.revokeSession(
      revokedSession.credential,
      account
    )).status,
    "terminalized"
  );
  const staleSave = await revoked.coordinator.saveChanged(
    lease.operation,
    revokedSession.credential,
    account,
    syntheticPayload("stale-synthetic-result"),
    "known_success"
  );
  assert.equal(staleSave.status, "revoked");
  const terminalCache = await revoked.repository.readCache(revokedSession.partitionKey);
  assert.equal(terminalCache.status, "found");
  if (terminalCache.status !== "found") throw new Error("Revoked cache missing");
  assert.equal(terminalCache.entity.value.encryptedCache, null);

  const unknown = createFixture();
  const unknownSession = await issue(unknown);
  const unknownLease = await unknown.coordinator.acquire(
    unknownSession.credential,
    account
  );
  assert.equal(unknownLease.status, "acquired");
  if (unknownLease.status !== "acquired") throw new Error("Lease missing");
  assert.equal(
    (await unknown.coordinator.markExternalIntent(
      unknownLease.operation,
      unknownSession.credential,
      account
    )).status,
    "acquired"
  );
  assert.equal(
    (await unknown.coordinator.reconcileUnknownExternalOutcome(
      unknownLease.operation,
      unknownSession.credential,
      account
    )).status,
    "terminalized"
  );
  const unknownCache = await unknown.repository.readCache(unknownSession.partitionKey);
  assert.equal(unknownCache.status, "found");
  if (unknownCache.status !== "found") throw new Error("Unknown cache missing");
  assert.equal(unknownCache.entity.value.encryptedCache, null);
  console.log("Canonical reassignment, revoke-vs-stale-save and indeterminate outcome passed");
}

async function testOversizeAndMalformedRowsDoNotWrite(): Promise<void> {
  const fixture = createFixture();
  const oversized = Buffer.alloc(COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES + 1);
  const callsBefore = fixture.table.transactionCalls;
  const rejected = await fixture.coordinator.issueSession({
    account,
    initialCachePayload: oversized
  });
  assert.equal(rejected.status, "malformed");
  assert.equal(fixture.table.transactionCalls, callsBefore);
  assert.equal(fixture.table.rowCount, 0);

  fixture.setBinding({
    status: "authorized",
    ...identity,
    active: true,
    role: "staff"
  });
  const roleDenied = await fixture.coordinator.issueSession({
    account,
    initialCachePayload: syntheticPayload("synthetic-role-denied")
  });
  assert.equal(roleDenied.status, "denied");
  assert.equal(fixture.table.transactionCalls, callsBefore);
  fixture.setBinding({
    status: "authorized",
    ...identity,
    active: true,
    role: "pastor"
  });

  const issued = await issue(fixture);
  await fixture.table.inject(issued.partitionKey, "session", {
    sessionJson: "{}",
    unexpected: "synthetic-extra-property"
  });
  assert.equal(
    (await fixture.repository.readSession(issued.partitionKey)).status,
    "malformed"
  );
  await fixture.table.inject(issued.partitionKey, "session", {
    sessionJson: '{"schemaVersion":2,"schemaVersion":2}'
  });
  const sessionRead = await fixture.repository.readSession(issued.partitionKey);
  assert.equal(sessionRead.status, "malformed");
  assert.equal(isCoordinationPartitionKey("ci2_not-a-digest"), false);
  console.log("Oversized payload and malformed partition rejection passed");
}

async function main(): Promise<void> {
  await testContractsAndCapacity();
  await testAtomicIssueAndFixedEstablishmentTime();
  await testAcquisitionReleaseAndReclaim();
  await testLeaseExpiryAndInputSnapshots();
  await testFinalAuthorizationDeadlineAndRevocationReconciliation();
  await testConcurrentRefreshDuringDecrypt();
  await testExpiredMonotonicBudgetCannotRestoreUsability();
  await testIdentityRevocationAndIndeterminateOutcome();
  await testOversizeAndMalformedRowsDoNotWrite();
  console.log("communityIntelligenceSessionCacheCoordinationV2 synthetic tests passed");
}

main().catch((error: unknown) => {
  console.error("V2 session/cache coordination tests failed");
  console.error(error);
  process.exitCode = 1;
});
