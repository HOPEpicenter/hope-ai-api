import assert from "node:assert/strict";

import {
  COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS,
  COMMUNITY_INTELLIGENCE_IDLE_EXPIRATION_MS
} from "../../src/contracts/oauthAuthoritativeSession.v1";

import {
  CommunityIntelligenceSessionRepository,
  COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
  type CommunityIntelligenceSessionEntity,
  type CommunityIntelligenceSessionTablePort,
  type CommunityIntelligenceSessionWriteEntity
} from "../../src/repositories/communityIntelligenceSessionRepository";

import {
  touchCommunityIntelligenceSession
} from "../../src/services/authorization/touchCommunityIntelligenceSession";

import {
  revokeCommunityIntelligenceSession
} from "../../src/services/authorization/revokeCommunityIntelligenceSession";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const identity = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  entraObjectId: "22222222-2222-4222-8222-222222222222",
  canonicalStaffId: "canonical-synthetic-pastor"
};

class InMemoryTable implements CommunityIntelligenceSessionTablePort {
  readonly entities = new Map<string, CommunityIntelligenceSessionEntity>();
  private etagRevision = 0;
  updateCalls = 0;
  failReads = false;
  failWrites = false;
  nextUpdateStatus: number | null = null;
  beforeGetEntity: (() => Promise<void>) | null = null;

  async getEntity(
    partitionKey: string,
    rowKey: string
  ): Promise<CommunityIntelligenceSessionEntity> {
    const beforeRead = this.beforeGetEntity;
    this.beforeGetEntity = null;
    await beforeRead?.();
    if (this.failReads) throw Object.assign(new Error("unavailable"), { statusCode: 503 });
    const entity = this.entities.get(`${partitionKey}/${rowKey}`);
    if (!entity) throw Object.assign(new Error("missing"), { statusCode: 404 });
    return { ...entity };
  }

  async createEntity(
    entity: CommunityIntelligenceSessionWriteEntity
  ): Promise<unknown> {
    if (this.failWrites) throw Object.assign(new Error("unavailable"), { statusCode: 503 });
    const key = `${entity.partitionKey}/${entity.rowKey}`;
    if (this.entities.has(key)) throw Object.assign(new Error("conflict"), { statusCode: 409 });
    this.etagRevision += 1;
    this.entities.set(key, {
      ...entity,
      etag: `"${this.etagRevision}"`
    });
    return {};
  }

  async updateEntity(
    entity: CommunityIntelligenceSessionWriteEntity,
    _mode: "Replace",
    options: { etag: string }
  ): Promise<unknown> {
    this.updateCalls += 1;
    if (this.nextUpdateStatus !== null) {
      const status = this.nextUpdateStatus;
      this.nextUpdateStatus = null;
      throw Object.assign(new Error("injected update failure"), {
        statusCode: status
      });
    }
    if (this.failWrites) throw Object.assign(new Error("unavailable"), { statusCode: 503 });
    const key = `${entity.partitionKey}/${entity.rowKey}`;
    const existing = this.entities.get(key);
    if (!existing) throw Object.assign(new Error("missing"), { statusCode: 404 });
    if (existing.etag !== options.etag) {
      throw Object.assign(new Error("conflict"), { statusCode: 412 });
    }
    this.etagRevision += 1;
    this.entities.set(key, {
      ...entity,
      etag: `"${this.etagRevision}"`
    });
    return {};
  }
}

type SessionOperation = "resolve" | "touch" | "revoke";

async function invokeSessionOperation(
  operation: SessionOperation,
  repository: CommunityIntelligenceSessionRepository,
  sessionId: string,
  callerIdentity: typeof identity
): Promise<{ status: string }> {
  if (operation === "resolve") {
    return repository.resolve(sessionId, callerIdentity);
  }
  if (operation === "touch") {
    return repository.touch(sessionId, callerIdentity, 0);
  }
  return repository.revoke(sessionId, callerIdentity, 0);
}

function blockNextRead(table: InMemoryTable): {
  started: Promise<void>;
  release: () => void;
} {
  let signalStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => {
    signalStarted = resolve;
  });
  const blocked = new Promise<void>(resolve => {
    release = resolve;
  });
  table.beforeGetEntity = async () => {
    signalStarted();
    await blocked;
  };
  return { started, release };
}

async function run(): Promise<void> {
  const table = new InMemoryTable();
  let now = NOW;
  const repository = new CommunityIntelligenceSessionRepository(
    table,
    () => now
  );

  const created = await repository.create(identity);
  assert.equal(created.status, "created");
  if (created.status !== "created") throw new Error("Session creation failed");

  assert.match(created.session.sessionBindingId, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(created.session.purpose, "community-intelligence");
  assert.equal(created.session.revision, 0);
  assert.equal(
    Date.parse(created.session.absoluteExpiresAt) -
      Date.parse(created.session.createdAt),
    COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
  );
  assert.equal(
    Date.parse(created.session.idleExpiresAt) -
      Date.parse(created.session.lastActivityAt),
    COMMUNITY_INTELLIGENCE_IDLE_EXPIRATION_MS
  );

  const sessionId = created.session.sessionBindingId;
  const initialEntity = await table.getEntity(
    COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
    sessionId
  );

  const resolved = await repository.resolve(sessionId, identity);
  assert.equal(resolved.status, "active");

  now = NOW + 20 * 60 * 1000;
  const touched = await touchCommunityIntelligenceSession(
    repository,
    sessionId,
    identity,
    0
  );
  assert.deepEqual(touched, { touched: true, revision: 1 });

  const touchedRecord = await repository.resolve(sessionId, identity);
  assert.equal(touchedRecord.status, "active");
  const updatedEntity = await table.getEntity(
    COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
    sessionId
  );
  assert.notEqual(
    updatedEntity.etag,
    initialEntity.etag,
    "Every successful replacement must receive a distinct ETag"
  );
  if (touchedRecord.status !== "active") throw new Error("Expected active session");
  assert.equal(
    Date.parse(touchedRecord.session.absoluteExpiresAt) -
      Date.parse(touchedRecord.session.createdAt),
    COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS,
    "Activity must not extend absolute expiry"
  );

  now = NOW + 20 * 60 * 1000;
  const mismatch = await repository.resolve(sessionId, {
    ...identity,
    canonicalStaffId: "different-synthetic-staff"
  });
  assert.equal(mismatch.status, "malformed");

  const activityExactAbsolute = NOW +
    COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS;
  now = activityExactAbsolute;
  const updatesBeforeAuthorizedExpiry = table.updateCalls;
  assert.equal(
    (await repository.resolve(sessionId, identity)).status,
    "expired"
  );
  assert.equal(table.updateCalls, updatesBeforeAuthorizedExpiry + 1);
  assert.equal(
    JSON.parse((await table.getEntity(
      COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      sessionId
    )).sessionJson).status,
    "expired",
    "Matching identity must still persist expiration"
  );

  const persistedAcrossInstances =
    new CommunityIntelligenceSessionRepository(
      table,
      () => NOW + 1
    );
  assert.equal(
    (await persistedAcrossInstances.resolve(sessionId, identity)).status,
    "expired"
  );

  const expiredIdentityTable = new InMemoryTable();
  const expiredIdentityCreated =
    await new CommunityIntelligenceSessionRepository(
      expiredIdentityTable,
      () => NOW
    ).create(identity);
  if (expiredIdentityCreated.status !== "created") {
    throw new Error("Expired identity test session creation failed");
  }
  const expiredIdentityRepository =
    new CommunityIntelligenceSessionRepository(
      expiredIdentityTable,
      () => NOW + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
    );
  const mismatchedIdentities = [
    { ...identity, tenantId: "33333333-3333-4333-8333-333333333333" },
    { ...identity, entraObjectId: "44444444-4444-4444-8444-444444444444" },
    { ...identity, canonicalStaffId: "different-synthetic-staff" }
  ];
  const identityBoundSession = expiredIdentityCreated.session.sessionBindingId;
  const recordBeforeMismatchedOperations =
    await expiredIdentityTable.getEntity(
      COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      identityBoundSession
    );

  for (const mismatchedIdentity of mismatchedIdentities) {
    assert.equal(
      (await expiredIdentityRepository.resolve(
        identityBoundSession,
        mismatchedIdentity
      )).status,
      "malformed"
    );
    assert.equal(expiredIdentityTable.updateCalls, 0);
    assert.equal(
      (await expiredIdentityRepository.touch(
        identityBoundSession,
        mismatchedIdentity,
        0
      )).status,
      "conflict"
    );
    assert.equal(expiredIdentityTable.updateCalls, 0);
    assert.equal(
      (await expiredIdentityRepository.revoke(
        identityBoundSession,
        mismatchedIdentity,
        0
      )).status,
      "conflict"
    );
    assert.equal(expiredIdentityTable.updateCalls, 0);
  }
  assert.deepEqual(
    await expiredIdentityTable.getEntity(
      COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      identityBoundSession
    ),
    recordBeforeMismatchedOperations,
    "Mismatched identities must not mutate expired authoritative sessions"
  );

  const mismatchTable = new InMemoryTable();
  const mismatchRepository =
    new CommunityIntelligenceSessionRepository(
      mismatchTable,
      () => NOW
    );
  const mismatchCreated = await mismatchRepository.create(identity);
  if (mismatchCreated.status !== "created") {
    throw new Error("Mismatch test session creation failed");
  }
  const mismatchSessionId =
    mismatchCreated.session.sessionBindingId;
  const mismatchEntity = await mismatchTable.getEntity(
    COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
    mismatchSessionId
  );
  const mismatchRecord = JSON.parse(mismatchEntity.sessionJson);
  mismatchRecord.sessionBindingId = "b".repeat(43);
  await mismatchTable.updateEntity(
    {
      partitionKey: COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      rowKey: mismatchSessionId,
      sessionJson: JSON.stringify(mismatchRecord)
    },
    "Replace",
    { etag: mismatchEntity.etag }
  );
  assert.equal(
    (await mismatchRepository.resolve(mismatchSessionId, identity)).status,
    "malformed"
  );

  const chronologyTable = new InMemoryTable();
  const chronologyRepository = new CommunityIntelligenceSessionRepository(
    chronologyTable,
    () => NOW
  );
  const chronologyCreated = await chronologyRepository.create(identity);
  if (chronologyCreated.status !== "created") {
    throw new Error("Chronology test session creation failed");
  }
  const chronologyEntity = await chronologyTable.getEntity(
    COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
    chronologyCreated.session.sessionBindingId
  );
  const chronologyRecord = JSON.parse(chronologyEntity.sessionJson);
  chronologyRecord.lastActivityAt = new Date(NOW + 1).toISOString();
  await chronologyTable.updateEntity(
    {
      partitionKey: COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      rowKey: chronologyCreated.session.sessionBindingId,
      sessionJson: JSON.stringify(chronologyRecord)
    },
    "Replace",
    { etag: chronologyEntity.etag }
  );
  assert.equal(
    (await chronologyRepository.resolve(
      chronologyCreated.session.sessionBindingId,
      identity
    )).status,
    "malformed",
    "Invalid stored chronology must not resolve as active"
  );

  const createdSecondAt = NOW;
  const backwardTable = new InMemoryTable();
  const backwardRepository =
    new CommunityIntelligenceSessionRepository(
      backwardTable,
      () => createdSecondAt
    );
  const backwardCreated = await backwardRepository.create(identity);
  if (backwardCreated.status !== "created") {
    throw new Error("Backward-clock session creation failed");
  }

  const backwardSessionId =
    backwardCreated.session.sessionBindingId;
  let backwardClock = createdSecondAt + 5 * 60 * 1000;
  const backwardClockRepository =
    new CommunityIntelligenceSessionRepository(
      backwardTable,
      () => backwardClock
    );
  const forwardTouch = await touchCommunityIntelligenceSession(
    backwardClockRepository,
    backwardSessionId,
    identity,
    0
  );
  assert.equal(forwardTouch.touched, true);

  backwardClock = createdSecondAt;
  const backwardTouch = await touchCommunityIntelligenceSession(
    backwardClockRepository,
    backwardSessionId,
    identity,
    1
  );
  assert.deepEqual(backwardTouch, {
    touched: false,
    reason: "session_conflict"
  });
  assert.equal(
    (await backwardClockRepository.resolve(backwardSessionId, identity)).status,
    "conflict",
    "Read-time clock regression must not authorize an active session"
  );

  now = NOW + 8 * 60 * 60 * 1000;
  assert.equal(
    (await repository.resolve(sessionId, identity)).status,
    "expired"
  );

  now = NOW + 1 * 60 * 1000;
  const secondTable = new InMemoryTable();
  const secondRepository = new CommunityIntelligenceSessionRepository(
    secondTable,
    () => NOW
  );
  const second = await secondRepository.create(identity);
  if (second.status !== "created") throw new Error("Second creation failed");

  const createIdentity = { ...identity };
  const createSnapshotTable = new InMemoryTable();
  const createSnapshot = await new CommunityIntelligenceSessionRepository(
    createSnapshotTable,
    () => NOW
  ).create(createIdentity, () => {
    Object.assign(createIdentity, {
      tenantId: "33333333-3333-4333-8333-333333333333",
      entraObjectId: "44444444-4444-4444-8444-444444444444",
      canonicalStaffId: "mutated-synthetic-staff"
    });
    return "a".repeat(43);
  });
  assert.equal(createSnapshot.status, "created");
  if (createSnapshot.status !== "created") {
    throw new Error("Create identity snapshot failed");
  }
  assert.equal(createSnapshot.session.tenantId, identity.tenantId);
  assert.equal(createSnapshot.session.entraObjectId, identity.entraObjectId);
  assert.equal(
    createSnapshot.session.canonicalStaffId,
    identity.canonicalStaffId
  );

  for (const operation of ["resolve", "touch", "revoke"] as const) {
    const matchingTable = new InMemoryTable();
    const matchingRepository = new CommunityIntelligenceSessionRepository(
      matchingTable,
      () => NOW
    );
    const matchingCreated = await matchingRepository.create(identity);
    if (matchingCreated.status !== "created") {
      throw new Error("Matching identity snapshot session creation failed");
    }

    const matchingCallerIdentity = { ...identity };
    const matchingReadGate = blockNextRead(matchingTable);
    const matchingOperation = invokeSessionOperation(
      operation,
      matchingRepository,
      matchingCreated.session.sessionBindingId,
      matchingCallerIdentity
    );
    await matchingReadGate.started;
    Object.assign(matchingCallerIdentity, {
      tenantId: "33333333-3333-4333-8333-333333333333",
      entraObjectId: "44444444-4444-4444-8444-444444444444",
      canonicalStaffId: "mutated-synthetic-staff"
    });
    matchingReadGate.release();
    const matchingResult = await matchingOperation;
    assert.equal(
      matchingResult.status,
      operation === "revoke" ? "revoked" : "active",
      `${operation} must authorize using the initially matching snapshot`
    );
    assert.equal(
      matchingTable.updateCalls,
      operation === "resolve" ? 0 : 1,
      `${operation} must not use the mutated caller identity`
    );

    const mismatchedTable = new InMemoryTable();
    const mismatchedCreated = await new CommunityIntelligenceSessionRepository(
      mismatchedTable,
      () => NOW
    ).create(identity);
    if (mismatchedCreated.status !== "created") {
      throw new Error("Mismatched identity snapshot session creation failed");
    }
    const expiredRepository = new CommunityIntelligenceSessionRepository(
      mismatchedTable,
      () => NOW + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
    );
    const mismatchedCallerIdentity = {
      ...identity,
      canonicalStaffId: "initially-mismatched-synthetic-staff"
    };
    const beforeMismatchedOperation = await mismatchedTable.getEntity(
      COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      mismatchedCreated.session.sessionBindingId
    );
    const mismatchedReadGate = blockNextRead(mismatchedTable);
    const mismatchedOperation = invokeSessionOperation(
      operation,
      expiredRepository,
      mismatchedCreated.session.sessionBindingId,
      mismatchedCallerIdentity
    );
    await mismatchedReadGate.started;
    Object.assign(mismatchedCallerIdentity, identity);
    mismatchedReadGate.release();
    const mismatchedResult = await mismatchedOperation;
    assert.equal(
      mismatchedResult.status,
      operation === "resolve" ? "malformed" : "conflict",
      `${operation} must retain an initially mismatched identity snapshot`
    );
    assert.equal(
      mismatchedTable.updateCalls,
      0,
      `${operation} must not mutate storage for a mismatched snapshot`
    );
    assert.deepEqual(
      await mismatchedTable.getEntity(
        COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
        mismatchedCreated.session.sessionBindingId
      ),
      beforeMismatchedOperation,
      `${operation} must not expire or otherwise mutate a mismatched session`
    );
  }

  const touchExpiryTable = new InMemoryTable();
  const touchExpiryCreated = await new CommunityIntelligenceSessionRepository(
    touchExpiryTable,
    () => NOW
  ).create(identity);
  if (touchExpiryCreated.status !== "created") {
    throw new Error("Touch-expiry session creation failed");
  }
  const touchExpiryTimes = [
    NOW + 1,
    NOW + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
  ];
  const touchExpiryRepository = new CommunityIntelligenceSessionRepository(
    touchExpiryTable,
    () => touchExpiryTimes.shift() ?? NOW
  );
  assert.deepEqual(
    await touchCommunityIntelligenceSession(
      touchExpiryRepository,
      touchExpiryCreated.session.sessionBindingId,
      identity,
      0
    ),
    { touched: false, reason: "session_expired" }
  );
  const persistedTouchExpiry = await touchExpiryTable.getEntity(
    COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
    touchExpiryCreated.session.sessionBindingId
  );
  assert.equal(JSON.parse(persistedTouchExpiry.sessionJson).status, "expired");

  const revokeExpiryTable = new InMemoryTable();
  const revokeExpiryCreated = await new CommunityIntelligenceSessionRepository(
    revokeExpiryTable,
    () => NOW
  ).create(identity);
  if (revokeExpiryCreated.status !== "created") {
    throw new Error("Revocation-expiry session creation failed");
  }
  const revokeExpiryTimes = [
    NOW + 1,
    NOW + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
  ];
  const revokeExpiryRepository = new CommunityIntelligenceSessionRepository(
    revokeExpiryTable,
    () => revokeExpiryTimes.shift() ?? NOW
  );
  assert.deepEqual(
    await revokeCommunityIntelligenceSession(
      revokeExpiryRepository,
      revokeExpiryCreated.session.sessionBindingId,
      identity,
      0
    ),
    { revoked: false, reason: "session_expired" }
  );
  const persistedRevokeExpiry = await revokeExpiryTable.getEntity(
    COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
    revokeExpiryCreated.session.sessionBindingId
  );
  assert.equal(JSON.parse(persistedRevokeExpiry.sessionJson).status, "expired");

  const touchCommitExpiryTable = new InMemoryTable();
  const touchCommitExpiryCreated =
    await new CommunityIntelligenceSessionRepository(
      touchCommitExpiryTable,
      () => NOW
    ).create(identity);
  if (touchCommitExpiryCreated.status !== "created") {
    throw new Error("Touch commit-expiry session creation failed");
  }
  const touchCommitExpiryTimes = [
    NOW + 1,
    NOW + 2,
    NOW + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
  ];
  const touchCommitExpiryRepository =
    new CommunityIntelligenceSessionRepository(
      touchCommitExpiryTable,
      () => touchCommitExpiryTimes.shift() ?? NOW
    );
  assert.deepEqual(
    await touchCommunityIntelligenceSession(
      touchCommitExpiryRepository,
      touchCommitExpiryCreated.session.sessionBindingId,
      identity,
      0
    ),
    { touched: false, reason: "session_expired" }
  );
  assert.equal(
    JSON.parse((await touchCommitExpiryTable.getEntity(
      COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      touchCommitExpiryCreated.session.sessionBindingId
    )).sessionJson).status,
    "expired"
  );

  const revokeCommitExpiryTable = new InMemoryTable();
  const revokeCommitExpiryCreated =
    await new CommunityIntelligenceSessionRepository(
      revokeCommitExpiryTable,
      () => NOW
    ).create(identity);
  if (revokeCommitExpiryCreated.status !== "created") {
    throw new Error("Revocation commit-expiry session creation failed");
  }
  const revokeCommitExpiryTimes = [
    NOW + 1,
    NOW + 2,
    NOW + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
  ];
  const revokeCommitExpiryRepository =
    new CommunityIntelligenceSessionRepository(
      revokeCommitExpiryTable,
      () => revokeCommitExpiryTimes.shift() ?? NOW
    );
  assert.deepEqual(
    await revokeCommunityIntelligenceSession(
      revokeCommitExpiryRepository,
      revokeCommitExpiryCreated.session.sessionBindingId,
      identity,
      0
    ),
    { revoked: false, reason: "session_expired" }
  );
  assert.equal(
    JSON.parse((await revokeCommitExpiryTable.getEntity(
      COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      revokeCommitExpiryCreated.session.sessionBindingId
    )).sessionJson).status,
    "expired"
  );

  const expiryFailureTable = new InMemoryTable();
  const expiryFailureCreated = await new CommunityIntelligenceSessionRepository(
    expiryFailureTable,
    () => NOW
  ).create(identity);
  if (expiryFailureCreated.status !== "created") {
    throw new Error("Expiry-failure session creation failed");
  }
  const expiryFailureRepository = new CommunityIntelligenceSessionRepository(
    expiryFailureTable,
    () => NOW + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
  );
  expiryFailureTable.nextUpdateStatus = 412;
  assert.equal(
    (await expiryFailureRepository.resolve(
      expiryFailureCreated.session.sessionBindingId,
      identity
    )).status,
    "conflict",
    "An expiration ETag conflict must fail closed"
  );
  expiryFailureTable.nextUpdateStatus = 503;
  assert.equal(
    (await expiryFailureRepository.resolve(
      expiryFailureCreated.session.sessionBindingId,
      identity
    )).status,
    "unavailable",
    "Unavailable expiration persistence must fail closed"
  );
  assert.equal(
    (await expiryFailureRepository.resolve(
      expiryFailureCreated.session.sessionBindingId,
      identity
    )).status,
    "expired"
  );

  const revoke = await revokeCommunityIntelligenceSession(
    secondRepository,
    second.session.sessionBindingId,
    identity,
    0
  );
  assert.deepEqual(revoke, { revoked: true, revision: 1 });

  const staleTouch = await touchCommunityIntelligenceSession(
    secondRepository,
    second.session.sessionBindingId,
    identity,
    0
  );
  assert.deepEqual(staleTouch, {
    touched: false,
    reason: "session_revoked"
  });

  table.failReads = true;
  assert.equal(
    (await repository.resolve("b".repeat(43), identity)).status,
    "unavailable"
  );

  table.failWrites = true;
  assert.equal(
    (await repository.create(identity)).status,
    "unavailable"
  );

  console.log(
    "communityIntelligenceSessionRepository synthetic tests passed"
  );
}

run().catch(() => {
  console.error("Community Intelligence session repository tests failed");
  process.exitCode = 1;
});
