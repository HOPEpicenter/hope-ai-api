import {
  createHash,
  randomBytes,
  timingSafeEqual
} from "node:crypto";

import {
  deriveCoordinationPartitionKey,
  isCommunityIntelligenceSessionV2,
  isCoordinationPartitionKey,
  parseInternalSessionBindingId,
  type CommunityIntelligenceSessionV2,
  type CoordinationPartitionKey,
  type InternalSessionBindingId
} from "./communityIntelligenceSessionCacheCoordination.v2";

export const COMMUNITY_INTELLIGENCE_CSRF_EVIDENCE_V1_PURPOSE =
  "community-intelligence-csrf-evidence-v1" as const;

const CSRF_PROOF_BYTES = 32;
const CSRF_PROOF_LENGTH = 43;
const CSRF_PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CSRF_DIGEST_DOMAIN =
  "HOPE/COMMUNITY-INTELLIGENCE/CSRF-EVIDENCE/V1";
const MAX_SESSION_TIMESTAMP_MS = 8_640_000_000_000_000;

export interface CommunityIntelligenceCsrfEvidenceV1 {
  schemaVersion: 1;
  purpose: typeof COMMUNITY_INTELLIGENCE_CSRF_EVIDENCE_V1_PURPOSE;
  sessionBindingId: InternalSessionBindingId;
  sessionEpoch: number;
  proofDigest: string;
  issuedAtMs: number;
  expiresAtMs: number;
  revision: number;
  revokedAtMs: number | null;
}

export type CommunityIntelligenceCsrfEvidenceV1ReadResult =
  | { status: "found"; session: unknown; record: unknown | null }
  | { status: "missing" | "malformed" | "unavailable" };

export type CommunityIntelligenceCsrfEvidenceV1WriteResult =
  | { status: "written" }
  | {
      status:
        | "conflict"
        | "session_changed"
        | "indeterminate"
        | "malformed"
        | "unavailable";
    };

export type TrustedCsrfClockV1 = () => number;

/**
 * One current evidence row is kept per V2 coordination partition. Reads return
 * the current authoritative session and evidence as one durable, strongly
 * consistent snapshot. Writes must atomically verify the full expected session
 * is still active and unchanged, plus the evidence revision, and retain
 * revisions to prevent ABA.
 */
export interface CommunityIntelligenceCsrfEvidenceV1Store {
  readCurrent(
    partitionKey: CoordinationPartitionKey
  ): Promise<CommunityIntelligenceCsrfEvidenceV1ReadResult>;
  compareAndSet(
    partitionKey: CoordinationPartitionKey,
    expectedSession: CommunityIntelligenceSessionV2,
    expectedEvidenceRevision: number | null,
    record: CommunityIntelligenceCsrfEvidenceV1
  ): Promise<CommunityIntelligenceCsrfEvidenceV1WriteResult>;
}

export type CommunityIntelligenceCsrfProofIssueResult =
  | {
      status: "issued";
      proof: string;
      issuedAtMs: number;
      expiresAtMs: number;
    }
  | {
      status:
        | "session_denied"
        | "conflict"
        | "session_changed"
        | "indeterminate"
        | "malformed"
        | "unavailable";
    };

export type CommunityIntelligenceCsrfProofRevokeResult =
  | { status: "revoked" | "already_revoked" | "not_found" | "stale" }
  | {
      status:
        | "session_denied"
        | "conflict"
        | "session_changed"
        | "indeterminate"
        | "malformed"
        | "unavailable";
    };

interface ActiveSessionSnapshot {
  sessionBindingId: InternalSessionBindingId;
  sessionEpoch: number;
  sessionRevision: number;
  session: CommunityIntelligenceSessionV2;
  partitionKey: CoordinationPartitionKey;
  createdAtMs: number;
  nowMs: number;
  expiresAtMs: number;
}

const EVIDENCE_KEYS = [
  "schemaVersion",
  "purpose",
  "sessionBindingId",
  "sessionEpoch",
  "proofDigest",
  "issuedAtMs",
  "expiresAtMs",
  "revision",
  "revokedAtMs"
] as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[]
): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_SESSION_TIMESTAMP_MS;
}

function activeSessionSnapshot(
  value: unknown,
  nowMs: unknown
): ActiveSessionSnapshot | null {
  if (
    !isCommunityIntelligenceSessionV2(value) ||
    typeof nowMs !== "number" ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    value.status !== "active"
  ) {
    return null;
  }

  const expiresAtMs = Math.min(
    value.idleExpiresAtMs,
    value.absoluteExpiresAtMs
  );
  if (
    nowMs < value.createdAtMs ||
    nowMs < value.lastActivityAtMs ||
    nowMs >= expiresAtMs ||
    value.terminalAtMs !== null ||
    value.revokedAtMs !== null
  ) {
    return null;
  }

  const partitionKey = deriveCoordinationPartitionKey(
    value.possessionDigest
  );
  if (!isCoordinationPartitionKey(partitionKey)) return null;

  return {
    sessionBindingId: value.sessionBindingId,
    sessionEpoch: value.epoch,
    sessionRevision: value.revision,
    session: value,
    partitionKey,
    createdAtMs: value.createdAtMs,
    nowMs,
    expiresAtMs
  };
}

function parseEvidence(
  value: unknown
): CommunityIntelligenceCsrfEvidenceV1 | null {
  if (!isObject(value) || !hasExactKeys(value, EVIDENCE_KEYS)) return null;

  const sessionBindingId = parseInternalSessionBindingId(
    value.sessionBindingId
  );
  const sessionEpoch = value.sessionEpoch;
  const proofDigest = value.proofDigest;
  const issuedAtMs = value.issuedAtMs;
  const expiresAtMs = value.expiresAtMs;
  const revision = value.revision;
  const revokedAtMs = value.revokedAtMs;
  if (
    value.schemaVersion !== 1 ||
    value.purpose !== COMMUNITY_INTELLIGENCE_CSRF_EVIDENCE_V1_PURPOSE ||
    !sessionBindingId ||
    typeof sessionEpoch !== "number" ||
    !Number.isSafeInteger(sessionEpoch) ||
    sessionEpoch < 1 ||
    sessionEpoch > MAX_SESSION_TIMESTAMP_MS ||
    typeof proofDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(proofDigest) ||
    !isSafeTimestamp(issuedAtMs) ||
    !isSafeTimestamp(expiresAtMs) ||
    expiresAtMs <= issuedAtMs ||
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    revision > MAX_SESSION_TIMESTAMP_MS ||
    (revokedAtMs !== null &&
      (!isSafeTimestamp(revokedAtMs) || revokedAtMs < issuedAtMs))
  ) {
    return null;
  }

  return {
    schemaVersion: 1,
    purpose: COMMUNITY_INTELLIGENCE_CSRF_EVIDENCE_V1_PURPOSE,
    sessionBindingId,
    sessionEpoch,
    proofDigest,
    issuedAtMs,
    expiresAtMs,
    revision,
    revokedAtMs
  };
}

function parseReadResult(
  value: unknown
): CommunityIntelligenceCsrfEvidenceV1ReadResult | null {
  if (!isObject(value)) return null;
  const status = value.status;
  if (typeof status !== "string") return null;
  if (
    status === "found" &&
    hasExactKeys(value, ["status", "session", "record"])
  ) {
    return {
      status: "found",
      session: value.session,
      record: value.record
    };
  }
  if (
    (status === "missing" ||
      status === "malformed" ||
      status === "unavailable") &&
    hasExactKeys(value, ["status"])
  ) {
    return { status };
  }
  return null;
}

function parseWriteResult(
  value: unknown
): CommunityIntelligenceCsrfEvidenceV1WriteResult | null {
  if (!isObject(value)) return null;
  const status = value.status;
  if (
    !hasExactKeys(value, ["status"]) ||
    (status !== "written" &&
      status !== "conflict" &&
    status !== "session_changed" &&
    status !== "indeterminate" &&
      status !== "malformed" &&
      status !== "unavailable")
  ) return null;
  return { status };
}

function isStore(
  value: unknown
): value is CommunityIntelligenceCsrfEvidenceV1Store {
  return isObject(value) &&
    typeof value.readCurrent === "function" &&
    typeof value.compareAndSet === "function";
}

type CurrentState =
  | {
      status: "found";
      session: CommunityIntelligenceSessionV2;
      evidence: CommunityIntelligenceCsrfEvidenceV1 | null;
    }
  | { status: "missing" | "malformed" | "unavailable" };

type StateAtBoundary =
  | {
      status: "found";
      session: CommunityIntelligenceSessionV2;
      evidence: CommunityIntelligenceCsrfEvidenceV1 | null;
      beforeMs: number;
      afterMs: number;
    }
  | {
      status:
        | "missing"
        | "malformed"
        | "unavailable"
        | "session_denied"
        | "session_changed";
    };

function parseCurrentState(value: unknown): CurrentState {
  const result = parseReadResult(value);
  if (!result) return { status: "malformed" };
  if (result.status !== "found") return result;
  if (!isCommunityIntelligenceSessionV2(result.session)) {
    return { status: "malformed" };
  }
  if (result.record === null) {
    return {
      status: "found",
      session: result.session,
      evidence: null
    };
  }
  const evidence = parseEvidence(result.record);
  if (!evidence) return { status: "malformed" };
  return { status: "found", session: result.session, evidence };
}

function sampleTrustedNow(
  clock: TrustedCsrfClockV1,
  notBeforeMs?: number
): number | null {
  if (typeof clock !== "function") return null;
  try {
    const nowMs = clock();
    return isSafeTimestamp(nowMs) &&
      (notBeforeMs === undefined || nowMs >= notBeforeMs)
      ? nowMs
      : null;
  } catch {
    return null;
  }
}

async function readAtBoundary(
  store: CommunityIntelligenceCsrfEvidenceV1Store,
  partitionKey: CoordinationPartitionKey,
  clock: TrustedCsrfClockV1,
  notBeforeMs?: number
): Promise<StateAtBoundary> {
  const beforeMs = sampleTrustedNow(clock, notBeforeMs);
  if (beforeMs === null) return { status: "session_denied" };

  let rawState: unknown;
  try {
    rawState = await store.readCurrent(partitionKey);
  } catch {
    return { status: "unavailable" };
  }

  const afterMs = sampleTrustedNow(clock, beforeMs);
  if (afterMs === null) return { status: "session_denied" };
  const state = parseCurrentState(rawState);
  if (state.status !== "found") return state;
  if (
    deriveCoordinationPartitionKey(state.session.possessionDigest) !==
    partitionKey
  ) {
    return { status: "session_changed" };
  }
  return { ...state, beforeMs, afterMs };
}

function sameSessionSnapshot(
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

function sameEvidence(
  left: CommunityIntelligenceCsrfEvidenceV1 | null,
  right: CommunityIntelligenceCsrfEvidenceV1 | null
): boolean {
  if (left === null || right === null) return left === right;
  return left.schemaVersion === right.schemaVersion &&
    left.purpose === right.purpose &&
    left.sessionBindingId === right.sessionBindingId &&
    left.sessionEpoch === right.sessionEpoch &&
    left.proofDigest === right.proofDigest &&
    left.issuedAtMs === right.issuedAtMs &&
    left.expiresAtMs === right.expiresAtMs &&
    left.revision === right.revision &&
    left.revokedAtMs === right.revokedAtMs;
}

function evidenceMatchesSession(
  evidence: CommunityIntelligenceCsrfEvidenceV1,
  session: CommunityIntelligenceSessionV2,
  nowMs: number,
  allowRevoked: boolean
): boolean {
  return evidence.sessionBindingId === session.sessionBindingId &&
    evidence.sessionEpoch === session.epoch &&
    evidence.issuedAtMs >= session.createdAtMs &&
    evidence.issuedAtMs <= nowMs &&
    evidence.expiresAtMs <= session.absoluteExpiresAtMs &&
    (allowRevoked || evidence.revokedAtMs === null) &&
    (evidence.revokedAtMs === null || evidence.revokedAtMs <= nowMs);
}

function activeAt(
  session: CommunityIntelligenceSessionV2,
  partitionKey: CoordinationPartitionKey,
  nowMs: number
): ActiveSessionSnapshot | null {
  const snapshot = activeSessionSnapshot(session, nowMs);
  return snapshot?.partitionKey === partitionKey ? snapshot : null;
}

function readFailure(
  status: StateAtBoundary["status"]
): "session_denied" | "session_changed" | "malformed" | "unavailable" {
  if (status === "missing") return "session_denied";
  if (status === "session_changed") return "session_changed";
  if (status === "unavailable") return "unavailable";
  if (status === "malformed") return "malformed";
  return "session_denied";
}

async function conditionalWrite(
  store: CommunityIntelligenceCsrfEvidenceV1Store,
  partitionKey: CoordinationPartitionKey,
  expectedSession: CommunityIntelligenceSessionV2,
  expectedEvidenceRevision: number | null,
  record: CommunityIntelligenceCsrfEvidenceV1
): Promise<CommunityIntelligenceCsrfEvidenceV1WriteResult> {
  try {
    const result = parseWriteResult(
      await store.compareAndSet(
        partitionKey,
        expectedSession,
        expectedEvidenceRevision,
        record
      )
    );
    return result ?? { status: "indeterminate" };
  } catch {
    return { status: "indeterminate" };
  }
}

async function confirmDurableWrite(
  store: CommunityIntelligenceCsrfEvidenceV1Store,
  partitionKey: CoordinationPartitionKey,
  expectedSession: CommunityIntelligenceSessionV2,
  expectedEvidence: CommunityIntelligenceCsrfEvidenceV1,
  clock: TrustedCsrfClockV1,
  notBeforeMs: number,
  requireUnexpired: boolean
): Promise<
  | { status: "confirmed" }
  | {
      status:
        | "session_denied"
        | "session_changed"
        | "indeterminate"
        | "unavailable";
    }
> {
  const confirmation = await readAtBoundary(
    store,
    partitionKey,
    clock,
    notBeforeMs
  );
  if (confirmation.status !== "found") {
    return {
      status:
        confirmation.status === "unavailable"
          ? "indeterminate"
          : confirmation.status === "session_changed"
            ? "session_changed"
            : "indeterminate"
    };
  }
  if (!sameSessionSnapshot(expectedSession, confirmation.session)) {
    return { status: "session_changed" };
  }
  if (!activeAt(confirmation.session, partitionKey, confirmation.afterMs)) {
    return { status: "session_denied" };
  }
  if (!sameEvidence(expectedEvidence, confirmation.evidence)) {
    return { status: "indeterminate" };
  }
  if (requireUnexpired && confirmation.afterMs >= expectedEvidence.expiresAtMs) {
    return { status: "session_denied" };
  }
  return { status: "confirmed" };
}

function digestProof(
  sessionBindingId: InternalSessionBindingId,
  sessionEpoch: number,
  secret: Buffer
): Buffer {
  return createHash("sha256")
    .update(CSRF_DIGEST_DOMAIN, "ascii")
    .update(Buffer.from([0]))
    .update(sessionBindingId, "ascii")
    .update(Buffer.from([0]))
    .update(String(sessionEpoch), "ascii")
    .update(Buffer.from([0]))
    .update(secret)
    .digest();
}

function digestProofAndClearSecret(
  sessionBindingId: InternalSessionBindingId,
  sessionEpoch: number,
  secret: Buffer
): Buffer {
  try {
    return digestProof(sessionBindingId, sessionEpoch, secret);
  } finally {
    secret.fill(0);
  }
}

function decodeProof(value: unknown): Buffer | null {
  if (
    typeof value !== "string" ||
    value.length !== CSRF_PROOF_LENGTH ||
    !CSRF_PROOF_PATTERN.test(value)
  ) {
    return null;
  }

  const secret = Buffer.from(value, "base64url");
  if (
    secret.length !== CSRF_PROOF_BYTES ||
    secret.toString("base64url") !== value
  ) {
    secret.fill(0);
    return null;
  }
  return secret;
}

/**
 * The partition key must come from trusted server-side coordination lookup,
 * never from browser-submitted session evidence.
 */
export async function issueCommunityIntelligenceCsrfProofV1(
  store: CommunityIntelligenceCsrfEvidenceV1Store,
  partitionKey: CoordinationPartitionKey,
  clock: TrustedCsrfClockV1
): Promise<CommunityIntelligenceCsrfProofIssueResult> {
  if (!isStore(store) || !isCoordinationPartitionKey(partitionKey)) {
    return { status: "malformed" };
  }
  const current = await readAtBoundary(store, partitionKey, clock);
  if (current.status !== "found") {
    return { status: readFailure(current.status) };
  }
  const session = activeAt(current.session, partitionKey, current.afterMs);
  if (!session) return { status: "session_denied" };

  const previous = current.evidence;
  if (
    previous &&
    !evidenceMatchesSession(previous, current.session, current.afterMs, true)
  ) {
    return previous.sessionBindingId !== current.session.sessionBindingId ||
      previous.sessionEpoch !== current.session.epoch
      ? { status: "session_changed" }
      : { status: "session_denied" };
  }
  if (previous?.revision === MAX_SESSION_TIMESTAMP_MS) {
    return { status: "malformed" };
  }

  const issuedAtMs = sampleTrustedNow(clock, current.afterMs);
  if (issuedAtMs === null) return { status: "session_denied" };
  const issueSession = activeAt(current.session, partitionKey, issuedAtMs);
  if (
    !issueSession ||
    (previous !== null && issuedAtMs < previous.issuedAtMs)
  ) {
    return { status: "session_denied" };
  }

  const secret = randomBytes(CSRF_PROOF_BYTES);
  const proof = secret.toString("base64url");
  const digest = digestProofAndClearSecret(
    issueSession.sessionBindingId,
    issueSession.sessionEpoch,
    secret
  );
  const record: CommunityIntelligenceCsrfEvidenceV1 = {
    schemaVersion: 1,
    purpose: COMMUNITY_INTELLIGENCE_CSRF_EVIDENCE_V1_PURPOSE,
    sessionBindingId: issueSession.sessionBindingId,
    sessionEpoch: issueSession.sessionEpoch,
    proofDigest: digest.toString("hex"),
    issuedAtMs,
    expiresAtMs: issueSession.expiresAtMs,
    revision: previous ? previous.revision + 1 : 0,
    revokedAtMs: null
  };
  digest.fill(0);

  const writeAtMs = sampleTrustedNow(clock, issuedAtMs);
  if (
    writeAtMs === null ||
    !activeAt(current.session, partitionKey, writeAtMs)
  ) {
    return { status: "session_denied" };
  }
  const write = await conditionalWrite(
    store,
    partitionKey,
    current.session,
    previous?.revision ?? null,
    record
  );
  if (write.status !== "written") return { status: write.status };

  const committedAtMs = sampleTrustedNow(clock, writeAtMs);
  if (
    committedAtMs === null ||
    !activeAt(current.session, partitionKey, committedAtMs)
  ) {
    return { status: "indeterminate" };
  }
  const confirmation = await confirmDurableWrite(
    store,
    partitionKey,
    current.session,
    record,
    clock,
    committedAtMs,
    true
  );
  if (confirmation.status !== "confirmed") {
    return { status: confirmation.status };
  }

  return { status: "issued", proof, issuedAtMs, expiresAtMs: record.expiresAtMs };
}

/**
 * The partition key must come from trusted server-side coordination lookup.
 */
export async function revokeCommunityIntelligenceCsrfProofV1(
  store: CommunityIntelligenceCsrfEvidenceV1Store,
  partitionKey: CoordinationPartitionKey,
  clock: TrustedCsrfClockV1
): Promise<CommunityIntelligenceCsrfProofRevokeResult> {
  if (!isStore(store) || !isCoordinationPartitionKey(partitionKey)) {
    return { status: "malformed" };
  }
  const current = await readAtBoundary(store, partitionKey, clock);
  if (current.status !== "found") {
    return { status: readFailure(current.status) };
  }
  const session = activeAt(current.session, partitionKey, current.afterMs);
  if (!session) return { status: "session_denied" };
  const evidence = current.evidence;
  if (!evidence) return { status: "not_found" };
  if (!evidenceMatchesSession(evidence, current.session, current.afterMs, true)) {
    return { status: "stale" };
  }
  if (evidence.revokedAtMs !== null) {
    return { status: "already_revoked" };
  }
  if (evidence.revision === MAX_SESSION_TIMESTAMP_MS) {
    return { status: "malformed" };
  }

  const revokedAtMs = sampleTrustedNow(clock, current.afterMs);
  if (revokedAtMs === null || revokedAtMs < evidence.issuedAtMs) {
    return { status: "session_denied" };
  }
  if (!activeAt(current.session, partitionKey, revokedAtMs)) {
    return { status: "session_denied" };
  }
  const revokedRecord: CommunityIntelligenceCsrfEvidenceV1 = {
    ...evidence,
    proofDigest: "0".repeat(64),
    revision: evidence.revision + 1,
    revokedAtMs
  };
  const write = await conditionalWrite(
    store,
    partitionKey,
    current.session,
    evidence.revision,
    revokedRecord
  );
  if (write.status !== "written") return { status: write.status };

  const committedAtMs = sampleTrustedNow(clock, revokedAtMs);
  if (
    committedAtMs === null ||
    !activeAt(current.session, partitionKey, committedAtMs)
  ) {
    return { status: "indeterminate" };
  }
  const confirmation = await confirmDurableWrite(
    store,
    partitionKey,
    current.session,
    revokedRecord,
    clock,
    committedAtMs,
    false
  );
  if (confirmation.status !== "confirmed") {
    return { status: confirmation.status };
  }
  return { status: "revoked" };
}

/**
 * Reads current session and evidence state twice so a change during digest
 * verification cannot produce a success based on a stale snapshot.
 */
export async function verifyCommunityIntelligenceCsrfProofV1(
  store: CommunityIntelligenceCsrfEvidenceV1Store,
  partitionKey: CoordinationPartitionKey,
  proof: unknown,
  clock: TrustedCsrfClockV1
): Promise<boolean> {
  if (!isStore(store) || !isCoordinationPartitionKey(partitionKey)) {
    return false;
  }
  const first = await readAtBoundary(store, partitionKey, clock);
  if (first.status !== "found") return false;
  const session = activeAt(first.session, partitionKey, first.afterMs);
  const evidence = first.evidence;
  if (
    !session ||
    !evidence ||
    !evidenceMatchesSession(evidence, first.session, first.afterMs, false) ||
    first.afterMs >= evidence.expiresAtMs
  ) {
    return false;
  }

  const secret = decodeProof(proof);
  if (!secret) return false;
  let candidateDigest: Buffer | null = null;
  let storedDigest: Buffer | null = null;
  try {
    candidateDigest = digestProof(
      session.sessionBindingId,
      session.sessionEpoch,
      secret
    );
    storedDigest = Buffer.from(evidence.proofDigest, "hex");
    if (
      storedDigest.length !== candidateDigest.length ||
      !timingSafeEqual(storedDigest, candidateDigest)
    ) {
      return false;
    }
  } finally {
    secret.fill(0);
    candidateDigest?.fill(0);
    storedDigest?.fill(0);
  }

  const finalRead = await readAtBoundary(
    store,
    partitionKey,
    clock,
    first.afterMs
  );
  if (finalRead.status !== "found") return false;
  const finalSession = activeAt(
    finalRead.session,
    partitionKey,
    finalRead.afterMs
  );
  const finalEvidence = finalRead.evidence;
  if (!finalSession || !finalEvidence) return false;
  return sameSessionSnapshot(first.session, finalRead.session) &&
    sameEvidence(evidence, finalRead.evidence) &&
    evidenceMatchesSession(
      finalEvidence,
      finalRead.session,
      finalRead.afterMs,
      false
    ) &&
    finalRead.afterMs < evidence.expiresAtMs;
}
