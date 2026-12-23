import assert from "node:assert/strict";

import {
  COMMUNITY_INTELLIGENCE_SESSION_V2_PURPOSE,
  COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS,
  COMMUNITY_INTELLIGENCE_V2_IDLE_MS,
  createBrowserPossessionCredential,
  createCoordinationUuid,
  createInternalSessionBindingId,
  deriveBrowserPossessionDigest,
  deriveCoordinationPartitionKey,
  type CommunityIntelligenceSessionV2,
  type CoordinationPartitionKey
} from "../../src/contracts/communityIntelligenceSessionCacheCoordination.v2";
import {
  issueCommunityIntelligenceCsrfProofV1,
  revokeCommunityIntelligenceCsrfProofV1,
  verifyCommunityIntelligenceCsrfProofV1,
  type CommunityIntelligenceCsrfEvidenceV1,
  type CommunityIntelligenceCsrfEvidenceV1ReadResult,
  type CommunityIntelligenceCsrfEvidenceV1Store,
  type CommunityIntelligenceCsrfEvidenceV1WriteResult,
  type CommunityIntelligenceCsrfProofIssueResult,
  type TrustedCsrfClockV1
} from "../../src/contracts/communityIntelligenceCsrfEvidence.v1";

const NOW = Date.parse("2026-01-01T12:05:00.000Z");
type ReadHook = (store: SyntheticCsrfEvidenceStore) => void | Promise<void>;
type WriteFailure =
  Exclude<CommunityIntelligenceCsrfEvidenceV1WriteResult["status"], "written">;

interface SyntheticState {
  session: CommunityIntelligenceSessionV2;
  evidence: unknown | null;
}

function syntheticSession(
  overrides: Partial<CommunityIntelligenceSessionV2> = {}
): CommunityIntelligenceSessionV2 {
  const credential = createBrowserPossessionCredential();
  const createdAtMs = NOW - 5 * 60_000;
  const absoluteExpiresAtMs =
    createdAtMs + COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS;
  const lastActivityAtMs = overrides.lastActivityAtMs ?? createdAtMs;
  return {
    schemaVersion: 2,
    purpose: COMMUNITY_INTELLIGENCE_SESSION_V2_PURPOSE,
    sessionBindingId: createInternalSessionBindingId(),
    possessionDigest: deriveBrowserPossessionDigest(credential),
    cacheId: createCoordinationUuid(),
    tenantId: "11111111-1111-4111-8111-111111111111",
    entraObjectId: "22222222-2222-4222-8222-222222222222",
    canonicalStaffId: "synthetic-pastor",
    msalHomeAccountId: "synthetic-home-account",
    status: "active",
    createdAtMs,
    lastActivityAtMs,
    idleExpiresAtMs: Math.min(
      lastActivityAtMs + COMMUNITY_INTELLIGENCE_V2_IDLE_MS,
      absoluteExpiresAtMs
    ),
    absoluteExpiresAtMs,
    terminalAtMs: null,
    revokedAtMs: null,
    revision: 0,
    epoch: 1,
    ...overrides
  };
}

function partitionFor(
  session: CommunityIntelligenceSessionV2
): CoordinationPartitionKey {
  return deriveCoordinationPartitionKey(session.possessionDigest);
}

function activeStore(
  session: CommunityIntelligenceSessionV2
): SyntheticCsrfEvidenceStore {
  const store = new SyntheticCsrfEvidenceStore();
  store.seed(session);
  return store;
}

function fixedClock(value: number): TrustedCsrfClockV1 {
  return () => value;
}

function sequencedClock(...values: number[]): TrustedCsrfClockV1 {
  let index = 0;
  return () => values[Math.min(index++, values.length - 1)];
}

function copyEvidence(value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  return { ...value };
}

function sameExpectedSession(
  left: CommunityIntelligenceSessionV2,
  right: CommunityIntelligenceSessionV2
): boolean {
  return left.sessionBindingId === right.sessionBindingId &&
    left.possessionDigest === right.possessionDigest &&
    left.cacheId === right.cacheId &&
    left.tenantId === right.tenantId &&
    left.entraObjectId === right.entraObjectId &&
    left.canonicalStaffId === right.canonicalStaffId &&
    left.msalHomeAccountId === right.msalHomeAccountId &&
    left.status === right.status &&
    left.createdAtMs === right.createdAtMs &&
    left.lastActivityAtMs === right.lastActivityAtMs &&
    left.idleExpiresAtMs === right.idleExpiresAtMs &&
    left.absoluteExpiresAtMs === right.absoluteExpiresAtMs &&
    left.terminalAtMs === right.terminalAtMs &&
    left.revokedAtMs === right.revokedAtMs &&
    left.revision === right.revision &&
    left.epoch === right.epoch;
}

class SyntheticCsrfEvidenceStore
implements CommunityIntelligenceCsrfEvidenceV1Store {
  private readonly states = new Map<string, SyntheticState>();
  readCount = 0;
  throwOnReadNumber: number | null = null;
  readFailure: "malformed" | "unavailable" | null = null;
  writeFailure: WriteFailure | null = null;
  commitIndeterminate = false;
  throwBeforeWrite = false;
  throwAfterWrite = false;
  afterNextRead: ReadHook | null = null;
  beforeNextWrite: ReadHook | null = null;
  afterNextWrite: ReadHook | null = null;

  seed(session: CommunityIntelligenceSessionV2): void {
    this.states.set(partitionFor(session), { session, evidence: null });
  }

  storedEvidence(session: CommunityIntelligenceSessionV2): unknown {
    return this.states.get(partitionFor(session))?.evidence;
  }

  replaceSession(session: CommunityIntelligenceSessionV2): void {
    const state = this.states.get(partitionFor(session));
    if (!state) throw new Error("Missing synthetic session");
    state.session = session;
  }

  replaceEvidence(
    session: CommunityIntelligenceSessionV2,
    evidence: unknown
  ): void {
    const state = this.states.get(partitionFor(session));
    if (!state) throw new Error("Missing synthetic session");
    state.evidence = copyEvidence(evidence);
  }

  async readCurrent(
    partitionKey: CoordinationPartitionKey
  ): Promise<CommunityIntelligenceCsrfEvidenceV1ReadResult> {
    this.readCount += 1;
    if (this.throwOnReadNumber === this.readCount) {
      throw new Error("Synthetic read failure");
    }
    if (this.readFailure) {
      const status = this.readFailure;
      this.readFailure = null;
      return { status };
    }

    const state = this.states.get(partitionKey);
    if (!state) return { status: "missing" };
    const snapshot: CommunityIntelligenceCsrfEvidenceV1ReadResult = {
      status: "found",
      session: { ...state.session },
      record: copyEvidence(state.evidence)
    };
    const hook = this.afterNextRead;
    this.afterNextRead = null;
    if (hook) await hook(this);
    return snapshot;
  }

  async compareAndSet(
    partitionKey: CoordinationPartitionKey,
    expectedSession: CommunityIntelligenceSessionV2,
    expectedEvidenceRevision: number | null,
    record: CommunityIntelligenceCsrfEvidenceV1
  ): Promise<CommunityIntelligenceCsrfEvidenceV1WriteResult> {
    if (this.throwBeforeWrite) {
      this.throwBeforeWrite = false;
      throw new Error("Synthetic pre-write failure");
    }
    const beforeWrite = this.beforeNextWrite;
    this.beforeNextWrite = null;
    if (beforeWrite) await beforeWrite(this);

    const state = this.states.get(partitionKey);
    if (
      !state ||
      state.session.status !== "active" ||
      !sameExpectedSession(state.session, expectedSession)
    ) {
      return { status: "session_changed" };
    }

    const storedEvidence = recordObject(state.evidence);
    const actualRevision = typeof storedEvidence?.revision === "number"
      ? storedEvidence.revision
      : null;
    if (actualRevision !== expectedEvidenceRevision) {
      return { status: "conflict" };
    }

    if (this.writeFailure) {
      const status = this.writeFailure;
      this.writeFailure = null;
      if (status === "indeterminate" && this.commitIndeterminate) {
        state.evidence = { ...record };
      }
      return { status };
    }

    state.evidence = { ...record };
    if (this.throwAfterWrite) {
      this.throwAfterWrite = false;
      throw new Error("Synthetic post-write failure");
    }
    const afterWrite = this.afterNextWrite;
    this.afterNextWrite = null;
    if (afterWrite) await afterWrite(this);
    return { status: "written" };
  }
}

function requireIssued(
  result: CommunityIntelligenceCsrfProofIssueResult
): Extract<CommunityIntelligenceCsrfProofIssueResult, { status: "issued" }> {
  if (result.status !== "issued") {
    throw new Error(`Synthetic CSRF proof issuance failed: ${result.status}`);
  }
  return result;
}

function recordObject(value: unknown): Record<string, unknown> | null {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return null;
  }
  return Object.fromEntries<unknown>(Object.entries(value));
}

async function main(): Promise<void> {
  const session = syntheticSession();
  const partitionKey = partitionFor(session);
  const store = activeStore(session);
  const issued = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      store,
      partitionKey,
      fixedClock(NOW)
    )
  );
  assert.equal(issued.proof.length, 43);
  assert.equal(store.readCount, 2);
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      store,
      partitionKey,
      issued.proof,
      fixedClock(NOW)
    ),
    true
  );
  const exactSessionExpiry = Math.min(
    session.idleExpiresAtMs,
    session.absoluteExpiresAtMs
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      store,
      partitionKey,
      issued.proof,
      fixedClock(exactSessionExpiry)
    ),
    false
  );

  const storedEvidence = recordObject(store.storedEvidence(session));
  assert.ok(storedEvidence);
  assert.equal("proof" in storedEvidence, false);
  assert.equal(typeof storedEvidence.proofDigest, "string");
  if (typeof storedEvidence.proofDigest !== "string") {
    throw new Error("Synthetic evidence digest must be a string");
  }
  assert.equal(storedEvidence.proofDigest.length, 64);

  const futureActivitySession = syntheticSession({
    lastActivityAtMs: NOW + 1_000
  });
  const futureActivityStore = activeStore(futureActivitySession);
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      futureActivityStore,
      partitionFor(futureActivitySession),
      fixedClock(NOW)
    )).status,
    "session_denied"
  );
  assert.equal(futureActivityStore.storedEvidence(futureActivitySession), null);

  const activityStore = activeStore(session);
  const issuedBeforeActivity = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      activityStore,
      partitionKey,
      fixedClock(NOW - 180_000)
    )
  );
  const updatedActivitySession: CommunityIntelligenceSessionV2 = {
    ...session,
    lastActivityAtMs: Date.parse("2026-01-01T12:04:00.000Z"),
    idleExpiresAtMs:
      Date.parse("2026-01-01T12:04:00.000Z") +
      COMMUNITY_INTELLIGENCE_V2_IDLE_MS,
    revision: session.revision + 1
  };
  activityStore.replaceSession(updatedActivitySession);
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      activityStore,
      partitionKey,
      issuedBeforeActivity.proof,
      fixedClock(updatedActivitySession.lastActivityAtMs - 1)
    ),
    false
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      activityStore,
      partitionKey,
      issuedBeforeActivity.proof,
      fixedClock(updatedActivitySession.lastActivityAtMs)
    ),
    true
  );
  assert.ok(
    updatedActivitySession.idleExpiresAtMs >
      issuedBeforeActivity.expiresAtMs
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      activityStore,
      partitionKey,
      issuedBeforeActivity.proof,
      fixedClock(issuedBeforeActivity.expiresAtMs - 1)
    ),
    true
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      activityStore,
      partitionKey,
      issuedBeforeActivity.proof,
      fixedClock(issuedBeforeActivity.expiresAtMs)
    ),
    false
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      activityStore,
      partitionKey,
      issuedBeforeActivity.proof,
      sequencedClock(
        updatedActivitySession.lastActivityAtMs,
        updatedActivitySession.lastActivityAtMs,
        issuedBeforeActivity.expiresAtMs - 1,
        issuedBeforeActivity.expiresAtMs
      )
    ),
    false
  );

  const futureProofStore = activeStore(session);
  const proofIssuedAt = NOW + 10 * 60_000;
  const proofIssuedLater = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      futureProofStore,
      partitionKey,
      fixedClock(proofIssuedAt)
    )
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      futureProofStore,
      partitionKey,
      proofIssuedLater.proof,
      fixedClock(proofIssuedAt - 1)
    ),
    false
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      futureProofStore,
      partitionKey,
      proofIssuedLater.proof,
      fixedClock(proofIssuedAt)
    ),
    true
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      futureProofStore,
      partitionKey,
      proofIssuedLater.proof,
      fixedClock(proofIssuedAt + 1)
    ),
    true
  );

  const replacementStore = activeStore(session);
  const firstProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      replacementStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  const firstRecord = recordObject(replacementStore.storedEvidence(session));
  assert.ok(firstRecord);
  const replacementProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      replacementStore,
      partitionKey,
      fixedClock(NOW + 1_000)
    )
  );
  assert.equal(
    recordObject(replacementStore.storedEvidence(session))?.revision,
    Number(firstRecord.revision) + 1
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      replacementStore,
      partitionKey,
      firstProof.proof,
      fixedClock(NOW + 1_000)
    ),
    false
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      replacementStore,
      partitionKey,
      replacementProof.proof,
      fixedClock(NOW + 1_000)
    ),
    true
  );

  const backwardReplacementStore = activeStore(session);
  requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      backwardReplacementStore,
      partitionKey,
      fixedClock(NOW + 1_000)
    )
  );
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      backwardReplacementStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "session_denied"
  );
  assert.equal(
    recordObject(backwardReplacementStore.storedEvidence(session))?.revision,
    0
  );

  const boundaryClockStore = activeStore(session);
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      boundaryClockStore,
      partitionKey,
      sequencedClock(NOW, NOW, NOW + 1, NOW)
    )).status,
    "session_denied"
  );
  assert.equal(boundaryClockStore.storedEvidence(session), null);

  const backwardsVerifyStore = activeStore(session);
  const backwardsVerifyProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      backwardsVerifyStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      backwardsVerifyStore,
      partitionKey,
      backwardsVerifyProof.proof,
      sequencedClock(NOW, NOW, NOW, NOW - 1)
    ),
    false
  );

  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      store,
      partitionKey,
      null,
      fixedClock(NOW)
    ),
    false
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      store,
      partitionKey,
      "malformed",
      fixedClock(NOW)
    ),
    false
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      store,
      partitionKey,
      Buffer.alloc(32, 9).toString("base64url"),
      fixedClock(NOW)
    ),
    false
  );

  const bindingMismatchStore = activeStore(session);
  const bindingProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      bindingMismatchStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  bindingMismatchStore.replaceSession({
    ...session,
    sessionBindingId: createInternalSessionBindingId(),
    revision: session.revision + 1
  });
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      bindingMismatchStore,
      partitionKey,
      bindingProof.proof,
      fixedClock(NOW)
    ),
    false
  );

  const epochMismatchStore = activeStore(session);
  const epochProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      epochMismatchStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  epochMismatchStore.replaceSession({
    ...session,
    epoch: session.epoch + 1,
    revision: session.revision + 1
  });
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      epochMismatchStore,
      partitionKey,
      epochProof.proof,
      fixedClock(NOW)
    ),
    false
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      new SyntheticCsrfEvidenceStore(),
      partitionKey,
      issued.proof,
      fixedClock(NOW)
    ),
    false
  );

  const malformedEvidenceStore = activeStore(session);
  const malformedEvidenceProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      malformedEvidenceStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  const validEvidence = malformedEvidenceStore.storedEvidence(session);
  const validEvidenceObject = recordObject(validEvidence);
  assert.ok(validEvidenceObject);
  malformedEvidenceStore.replaceEvidence(session, {
    ...validEvidenceObject,
    proofDigest: "malformed"
  });
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      malformedEvidenceStore,
      partitionKey,
      malformedEvidenceProof.proof,
      fixedClock(NOW)
    ),
    false
  );
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      malformedEvidenceStore,
      partitionKey,
      fixedClock(NOW + 1_000)
    )).status,
    "malformed"
  );

  const unavailableStore = activeStore(session);
  unavailableStore.readFailure = "unavailable";
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      unavailableStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "unavailable"
  );

  const malformedStore = activeStore(session);
  malformedStore.readFailure = "malformed";
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      malformedStore,
      partitionKey,
      issued.proof,
      fixedClock(NOW)
    ),
    false
  );

  const readExceptionStore = activeStore(session);
  readExceptionStore.throwOnReadNumber = 1;
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      readExceptionStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "unavailable"
  );
  const verificationReadExceptionStore = activeStore(session);
  const readExceptionProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      verificationReadExceptionStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  verificationReadExceptionStore.throwOnReadNumber =
    verificationReadExceptionStore.readCount + 1;
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      verificationReadExceptionStore,
      partitionKey,
      readExceptionProof.proof,
      fixedClock(NOW)
    ),
    false
  );

  const conflictStore = activeStore(session);
  conflictStore.writeFailure = "conflict";
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      conflictStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "conflict"
  );
  assert.equal(conflictStore.storedEvidence(session), null);
  for (const failure of ["malformed", "unavailable"] as const) {
    const failedWriteStore = activeStore(session);
    failedWriteStore.writeFailure = failure;
    assert.equal(
      (await issueCommunityIntelligenceCsrfProofV1(
        failedWriteStore,
        partitionKey,
        fixedClock(NOW)
      )).status,
      failure
    );
    assert.equal(failedWriteStore.storedEvidence(session), null);
  }

  const indeterminateStore = activeStore(session);
  indeterminateStore.writeFailure = "indeterminate";
  indeterminateStore.commitIndeterminate = true;
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      indeterminateStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "indeterminate"
  );
  assert.notEqual(indeterminateStore.storedEvidence(session), null);

  const preWriteExceptionStore = activeStore(session);
  preWriteExceptionStore.throwBeforeWrite = true;
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      preWriteExceptionStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "indeterminate"
  );
  assert.equal(preWriteExceptionStore.storedEvidence(session), null);

  const postWriteExceptionStore = activeStore(session);
  postWriteExceptionStore.throwAfterWrite = true;
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      postWriteExceptionStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "indeterminate"
  );

  const confirmationExceptionStore = activeStore(session);
  confirmationExceptionStore.throwOnReadNumber = 2;
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      confirmationExceptionStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "indeterminate"
  );

  const lateCommitStore = activeStore(session);
  lateCommitStore.afterNextWrite = currentStore => {
    const stored = recordObject(currentStore.storedEvidence(session));
    if (!stored) throw new Error("Missing synthetic committed evidence");
    currentStore.replaceEvidence(session, {
      ...stored,
      proofDigest: "0".repeat(64),
      revision: Number(stored.revision) + 1
    });
  };
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      lateCommitStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "indeterminate"
  );

  const concurrentStore = activeStore(session);
  const concurrentResults = await Promise.all([
    issueCommunityIntelligenceCsrfProofV1(
      concurrentStore,
      partitionKey,
      fixedClock(NOW)
    ),
    issueCommunityIntelligenceCsrfProofV1(
      concurrentStore,
      partitionKey,
      fixedClock(NOW)
    )
  ]);
  assert.deepEqual(
    concurrentResults.map(result => result.status).sort(),
    ["conflict", "issued"]
  );
  const concurrentWinner = concurrentResults.find(
    result => result.status === "issued"
  );
  const concurrentLoser = concurrentResults.find(
    result => result.status !== "issued"
  );
  if (concurrentWinner?.status !== "issued") {
    throw new Error("A concurrent synthetic issuance must win");
  }
  assert.ok(concurrentLoser);
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      concurrentStore,
      partitionKey,
      concurrentWinner.proof,
      fixedClock(NOW)
    ),
    true
  );

  for (const changed of [
    { ...session, revision: session.revision + 1 },
    { ...session, epoch: session.epoch + 1 }
  ]) {
    const changedDuringWriteStore = activeStore(session);
    changedDuringWriteStore.beforeNextWrite = currentStore => {
      currentStore.replaceSession(changed);
    };
    assert.equal(
      (await issueCommunityIntelligenceCsrfProofV1(
        changedDuringWriteStore,
        partitionKey,
        fixedClock(NOW)
      )).status,
      "session_changed"
    );
    assert.equal(changedDuringWriteStore.storedEvidence(session), null);
  }

  const revokedDuringIssueStore = activeStore(session);
  revokedDuringIssueStore.beforeNextWrite = currentStore => {
    currentStore.replaceSession({
      ...session,
      status: "revoked",
      terminalAtMs: NOW,
      revokedAtMs: NOW,
      revision: session.revision + 1,
      epoch: session.epoch + 1
    });
  };
  assert.equal(
    (await issueCommunityIntelligenceCsrfProofV1(
      revokedDuringIssueStore,
      partitionKey,
      fixedClock(NOW)
    )).status,
    "session_changed"
  );

  const revokedDuringVerifyStore = activeStore(session);
  const revokedDuringVerifyProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      revokedDuringVerifyStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  revokedDuringVerifyStore.afterNextRead = currentStore => {
    currentStore.replaceSession({
      ...session,
      status: "revoked",
      terminalAtMs: NOW,
      revokedAtMs: NOW,
      revision: session.revision + 1,
      epoch: session.epoch + 1
    });
  };
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      revokedDuringVerifyStore,
      partitionKey,
      revokedDuringVerifyProof.proof,
      fixedClock(NOW)
    ),
    false
  );

  const revokedStore = activeStore(session);
  const revocableProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      revokedStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  assert.deepEqual(
    await revokeCommunityIntelligenceCsrfProofV1(
      revokedStore,
      partitionKey,
      fixedClock(NOW + 1_000)
    ),
    { status: "revoked" }
  );
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      revokedStore,
      partitionKey,
      revocableProof.proof,
      fixedClock(NOW + 1_000)
    ),
    false
  );
  assert.deepEqual(
    await revokeCommunityIntelligenceCsrfProofV1(
      revokedStore,
      partitionKey,
      fixedClock(NOW + 2_000)
    ),
    { status: "already_revoked" }
  );

  const staleRevokeStore = activeStore(session);
  requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      staleRevokeStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  staleRevokeStore.replaceSession({
    ...session,
    sessionBindingId: createInternalSessionBindingId(),
    revision: session.revision + 1
  });
  assert.deepEqual(
    await revokeCommunityIntelligenceCsrfProofV1(
      staleRevokeStore,
      partitionKey,
      fixedClock(NOW + 1_000)
    ),
    { status: "stale" }
  );

  const revokedSessionStore = activeStore(session);
  const revokedSessionProof = requireIssued(
    await issueCommunityIntelligenceCsrfProofV1(
      revokedSessionStore,
      partitionKey,
      fixedClock(NOW)
    )
  );
  revokedSessionStore.replaceSession({
    ...session,
    status: "revoked",
    terminalAtMs: NOW,
    revokedAtMs: NOW,
    revision: session.revision + 1,
    epoch: session.epoch + 1
  });
  assert.equal(
    await verifyCommunityIntelligenceCsrfProofV1(
      revokedSessionStore,
      partitionKey,
      revokedSessionProof.proof,
      fixedClock(NOW)
    ),
    false
  );

  console.log("Community Intelligence distributed CSRF evidence tests passed.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
