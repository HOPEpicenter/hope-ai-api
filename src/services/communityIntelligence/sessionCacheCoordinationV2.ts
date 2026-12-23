import {
  createHash,
  timingSafeEqual
} from "node:crypto";

import type {
  OAuthEncryptedAadBindingV1
} from "../../contracts/oauthEncryptedEnvelope.v2";
import {
  COMMUNITY_INTELLIGENCE_CACHE_V2_PLAINTEXT_PURPOSE,
  COMMUNITY_INTELLIGENCE_CACHE_V2_PURPOSE,
  COMMUNITY_INTELLIGENCE_SESSION_V2_PURPOSE,
  COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS,
  COMMUNITY_INTELLIGENCE_V2_IDLE_MS,
  COMMUNITY_INTELLIGENCE_V2_MAX_EXTERNAL_MS,
  COMMUNITY_INTELLIGENCE_V2_MAX_LEASE_MS,
  COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES,
  COMMUNITY_INTELLIGENCE_V2_MIN_WINDOW_MS,
  COMMUNITY_INTELLIGENCE_V2_SAFE_MARGIN_MS,
  COMMUNITY_INTELLIGENCE_V2_COMMIT_RESERVE_MS,
  createBrowserPossessionCredential,
  createCoordinationUuid,
  createInternalSessionBindingId,
  deriveBrowserPossessionDigest,
  deriveCoordinationPartitionKey,
  isCommunityIntelligenceCoordinationBundleV2,
  isCoordinationPartitionKey,
  isCoordinationUuid,
  parseInternalSessionBindingId,
  parseBrowserPossessionCredential,
  serializeStrictV2Record,
  validateCacheV2Capacity,
  validateCacheV2Payload,
  type BrowserPossessionCredential,
  type BrowserPossessionDigest,
  type CommunityIntelligenceCacheV2,
  type CommunityIntelligenceCacheV2TerminalReason,
  type CommunityIntelligenceCoordinationBundleV2,
  type CommunityIntelligenceOperationReceiptV2,
  type CommunityIntelligenceSessionV2,
  type CoordinationPartitionKey,
  type CoordinationUuid,
  type InternalSessionBindingId
} from "../../contracts/communityIntelligenceSessionCacheCoordination.v2";
import {
  decryptOAuthCredentialEnvelopeV3,
  encryptOAuthCredentialEnvelopeV3
} from "../authorization/oauthEncryptedEnvelopeV3Coordinator";
import type {
  OAuthKeyWrapClient,
  OAuthKeyWrapPolicy
} from "../authorization/oauthKeyVaultWrapping";
import {
  CommunityIntelligenceSessionCacheCoordinationV2Repository,
  type CommunityIntelligenceCoordinationReadResult,
  type CommunityIntelligenceCoordinationStoredEntity
} from "../../repositories/communityIntelligenceSessionCacheCoordinationV2Repository";

export interface CoordinationClockSampleV2 {
  utcEpochMs: number;
  monotonicMs: number;
  confidence: "trusted" | "uncertain";
}

export interface CoordinationClockV2 {
  sample(): CoordinationClockSampleV2;
}

export interface VerifiedMsalAccountV2 {
  tenantId: string;
  localAccountId: string;
  homeAccountId: string;
}

export interface CanonicalBindingResultV2 {
  status: "authorized" | "denied" | "unavailable";
  tenantId?: string;
  entraObjectId?: string;
  canonicalStaffId?: string;
  active?: boolean;
  role?: string;
}

export interface SessionCacheCoordinationV2Dependencies {
  repository: CommunityIntelligenceSessionCacheCoordinationV2Repository;
  keyClient: OAuthKeyWrapClient;
  keyPolicy: OAuthKeyWrapPolicy;
  clock: CoordinationClockV2;
  resolveCanonicalBinding: (
    account: VerifiedMsalAccountV2,
    operation: "issue" | "protected"
  ) => Promise<CanonicalBindingResultV2>;
  generateCredential?: () => BrowserPossessionCredential;
  generateSessionBindingId?: () => InternalSessionBindingId;
  generateUuid?: () => CoordinationUuid;
}

export interface SessionCacheOperationHandleV2 {
  partitionKey: CoordinationPartitionKey;
  sessionBindingId: InternalSessionBindingId;
  cacheId: CoordinationUuid;
  operationId: CoordinationUuid;
  leaseId: CoordinationUuid;
  fence: number;
  epoch: number;
}

type FailureStatus =
  | "conflict"
  | "denied"
  | "expired"
  | "indeterminate"
  | "malformed"
  | "missing"
  | "reauth_required"
  | "revoked"
  | "unavailable";

export type SessionCacheCoordinationResultV2 =
  | {
      status: "issued";
      cacheId: CoordinationUuid;
      credential: BrowserPossessionCredential;
    }
  | {
      status: "acquired";
      operation: SessionCacheOperationHandleV2;
      leaseExpiresAtMs: number;
    }
  | { status: "loaded"; operation: SessionCacheOperationHandleV2; payload: Buffer }
  | {
      status: "committed";
      operation: SessionCacheOperationHandleV2;
      cacheRevision: number;
      usable: true;
    }
  | {
      status: "committed_late";
      operation: SessionCacheOperationHandleV2;
      cacheRevision: number;
      usable: false;
    }
  | {
      status: "released_unchanged";
      operation: SessionCacheOperationHandleV2;
      cacheRevision: number;
      usable: true;
    }
  | {
      status: "aborted" | "terminalized";
      reason?: CommunityIntelligenceCacheV2TerminalReason;
    }
  | { status: FailureStatus };

type Snapshot = {
  partitionKey: CoordinationPartitionKey;
  session: CommunityIntelligenceCoordinationStoredEntity<CommunityIntelligenceSessionV2>;
  cache: CommunityIntelligenceCoordinationStoredEntity<CommunityIntelligenceCacheV2>;
  receipt: CommunityIntelligenceCoordinationStoredEntity<CommunityIntelligenceOperationReceiptV2> | null;
  activeReceipt: CommunityIntelligenceCoordinationStoredEntity<CommunityIntelligenceOperationReceiptV2> | null;
};

type AuthorizedSnapshot =
  | { status: "authorized"; snapshot: Snapshot; sample: CoordinationClockSampleV2 }
  | { status: FailureStatus };

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STAFF_ID = /^[^\r\n\u0000-\u001f\u007f]{1,256}$/;
const HOME_ACCOUNT_ID = /^[^\r\n\u0000-\u001f\u007f]{1,512}$/;
const CLOCK_LIMIT = 8_640_000_000_000_000;
const DOMAIN_NAMESPACE = "hope-ci-cache-aad-v2";
const MAX_REVOCATION_RECONCILIATION_ATTEMPTS = 3;
const TERMINAL_STATUS: Readonly<Record<
  CommunityIntelligenceCacheV2TerminalReason,
  CommunityIntelligenceSessionV2["status"]
>> = {
  revoked: "revoked",
  expired: "expired",
  reauth_required: "reauth_required"
};

function validAccount(account: VerifiedMsalAccountV2): boolean {
  return !!account &&
    typeof account === "object" &&
    UUID.test(account.tenantId) &&
    UUID.test(account.localAccountId) &&
    typeof account.homeAccountId === "string" &&
    HOME_ACCOUNT_ID.test(account.homeAccountId) &&
    account.homeAccountId === account.homeAccountId.trim();
}

function snapshotDataProperties(
  value: unknown,
  expectedKeys: readonly string[]
): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== expectedKeys.length ||
        ownKeys.some(key => typeof key !== "string" ||
          !expectedKeys.includes(key))) return null;
    const snapshot: Record<string, unknown> = {};
    for (const key of expectedKeys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable ||
          !Object.prototype.hasOwnProperty.call(descriptor, "value")) {
        return null;
      }
      snapshot[key] = descriptor.value;
    }
    return snapshot;
  } catch {
    return null;
  }
}

function snapshotAccount(value: unknown): VerifiedMsalAccountV2 | null {
  const properties = snapshotDataProperties(value, [
    "tenantId",
    "localAccountId",
    "homeAccountId"
  ]);
  if (!properties ||
      typeof properties.tenantId !== "string" ||
      typeof properties.localAccountId !== "string" ||
      typeof properties.homeAccountId !== "string") return null;
  const account = Object.freeze({
    tenantId: properties.tenantId,
    localAccountId: properties.localAccountId,
    homeAccountId: properties.homeAccountId
  });
  return validAccount(account) ? account : null;
}

function snapshotOperation(
  value: unknown
): SessionCacheOperationHandleV2 | null {
  const properties = snapshotDataProperties(value, [
    "partitionKey",
    "sessionBindingId",
    "cacheId",
    "operationId",
    "leaseId",
    "fence",
    "epoch"
  ]);
  if (!properties) return null;
  const partitionKey = isCoordinationPartitionKey(properties.partitionKey)
    ? properties.partitionKey
    : null;
  const sessionBindingId = typeof properties.sessionBindingId === "string"
    ? parseInternalSessionBindingId(properties.sessionBindingId)
    : null;
  const cacheId = isCoordinationUuid(properties.cacheId)
    ? properties.cacheId
    : null;
  const operationId = isCoordinationUuid(properties.operationId)
    ? properties.operationId
    : null;
  const leaseId = isCoordinationUuid(properties.leaseId)
    ? properties.leaseId
    : null;
  const fence = properties.fence;
  const epoch = properties.epoch;
  if (!partitionKey || !sessionBindingId || !cacheId ||
      !operationId || !leaseId ||
      typeof fence !== "number" ||
      !Number.isSafeInteger(fence) ||
      fence < 1 ||
      typeof epoch !== "number" ||
      !Number.isSafeInteger(epoch) ||
      epoch < 1) return null;
  return Object.freeze({
    partitionKey,
    sessionBindingId,
    cacheId,
    operationId,
    leaseId,
    fence,
    epoch
  });
}

function validIdentity(value: {
  tenantId?: unknown;
  entraObjectId?: unknown;
  canonicalStaffId?: unknown;
}): value is {
  tenantId: string;
  entraObjectId: string;
  canonicalStaffId: string;
} {
  return typeof value.tenantId === "string" &&
    UUID.test(value.tenantId) &&
    typeof value.entraObjectId === "string" &&
    UUID.test(value.entraObjectId) &&
    typeof value.canonicalStaffId === "string" &&
    STAFF_ID.test(value.canonicalStaffId) &&
    value.canonicalStaffId === value.canonicalStaffId.trim();
}

function sameIdentity(
  session: CommunityIntelligenceSessionV2,
  identity: {
    tenantId: string;
    entraObjectId: string;
    canonicalStaffId: string;
  }
): boolean {
  return session.tenantId === identity.tenantId &&
    session.entraObjectId === identity.entraObjectId &&
    session.canonicalStaffId === identity.canonicalStaffId;
}

function sameAccount(
  session: CommunityIntelligenceSessionV2,
  account: VerifiedMsalAccountV2
): boolean {
  return session.tenantId === account.tenantId &&
    session.entraObjectId === account.localAccountId &&
    session.msalHomeAccountId === account.homeAccountId;
}

function equalDigest(left: BrowserPossessionDigest, right: BrowserPossessionDigest): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

function increment(value: number): number | null {
  return Number.isSafeInteger(value) && value >= 0 &&
    value < Number.MAX_SAFE_INTEGER
    ? value + 1
    : null;
}

function aadIdentifier(namespace: string, value: string): string {
  const bytes = createHash("sha256")
    .update(`${DOMAIN_NAMESPACE}\0${namespace}\0${value}`, "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function aadBinding(
  session: CommunityIntelligenceSessionV2
): OAuthEncryptedAadBindingV1 {
  return {
    credentialId: session.cacheId,
    tenantId: session.tenantId,
    entraObjectId: session.entraObjectId,
    canonicalStaffId: aadIdentifier("canonical-staff", session.canonicalStaffId),
    sessionBindingId: aadIdentifier("session", session.sessionBindingId)
  };
}

function isActiveReceipt(
  receipt: CommunityIntelligenceOperationReceiptV2 | null
): receipt is CommunityIntelligenceOperationReceiptV2 {
  return receipt !== null &&
    (receipt.phase === "prepared" || receipt.phase === "external_intent");
}

function isTerminalReceipt(
  receipt: CommunityIntelligenceOperationReceiptV2 | null
): boolean {
  return receipt !== null &&
    receipt.phase !== "prepared" &&
    receipt.phase !== "external_intent";
}

function safeClockSample(value: CoordinationClockSampleV2): boolean {
  return !!value &&
    value.confidence === "trusted" &&
    Number.isSafeInteger(value.utcEpochMs) &&
    value.utcEpochMs >= 0 &&
    value.utcEpochMs <= CLOCK_LIMIT &&
    Number.isSafeInteger(value.monotonicMs) &&
    value.monotonicMs >= 0 &&
    value.monotonicMs <= Number.MAX_SAFE_INTEGER;
}

function exactJson<T extends object>(value: T): string {
  const serialized = serializeStrictV2Record(value, Number.MAX_SAFE_INTEGER);
  if (!serialized) throw new Error("V2_RECORD_SERIALIZATION_FAILED");
  return serialized;
}

function operationMatches(
  snapshot: Snapshot,
  operation: SessionCacheOperationHandleV2
): boolean {
  const { session, cache, receipt } = snapshot;
  const lease = cache.value.lease;
  if (!receipt || !lease || !isActiveReceipt(receipt.value)) return false;
  return session.value.sessionBindingId === operation.sessionBindingId &&
    session.value.cacheId === operation.cacheId &&
    cache.value.cacheId === operation.cacheId &&
    cache.value.owner.sessionBindingId === operation.sessionBindingId &&
    lease.leaseId === operation.leaseId &&
    lease.operationId === operation.operationId &&
    lease.fence === operation.fence &&
    cache.value.sessionEpoch === operation.epoch &&
    receipt.value.operationId === operation.operationId &&
    receipt.value.leaseId === operation.leaseId &&
    receipt.value.fence === operation.fence &&
    receipt.value.sessionEpoch === operation.epoch;
}

function safeDeadline(
  session: CommunityIntelligenceSessionV2,
  leaseExpiresAtMs: number
): number {
  return Math.min(
    leaseExpiresAtMs,
    session.idleExpiresAtMs,
    session.absoluteExpiresAtMs
  );
}

function receiptMatchesOperation(
  receipt: CommunityIntelligenceOperationReceiptV2,
  operation: SessionCacheOperationHandleV2
): boolean {
  return receipt.operationId === operation.operationId &&
    receipt.sessionBindingId === operation.sessionBindingId &&
    receipt.cacheId === operation.cacheId &&
    receipt.sessionEpoch === operation.epoch &&
    receipt.fence === operation.fence &&
    receipt.leaseId === operation.leaseId;
}

function receiptSafeDeadline(
  session: CommunityIntelligenceSessionV2,
  receipt: CommunityIntelligenceOperationReceiptV2
): number {
  return Math.min(
    receipt.createdAtMs + COMMUNITY_INTELLIGENCE_V2_MAX_LEASE_MS,
    session.idleExpiresAtMs - COMMUNITY_INTELLIGENCE_V2_SAFE_MARGIN_MS,
    session.absoluteExpiresAtMs - COMMUNITY_INTELLIGENCE_V2_SAFE_MARGIN_MS
  );
}

function readStatus<T>(
  result: CommunityIntelligenceCoordinationReadResult<T>
): FailureStatus | null {
  return result.status === "found" ? null : result.status;
}

export class CommunityIntelligenceSessionCacheCoordinationV2 {
  private lastUtcMs = -1;
  private lastMonotonicMs = -1;
  private readonly externalStartByOperation = new Map<string, number>();
  private readonly loadedOperations = new Set<string>();

  constructor(private readonly dependencies: SessionCacheCoordinationV2Dependencies) {}

  async issueSession(input: {
    account: VerifiedMsalAccountV2;
    initialCachePayload: Buffer;
  }): Promise<SessionCacheCoordinationResultV2> {
    const account = snapshotAccount(input?.account);
    if (
      !input ||
      !account ||
      !validateCacheV2Payload(input.initialCachePayload) ||
      typeof this.dependencies.resolveCanonicalBinding !== "function"
    ) return { status: "malformed" };

    const payload = Buffer.from(input.initialCachePayload);
    try {
      const bindingResult = await this.resolveBinding(account, "issue");
      if (bindingResult.status !== "authorized") {
        return { status: bindingResult.status === "unavailable" ? "unavailable" : "denied" };
      }
      if (
        bindingResult.tenantId !== account.tenantId ||
        bindingResult.entraObjectId !== account.localAccountId ||
        bindingResult.active !== true ||
        bindingResult.role !== "pastor" ||
        !validIdentity(bindingResult)
      ) return { status: "denied" };

      const credentialValue = this.dependencies.generateCredential?.() ??
        createBrowserPossessionCredential();
      const canonicalCredential = parseBrowserPossessionCredential(credentialValue);
      if (!canonicalCredential) return { status: "malformed" };
      const possessionDigest = deriveBrowserPossessionDigest(canonicalCredential);
      const partitionKey = deriveCoordinationPartitionKey(possessionDigest);
      const sessionBindingId = parseInternalSessionBindingId(
        this.dependencies.generateSessionBindingId?.() ??
        createInternalSessionBindingId()
      );
      if (!sessionBindingId) return { status: "malformed" };
      const cacheId = this.uuid();
      if (!cacheId || !isCoordinationUuid(cacheId)) return { status: "malformed" };

      const ownerIdentity = {
        tenantId: bindingResult.tenantId,
        entraObjectId: bindingResult.entraObjectId,
        canonicalStaffId: bindingResult.canonicalStaffId
      };
      const temporary = Buffer.concat([
        Buffer.from(COMMUNITY_INTELLIGENCE_CACHE_V2_PLAINTEXT_PURPOSE, "utf8"),
        payload
      ]);
      let encryptedCache;
      try {
        encryptedCache = await encryptOAuthCredentialEnvelopeV3(
          this.dependencies.keyClient,
          this.dependencies.keyPolicy,
          temporary,
          {
            credentialId: cacheId,
            tenantId: ownerIdentity.tenantId,
            entraObjectId: ownerIdentity.entraObjectId,
            canonicalStaffId: aadIdentifier("canonical-staff", ownerIdentity.canonicalStaffId),
            sessionBindingId: aadIdentifier("session", sessionBindingId)
          }
        );
      } catch {
        return { status: "unavailable" };
      } finally {
        temporary.fill(0);
      }

      const establishment = this.sample();
      if (!establishment) return { status: "unavailable" };
      const createdAtMs = establishment.utcEpochMs;
      const absoluteExpiresAtMs =
        createdAtMs + COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS;
      const idleExpiresAtMs =
        Math.min(createdAtMs + COMMUNITY_INTELLIGENCE_V2_IDLE_MS, absoluteExpiresAtMs);
      const session: CommunityIntelligenceSessionV2 = {
        schemaVersion: 2,
        purpose: COMMUNITY_INTELLIGENCE_SESSION_V2_PURPOSE,
        sessionBindingId,
        possessionDigest,
        cacheId,
        tenantId: ownerIdentity.tenantId,
        entraObjectId: ownerIdentity.entraObjectId,
        canonicalStaffId: ownerIdentity.canonicalStaffId,
        msalHomeAccountId: account.homeAccountId,
        status: "active",
        createdAtMs,
        lastActivityAtMs: createdAtMs,
        idleExpiresAtMs,
        absoluteExpiresAtMs,
        terminalAtMs: null,
        revokedAtMs: null,
        revision: 0,
        epoch: 1
      };
      const cache: CommunityIntelligenceCacheV2 = {
        schemaVersion: 2,
        purpose: COMMUNITY_INTELLIGENCE_CACHE_V2_PURPOSE,
        cacheId,
        owner: {
          tenantId: ownerIdentity.tenantId,
          entraObjectId: ownerIdentity.entraObjectId,
          canonicalStaffId: ownerIdentity.canonicalStaffId,
          sessionBindingId
        },
        status: "ready",
        createdAtMs,
        updatedAtMs: createdAtMs,
        absoluteExpiresAtMs,
        revision: 0,
        fencingToken: 1,
        sessionEpoch: 1,
        lease: null,
        encryptedCache,
        terminalAtMs: null,
        terminalReason: null
      };
      if (!validateCacheV2Capacity(cache)) return { status: "malformed" };
      if (
        absoluteExpiresAtMs > CLOCK_LIMIT ||
        idleExpiresAtMs > CLOCK_LIMIT
      ) return { status: "unavailable" };

      const submitted = await this.dependencies.repository.createInitialPair(
        partitionKey,
        session,
        cache
      );
      const confirmed = await this.readSnapshot(partitionKey);
      if (confirmed.status !== "found" ||
          !this.exactInitialState(confirmed.snapshot, session, cache)) {
        return { status: submitted.status === "conflict" ? "conflict" : "unavailable" };
      }

      const confirmationTime = this.sample();
      if (!confirmationTime) return { status: "unavailable" };
      if (
        confirmationTime.utcEpochMs >= session.idleExpiresAtMs ||
        confirmationTime.utcEpochMs >= session.absoluteExpiresAtMs
      ) {
        await this.terminalizeSnapshot(
          confirmed.snapshot,
          "expired",
          confirmationTime.utcEpochMs
        );
        return { status: "expired" };
      }

      const finalBinding = await this.resolveBinding(account, "issue");
      if (
        finalBinding.status !== "authorized" ||
        finalBinding.active !== true ||
        finalBinding.role !== "pastor" ||
        !validIdentity(finalBinding) ||
        !sameIdentity(session, {
          tenantId: finalBinding.tenantId,
          entraObjectId: finalBinding.entraObjectId,
          canonicalStaffId: finalBinding.canonicalStaffId
        })
      ) {
        let invalidated = false;
        const latest = await this.readSnapshot(partitionKey);
        if (
          latest.status === "found" &&
          this.sameSnapshotVersion(confirmed.snapshot, latest.snapshot)
        ) {
          const invalidationTime = this.sample();
          if (invalidationTime) {
            invalidated = await this.terminalizeSnapshot(
              latest.snapshot,
              "reauth_required",
              invalidationTime.utcEpochMs
            );
          }
        }
        return {
          status: finalBinding.status === "unavailable" || !invalidated
            ? "unavailable"
            : "reauth_required"
        };
      }
      const finalRead = await this.readSnapshot(partitionKey);
      if (
        finalRead.status !== "found" ||
        !this.sameSnapshotVersion(confirmed.snapshot, finalRead.snapshot)
      ) return { status: finalRead.status === "found" ? "conflict" : "unavailable" };
      const finalConfirmationTime = this.sample();
      if (!finalConfirmationTime) return { status: "unavailable" };
      if (
        finalConfirmationTime.utcEpochMs < createdAtMs ||
        finalConfirmationTime.utcEpochMs >= idleExpiresAtMs ||
        finalConfirmationTime.utcEpochMs >= absoluteExpiresAtMs
      ) {
        await this.terminalizeSnapshot(
          finalRead.snapshot,
          "expired",
          finalConfirmationTime.utcEpochMs
        );
        return { status: "expired" };
      }
      return {
        status: "issued",
        cacheId,
        credential: canonicalCredential
      };
    } finally {
      payload.fill(0);
    }
  }

  async acquire(
    credentialValue: unknown,
    account: VerifiedMsalAccountV2
  ): Promise<SessionCacheCoordinationResultV2> {
    const accountSnapshot = snapshotAccount(account);
    if (!accountSnapshot) return { status: "malformed" };
    const authorized = await this.authorize(credentialValue, accountSnapshot);
    if (authorized.status !== "authorized") return { status: authorized.status };
    let { snapshot, sample } = authorized;

    if (snapshot.cache.value.status === "leased") {
      const receipt = snapshot.receipt?.value;
      if (!receipt || !snapshot.cache.value.lease) {
        return { status: "malformed" };
      }
      if (sample.utcEpochMs < snapshot.cache.value.lease.expiresAtMs) {
        return { status: "conflict" };
      }
      if (receipt.phase === "external_intent") {
        await this.terminalizeSnapshot(snapshot, "reauth_required", sample.utcEpochMs);
        return { status: "reauth_required" };
      }
      if (receipt.phase !== "prepared") return { status: "conflict" };
      const reclaimed = await this.reclaimPreparedLease(snapshot, sample.utcEpochMs);
      if (reclaimed !== "committed") return { status: reclaimed };
      const fresh = await this.authorize(credentialValue, accountSnapshot);
      if (fresh.status !== "authorized") return { status: fresh.status };
      snapshot = fresh.snapshot;
      sample = fresh.sample;
    }
    if (snapshot.cache.value.status !== "ready" ||
        snapshot.session.value.status !== "active") {
      return { status: "conflict" };
    }

    const session = snapshot.session.value;
    const nextRevision = increment(session.revision);
    const cacheRevision = increment(snapshot.cache.value.revision);
    const fence = increment(snapshot.cache.value.fencingToken);
    const operationId = this.uuid();
    const leaseId = this.uuid();
    if (!nextRevision || !cacheRevision || !fence ||
        !operationId || !leaseId ||
        !isCoordinationUuid(operationId) ||
        !isCoordinationUuid(leaseId)) return { status: "unavailable" };

    const touchedSession: CommunityIntelligenceSessionV2 = {
      ...session,
      lastActivityAtMs: sample.utcEpochMs,
      idleExpiresAtMs: Math.min(
        sample.utcEpochMs + COMMUNITY_INTELLIGENCE_V2_IDLE_MS,
        session.absoluteExpiresAtMs
      ),
      revision: nextRevision
    };
    const bound = Math.min(
      touchedSession.idleExpiresAtMs,
      touchedSession.absoluteExpiresAtMs
    );
    const leaseExpiresAtMs = Math.min(
      sample.utcEpochMs + COMMUNITY_INTELLIGENCE_V2_MAX_LEASE_MS,
      bound - COMMUNITY_INTELLIGENCE_V2_SAFE_MARGIN_MS
    );
    if (leaseExpiresAtMs - sample.utcEpochMs <
        COMMUNITY_INTELLIGENCE_V2_MIN_WINDOW_MS) {
      return { status: "conflict" };
    }
    const leasedCache: CommunityIntelligenceCacheV2 = {
      ...snapshot.cache.value,
      status: "leased",
      updatedAtMs: sample.utcEpochMs,
      revision: cacheRevision,
      fencingToken: fence,
      sessionEpoch: session.epoch,
      lease: {
        leaseId,
        operationId,
        expiresAtMs: leaseExpiresAtMs,
        fence,
        sessionEpoch: session.epoch
      }
    };
    const receipt: CommunityIntelligenceOperationReceiptV2 = {
      schemaVersion: 2,
      purpose: "community-intelligence-msal-operation-v2",
      operationId,
      sessionBindingId: session.sessionBindingId,
      cacheId: session.cacheId,
      sessionEpoch: session.epoch,
      fence,
      leaseId,
      phase: "prepared",
      createdAtMs: sample.utcEpochMs,
      updatedAtMs: sample.utcEpochMs,
      outcomeCacheRevision: null
    };
    const handle = this.operationHandle(
      snapshot.partitionKey,
      touchedSession,
      leasedCache,
      receipt
    );
    const submitted = await this.dependencies.repository.updateSessionCacheReceipt(
      snapshot.partitionKey,
      touchedSession,
      snapshot.session.etag,
      leasedCache,
      snapshot.cache.etag,
      receipt,
      null,
      true
    );
    const confirmed = await this.readSnapshot(
      snapshot.partitionKey,
      operationId
    );
    if (confirmed.status !== "found" ||
        !this.matchesState(confirmed.snapshot, touchedSession, leasedCache, receipt)) {
      return { status: submitted.status === "conflict" ? "conflict" : "unavailable" };
    }

    const afterCommit = this.sample();
    if (!afterCommit) return { status: "unavailable" };
    if (afterCommit.utcEpochMs >= safeDeadline(
      touchedSession,
      leaseExpiresAtMs
    ) ||
        leaseExpiresAtMs - afterCommit.utcEpochMs <
          COMMUNITY_INTELLIGENCE_V2_MIN_WINDOW_MS) {
      await this.abortBeforeContact(handle, credentialValue, accountSnapshot);
      return { status: "conflict" };
    }
    return {
      status: "acquired",
      operation: handle,
      leaseExpiresAtMs
    };
  }

  async loadForLease(
    operation: SessionCacheOperationHandleV2,
    credentialValue: unknown,
    account: VerifiedMsalAccountV2
  ): Promise<SessionCacheCoordinationResultV2> {
    const operationSnapshot = snapshotOperation(operation);
    const accountSnapshot = snapshotAccount(account);
    if (!operationSnapshot || !accountSnapshot) {
      return { status: "malformed" };
    }
    const authorized = await this.authorize(
      credentialValue,
      accountSnapshot,
      operationSnapshot.operationId
    );
    if (authorized.status !== "authorized") return { status: authorized.status };
    const first = authorized.snapshot;
    if (!operationMatches(first, operationSnapshot) ||
        first.cache.value.status !== "leased" ||
        !first.cache.value.encryptedCache ||
        this.loadedOperations.has(operationSnapshot.operationId)) {
      return { status: "conflict" };
    }
    if (first.receipt?.value.phase !== "prepared" &&
        first.receipt?.value.phase !== "external_intent") {
      return { status: "conflict" };
    }

    const leaseDeadline = safeDeadline(
      first.session.value,
      first.cache.value.lease!.expiresAtMs
    );
    const beforeDecrypt = this.sample();
    if (!beforeDecrypt) return { status: "unavailable" };
    if (beforeDecrypt.utcEpochMs >= leaseDeadline) {
      return { status: "conflict" };
    }

    this.loadedOperations.add(operationSnapshot.operationId);
    let keepLoadedOperation = false;
    let plaintext: Buffer;
    try {
      plaintext = await decryptOAuthCredentialEnvelopeV3(
        this.dependencies.keyClient,
        this.dependencies.keyPolicy,
        first.cache.value.encryptedCache,
        aadBinding(first.session.value)
      );
    } catch {
      this.loadedOperations.delete(operationSnapshot.operationId);
      return { status: "unavailable" };
    }

    try {
      const prefix = Buffer.from(
        COMMUNITY_INTELLIGENCE_CACHE_V2_PLAINTEXT_PURPOSE,
        "utf8"
      );
      if (
        plaintext.length <= prefix.length ||
        !plaintext.subarray(0, prefix.length).equals(prefix)
      ) return { status: "malformed" };
      const payload = Buffer.from(plaintext.subarray(prefix.length));
      const payloadIsValid: boolean = validateCacheV2Payload(payload);
      if (!payloadIsValid) {
        payload.fill(0);
        return { status: "malformed" };
      }

      const afterDecrypt = await this.authorize(
        credentialValue,
        accountSnapshot,
        operationSnapshot.operationId
      );
      if (
        afterDecrypt.status !== "authorized" ||
        !operationMatches(afterDecrypt.snapshot, operationSnapshot) ||
        !this.sameSnapshotVersion(first, afterDecrypt.snapshot)
      ) {
        payload.fill(0);
        return {
          status: afterDecrypt.status === "authorized"
            ? "conflict"
            : afterDecrypt.status
        };
      }
      const finalSample = this.sample();
      if (!finalSample) {
        payload.fill(0);
        return { status: "unavailable" };
      }
      if (finalSample.utcEpochMs >= leaseDeadline) {
        payload.fill(0);
        return { status: "conflict" };
      }
      keepLoadedOperation = true;
      return { status: "loaded", operation: operationSnapshot, payload };
    } finally {
      plaintext.fill(0);
      if (!keepLoadedOperation) {
        this.loadedOperations.delete(operationSnapshot.operationId);
      }
    }
  }

  async markExternalIntent(
    operationValue: SessionCacheOperationHandleV2,
    credentialValue: unknown,
    accountValue: VerifiedMsalAccountV2
  ): Promise<SessionCacheCoordinationResultV2> {
    const operation = snapshotOperation(operationValue);
    const account = snapshotAccount(accountValue);
    if (!operation || !account) return { status: "malformed" };
    const authorized = await this.authorize(
      credentialValue,
      account,
      operation.operationId
    );
    if (authorized.status !== "authorized") return { status: authorized.status };
    const snapshot = authorized.snapshot;
    if (!operationMatches(snapshot, operation) ||
        snapshot.receipt?.value.phase !== "prepared") {
      return { status: "conflict" };
    }
    const session = snapshot.session.value;
    const cache = snapshot.cache.value;
    const receipt = snapshot.receipt.value;
    const deadline = safeDeadline(session, cache.lease!.expiresAtMs);
    if (deadline - authorized.sample.utcEpochMs <
        COMMUNITY_INTELLIGENCE_V2_MIN_WINDOW_MS) {
      const aborted = await this.abortBeforeContact(
        operation,
        credentialValue,
        account
      );
      return aborted.status === "aborted" ? { status: "conflict" } : aborted;
    }

    const next = this.nextActiveState(
      snapshot,
      authorized.sample.utcEpochMs
    );
    if (!next) return { status: "unavailable" };
    const nextReceipt: CommunityIntelligenceOperationReceiptV2 = {
      ...receipt,
      phase: "external_intent",
      updatedAtMs: authorized.sample.utcEpochMs
    };
    const submitted = await this.dependencies.repository.updateSessionCacheReceipt(
      snapshot.partitionKey,
      next.session,
      snapshot.session.etag,
      next.cache,
      snapshot.cache.etag,
      nextReceipt,
      snapshot.receipt.etag,
      false
    );
    const confirmed = await this.readSnapshot(
      snapshot.partitionKey,
      operation.operationId
    );
    if (confirmed.status !== "found" ||
        !this.matchesState(confirmed.snapshot, next.session, next.cache, nextReceipt)) {
      return { status: submitted.status === "conflict" ? "conflict" : "unavailable" };
    }
    const afterCommit = this.sample();
    if (!afterCommit) return { status: "unavailable" };
    if (afterCommit.utcEpochMs >= deadline ||
        deadline - afterCommit.utcEpochMs <
          COMMUNITY_INTELLIGENCE_V2_MIN_WINDOW_MS) {
      this.externalStartByOperation.delete(operation.operationId);
      await this.terminalizeSnapshot(
        confirmed.snapshot,
        "reauth_required",
        afterCommit.utcEpochMs
      );
      return { status: "reauth_required" };
    }
    for (const [operationId, startedAt] of this.externalStartByOperation) {
      if (!this.withinExternalBudget(afterCommit, startedAt)) {
        this.externalStartByOperation.delete(operationId);
      }
    }
    this.externalStartByOperation.set(
      operation.operationId,
      afterCommit.monotonicMs
    );
    return {
      status: "acquired",
      operation,
      leaseExpiresAtMs: cache.lease!.expiresAtMs
    };
  }

  async saveChanged(
    operationValue: SessionCacheOperationHandleV2,
    credentialValue: unknown,
    accountValue: VerifiedMsalAccountV2,
    payloadValue: Buffer,
    outcome: "known_success"
  ): Promise<SessionCacheCoordinationResultV2> {
    const operation = snapshotOperation(operationValue);
    const account = snapshotAccount(accountValue);
    if (!operation ||
        !account ||
        outcome !== "known_success" ||
        !validateCacheV2Payload(payloadValue)) {
      return { status: "malformed" };
    }
    const payload = Buffer.from(payloadValue);
    try {
      const authorized = await this.authorize(
        credentialValue,
        account,
        operation.operationId
      );
      if (authorized.status !== "authorized") return { status: authorized.status };
      const snapshot = authorized.snapshot;
      const startedAt = this.externalStartByOperation.get(operation.operationId);
      if (!operationMatches(snapshot, operation) ||
          snapshot.receipt?.value.phase !== "external_intent" ||
          startedAt === undefined) {
        return { status: "indeterminate" };
      }
      if (!this.withinExternalBudget(authorized.sample, startedAt) ||
          !this.hasCommitReserve(snapshot, authorized.sample)) {
        await this.terminalizeSnapshot(
          snapshot,
          "reauth_required",
          authorized.sample.utcEpochMs,
          "indeterminate"
        );
        return { status: "indeterminate" };
      }

      const authenticatedPayload = Buffer.concat([
        Buffer.from(COMMUNITY_INTELLIGENCE_CACHE_V2_PLAINTEXT_PURPOSE, "utf8"),
        payload
      ]);
      let encryptedCache;
      try {
        encryptedCache = await encryptOAuthCredentialEnvelopeV3(
          this.dependencies.keyClient,
          this.dependencies.keyPolicy,
          authenticatedPayload,
          aadBinding(snapshot.session.value)
        );
      } catch {
        await this.terminalizeSnapshot(
          snapshot,
          "reauth_required",
          this.sample()?.utcEpochMs ?? authorized.sample.utcEpochMs,
          "indeterminate"
        );
        return { status: "indeterminate" };
      } finally {
        authenticatedPayload.fill(0);
      }

      const beforeWrite = await this.authorize(
        credentialValue,
        account,
        operation.operationId
      );
      if (beforeWrite.status !== "authorized") {
        return { status: beforeWrite.status };
      }
      if (
        !operationMatches(beforeWrite.snapshot, operation) ||
        !this.sameSnapshotVersion(snapshot, beforeWrite.snapshot)
      ) return { status: "conflict" };
      if (!this.withinExternalBudget(beforeWrite.sample, startedAt) ||
          !this.hasCommitReserve(beforeWrite.snapshot, beforeWrite.sample)) {
        await this.terminalizeSnapshot(
          beforeWrite.snapshot,
          "reauth_required",
          beforeWrite.sample.utcEpochMs,
          "indeterminate"
        );
        return { status: "indeterminate" };
      }

      const next = this.nextActiveState(
        beforeWrite.snapshot,
        beforeWrite.sample.utcEpochMs
      );
      const cacheRevision = next &&
        increment(beforeWrite.snapshot.cache.value.revision);
      if (!next || !cacheRevision) return { status: "unavailable" };
      const nextCache: CommunityIntelligenceCacheV2 = {
        ...next.cache,
        status: "ready",
        revision: cacheRevision,
        encryptedCache,
        lease: null,
        terminalAtMs: null,
        terminalReason: null
      };
      if (!validateCacheV2Capacity(nextCache)) {
        await this.terminalizeSnapshot(
          beforeWrite.snapshot,
          "reauth_required",
          beforeWrite.sample.utcEpochMs,
          "indeterminate"
        );
        return { status: "indeterminate" };
      }
      const nextReceipt: CommunityIntelligenceOperationReceiptV2 = {
        ...beforeWrite.snapshot.receipt!.value,
        phase: "committed_changed",
        updatedAtMs: beforeWrite.sample.utcEpochMs,
        outcomeCacheRevision: cacheRevision
      };
      const deadline = safeDeadline(
        beforeWrite.snapshot.session.value,
        beforeWrite.snapshot.cache.value.lease!.expiresAtMs
      );
      if (beforeWrite.sample.utcEpochMs >= deadline) {
        await this.terminalizeSnapshot(
          beforeWrite.snapshot,
          "reauth_required",
          beforeWrite.sample.utcEpochMs,
          "indeterminate"
        );
        return { status: "indeterminate" };
      }
      const submitted = await this.dependencies.repository.updateSessionCacheReceipt(
        beforeWrite.snapshot.partitionKey,
        next.session,
        beforeWrite.snapshot.session.etag,
        nextCache,
        beforeWrite.snapshot.cache.etag,
        nextReceipt,
        beforeWrite.snapshot.receipt!.etag,
        false
      );
      const confirmed = await this.readSnapshot(
        beforeWrite.snapshot.partitionKey,
        operation.operationId
      );
      if (confirmed.status !== "found") {
        return {
          status: submitted.status === "conflict" ? "conflict" : "indeterminate"
        };
      }
      const durableReceipt = confirmed.snapshot.receipt?.value;
      if (
        !durableReceipt ||
        !receiptMatchesOperation(durableReceipt, operation) ||
        durableReceipt.phase !== "committed_changed" ||
        durableReceipt.outcomeCacheRevision !== cacheRevision
      ) return { status: "indeterminate" };
      this.loadedOperations.delete(operation.operationId);
      if (confirmed.snapshot.session.value.status !== "active") {
        this.externalStartByOperation.delete(operation.operationId);
        return {
          status: confirmed.snapshot.session.value.status === "expired"
            ? "expired"
            : confirmed.snapshot.session.value.status === "reauth_required"
              ? "reauth_required"
              : "revoked"
        };
      }
      if (confirmed.snapshot.cache.value.revision > cacheRevision) {
        this.externalStartByOperation.delete(operation.operationId);
        return {
          status: "committed_late",
          operation,
          cacheRevision,
          usable: false
        };
      }
      if (confirmed.snapshot.cache.value.revision !== cacheRevision ||
          confirmed.snapshot.cache.value.status !== "ready" ||
          exactJson(confirmed.snapshot.session.value) !== exactJson(next.session) ||
          exactJson(confirmed.snapshot.cache.value) !== exactJson(nextCache) ||
          exactJson(durableReceipt) !== exactJson(nextReceipt)) {
        return { status: "indeterminate" };
      }

      const afterCommit = this.sample();
      if (!afterCommit) return { status: "unavailable" };
      if (
        afterCommit.utcEpochMs >= deadline ||
        !this.withinExternalBudget(afterCommit, startedAt)
      ) {
        return {
          status: "committed_late",
          operation,
          cacheRevision,
          usable: false
        };
      }
      const final = await this.authorize(
        credentialValue,
        account,
        operation.operationId
      );
      if (final.status !== "authorized" ||
          final.snapshot.cache.value.revision !== cacheRevision ||
          final.snapshot.cache.value.status !== "ready" ||
          !this.sameSnapshotVersion(confirmed.snapshot, final.snapshot)) {
        if (
          final.status === "authorized" &&
          final.snapshot.cache.value.revision > cacheRevision
        ) return {
          status: "committed_late",
          operation,
          cacheRevision,
          usable: false
        };
        return {
          status: final.status === "authorized" ? "conflict" : final.status
        };
      }
      const finalSample = this.sample();
      if (!finalSample) return { status: "unavailable" };
      if (finalSample.utcEpochMs >= deadline ||
          !this.withinExternalBudget(finalSample, startedAt)) {
        return {
          status: "committed_late",
          operation,
          cacheRevision,
          usable: false
        };
      }
      return {
        status: "committed",
        operation,
        cacheRevision,
        usable: true
      };
    } finally {
      payload.fill(0);
      payloadValue.fill(0);
    }
  }

  async releaseUnchanged(
    operationValue: SessionCacheOperationHandleV2,
    credentialValue: unknown,
    accountValue: VerifiedMsalAccountV2,
    outcome: "known_success_unchanged"
  ): Promise<SessionCacheCoordinationResultV2> {
    const operation = snapshotOperation(operationValue);
    const account = snapshotAccount(accountValue);
    if (!operation ||
        !account ||
        outcome !== "known_success_unchanged") return { status: "malformed" };
    const authorized = await this.authorize(
      credentialValue,
      account,
      operation.operationId
    );
    if (authorized.status !== "authorized") return { status: authorized.status };
    const snapshot = authorized.snapshot;
    const startedAt = this.externalStartByOperation.get(operation.operationId);
    if (!operationMatches(snapshot, operation) ||
        snapshot.receipt?.value.phase !== "external_intent" ||
        startedAt === undefined) return { status: "indeterminate" };
    const deadline = safeDeadline(
      snapshot.session.value,
      snapshot.cache.value.lease!.expiresAtMs
    );
    if (!this.withinExternalBudget(authorized.sample, startedAt) ||
        authorized.sample.utcEpochMs >= deadline ||
        !this.hasCommitReserve(snapshot, authorized.sample)) {
      await this.terminalizeSnapshot(
        snapshot,
        "reauth_required",
        authorized.sample.utcEpochMs,
        "indeterminate"
      );
      return { status: "indeterminate" };
    }

    const next = this.nextActiveState(snapshot, authorized.sample.utcEpochMs);
    const cacheRevision = next && increment(snapshot.cache.value.revision);
    if (!next || !cacheRevision) return { status: "unavailable" };
    const nextCache: CommunityIntelligenceCacheV2 = {
      ...next.cache,
      status: "ready",
      revision: cacheRevision,
      lease: null
    };
    const nextReceipt: CommunityIntelligenceOperationReceiptV2 = {
      ...snapshot.receipt!.value,
      phase: "committed_unchanged",
      updatedAtMs: authorized.sample.utcEpochMs,
      outcomeCacheRevision: cacheRevision
    };
    const submitted = await this.dependencies.repository.updateSessionCacheReceipt(
      snapshot.partitionKey,
      next.session,
      snapshot.session.etag,
      nextCache,
      snapshot.cache.etag,
      nextReceipt,
      snapshot.receipt!.etag,
      false
    );
    const confirmed = await this.readSnapshot(
      snapshot.partitionKey,
      operation.operationId
    );
    if (confirmed.status !== "found") {
      return {
        status: submitted.status === "conflict" ? "conflict" : "indeterminate"
      };
    }
    const durableReceipt = confirmed.snapshot.receipt?.value;
    if (
      !durableReceipt ||
      !receiptMatchesOperation(durableReceipt, operation) ||
      durableReceipt.phase !== "committed_unchanged" ||
      durableReceipt.outcomeCacheRevision !== cacheRevision
    ) return { status: "indeterminate" };
    this.loadedOperations.delete(operation.operationId);
    if (confirmed.snapshot.session.value.status !== "active") {
      this.externalStartByOperation.delete(operation.operationId);
      return {
        status: confirmed.snapshot.session.value.status === "expired"
          ? "expired"
          : confirmed.snapshot.session.value.status === "reauth_required"
            ? "reauth_required"
            : "revoked"
      };
    }
    if (confirmed.snapshot.cache.value.revision > cacheRevision) {
      this.externalStartByOperation.delete(operation.operationId);
      return {
        status: "committed_late",
        operation,
        cacheRevision,
        usable: false
      };
    }
    if (
      confirmed.snapshot.cache.value.revision !== cacheRevision ||
      confirmed.snapshot.cache.value.status !== "ready" ||
      exactJson(confirmed.snapshot.session.value) !== exactJson(next.session) ||
      exactJson(confirmed.snapshot.cache.value) !== exactJson(nextCache) ||
      exactJson(durableReceipt) !== exactJson(nextReceipt) ||
      exactJson(confirmed.snapshot.cache.value.encryptedCache!) !==
        exactJson(snapshot.cache.value.encryptedCache!)
    ) return { status: "indeterminate" };
    const afterCommit = this.sample();
    if (!afterCommit) return { status: "unavailable" };
    if (afterCommit.utcEpochMs >= deadline ||
        !this.withinExternalBudget(afterCommit, startedAt)) {
      return {
        status: "committed_late",
        operation,
        cacheRevision,
        usable: false
      };
    }
    const final = await this.authorize(
      credentialValue,
      account,
      operation.operationId
    );
    if (final.status !== "authorized" ||
        final.snapshot.cache.value.revision !== cacheRevision ||
        !this.sameSnapshotVersion(confirmed.snapshot, final.snapshot)) {
      if (
        final.status === "authorized" &&
        final.snapshot.cache.value.revision > cacheRevision
      ) return {
        status: "committed_late",
        operation,
        cacheRevision,
        usable: false
      };
      return {
        status: final.status === "authorized" ? "conflict" : final.status
      };
    }
    const finalSample = this.sample();
    if (!finalSample) return { status: "unavailable" };
    if (finalSample.utcEpochMs >= deadline ||
        !this.withinExternalBudget(finalSample, startedAt)) {
      return {
        status: "committed_late",
        operation,
        cacheRevision,
        usable: false
      };
    }
    return {
      status: "released_unchanged",
      operation,
      cacheRevision,
      usable: true
    };
  }

  async abortBeforeContact(
    operationValue: SessionCacheOperationHandleV2,
    credentialValue: unknown,
    accountValue: VerifiedMsalAccountV2
  ): Promise<SessionCacheCoordinationResultV2> {
    const operation = snapshotOperation(operationValue);
    const account = snapshotAccount(accountValue);
    if (!operation || !account) return { status: "malformed" };
    const authorized = await this.authorize(
      credentialValue,
      account,
      operation.operationId
    );
    if (authorized.status !== "authorized") return { status: authorized.status };
    const snapshot = authorized.snapshot;
    if (!operationMatches(snapshot, operation) ||
        snapshot.receipt?.value.phase !== "prepared") {
      return { status: "conflict" };
    }
    const next = this.nextActiveState(snapshot, authorized.sample.utcEpochMs);
    const cacheRevision = next && increment(snapshot.cache.value.revision);
    if (!next || !cacheRevision) return { status: "unavailable" };
    const cache: CommunityIntelligenceCacheV2 = {
      ...next.cache,
      status: "ready",
      revision: cacheRevision,
      lease: null
    };
    const receipt: CommunityIntelligenceOperationReceiptV2 = {
      ...snapshot.receipt!.value,
      phase: "aborted_pre_contact",
      updatedAtMs: authorized.sample.utcEpochMs,
      outcomeCacheRevision: null
    };
    const submitted = await this.dependencies.repository.updateSessionCacheReceipt(
      snapshot.partitionKey,
      next.session,
      snapshot.session.etag,
      cache,
      snapshot.cache.etag,
      receipt,
      snapshot.receipt!.etag,
      false
    );
    const confirmed = await this.readSnapshot(
      snapshot.partitionKey,
      operation.operationId
    );
    if (confirmed.status !== "found" ||
        confirmed.snapshot.receipt?.value.phase !== "aborted_pre_contact" ||
        confirmed.snapshot.cache.value.status !== "ready" ||
        confirmed.snapshot.cache.value.lease !== null) {
      return { status: submitted.status === "conflict" ? "conflict" : "unavailable" };
    }
    this.externalStartByOperation.delete(operation.operationId);
    this.loadedOperations.delete(operation.operationId);
    return { status: "aborted" };
  }

  async reconcileUnknownExternalOutcome(
    operationValue: SessionCacheOperationHandleV2,
    credentialValue: unknown,
    accountValue: VerifiedMsalAccountV2
  ): Promise<SessionCacheCoordinationResultV2> {
    const operation = snapshotOperation(operationValue);
    const account = snapshotAccount(accountValue);
    if (!operation || !account) return { status: "malformed" };
    const authorized = await this.authorize(
      credentialValue,
      account,
      operation.operationId
    );
    if (authorized.status !== "authorized") return { status: authorized.status };
    const snapshot = authorized.snapshot;
    const receipt = snapshot.receipt?.value;
    if (!receipt ||
        receipt.operationId !== operation.operationId) {
      return { status: "malformed" };
    }
    if (receipt.phase === "committed_changed" ||
        receipt.phase === "committed_unchanged") {
      if (!receiptMatchesOperation(receipt, operation) ||
          receipt.outcomeCacheRevision === null) {
        return { status: "malformed" };
      }
      const current = this.sample();
      if (!current) return { status: "unavailable" };
      const deadline = receiptSafeDeadline(
        snapshot.session.value,
        receipt
      );
      const startedAt = this.externalStartByOperation.get(operation.operationId);
      if (
        current.utcEpochMs >= deadline ||
        snapshot.cache.value.revision > receipt.outcomeCacheRevision ||
        startedAt === undefined ||
        !this.withinExternalBudget(current, startedAt)
      ) {
        this.externalStartByOperation.delete(operation.operationId);
        this.loadedOperations.delete(operation.operationId);
        return {
          status: "committed_late",
          operation,
          cacheRevision: receipt.outcomeCacheRevision!,
          usable: false
        };
      }
      if (snapshot.cache.value.revision < receipt.outcomeCacheRevision) {
        return { status: "malformed" };
      }
      this.externalStartByOperation.delete(operation.operationId);
      this.loadedOperations.delete(operation.operationId);
      if (
        snapshot.cache.value.status !== "ready" ||
        snapshot.cache.value.revision !== receipt.outcomeCacheRevision
      ) return { status: "conflict" };
      return {
        status: "committed",
        operation,
        cacheRevision: receipt.outcomeCacheRevision,
        usable: true
      };
    }
    if (receipt.phase !== "external_intent" ||
        snapshot.cache.value.status !== "leased" ||
        !operationMatches(snapshot, operation)) {
      return { status: "conflict" };
    }
    const terminal = await this.terminalizeSnapshot(
      snapshot,
      "reauth_required",
      authorized.sample.utcEpochMs,
      "indeterminate"
    );
    return terminal
      ? { status: "terminalized", reason: "reauth_required" }
      : { status: "unavailable" };
  }

  async revokeSession(
    credentialValue: unknown,
    account: VerifiedMsalAccountV2
  ): Promise<SessionCacheCoordinationResultV2> {
    const credential = parseBrowserPossessionCredential(credentialValue);
    const accountSnapshot = snapshotAccount(account);
    if (!credential || !accountSnapshot) return { status: "malformed" };
    const digest = deriveBrowserPossessionDigest(credential);
    const partitionKey = deriveCoordinationPartitionKey(digest);
    for (let attempt = 0;
      attempt < MAX_REVOCATION_RECONCILIATION_ATTEMPTS;
      attempt += 1) {
      const read = await this.readSnapshot(partitionKey);
      if (read.status !== "found") return { status: read.status };
      const snapshot = read.snapshot;
      if (!equalDigest(snapshot.session.value.possessionDigest, digest) ||
          !sameAccount(snapshot.session.value, accountSnapshot)) {
        return { status: "denied" };
      }
      if (snapshot.session.value.status !== "active") {
        return snapshot.cache.value.status === "terminal" &&
          snapshot.cache.value.terminalReason
          ? {
              status: "terminalized",
              reason: snapshot.cache.value.terminalReason
            }
          : { status: "malformed" };
      }
      const sample = this.sample();
      if (!sample) return { status: "unavailable" };
      if (await this.terminalizeSnapshot(snapshot, "revoked", sample.utcEpochMs)) {
        return { status: "terminalized", reason: "revoked" };
      }
    }
    return { status: "unavailable" };
  }

  private async authorize(
    credentialValue: unknown,
    account: VerifiedMsalAccountV2,
    operationId?: CoordinationUuid
  ): Promise<AuthorizedSnapshot> {
    const credential = parseBrowserPossessionCredential(credentialValue);
    const accountSnapshot = snapshotAccount(account);
    if (!credential || !accountSnapshot) return { status: "malformed" };
    const digest = deriveBrowserPossessionDigest(credential);
    const partitionKey = deriveCoordinationPartitionKey(digest);
    const read = await this.readSnapshot(partitionKey, operationId);
    if (read.status !== "found") return { status: read.status };
    let snapshot = read.snapshot;
    if (!equalDigest(snapshot.session.value.possessionDigest, digest)) {
      return { status: "denied" };
    }
    if (snapshot.session.value.status !== "active") {
      return {
        status: snapshot.session.value.status === "expired"
          ? "expired"
          : snapshot.session.value.status === "reauth_required"
            ? "reauth_required"
            : "revoked"
      };
    }
    if (!sameAccount(snapshot.session.value, accountSnapshot)) {
      const sample = this.sample();
      if (!sample) return { status: "unavailable" };
      const latest = await this.readSnapshot(partitionKey, operationId);
      if (latest.status !== "found") return { status: latest.status };
      if (!this.sameSnapshotVersion(snapshot, latest.snapshot)) {
        return { status: "conflict" };
      }
      const success = await this.terminalizeSnapshot(
        latest.snapshot,
        "reauth_required",
        sample.utcEpochMs,
        latest.snapshot.activeReceipt?.value.phase === "external_intent"
          ? "indeterminate"
          : undefined
      );
      return { status: success ? "reauth_required" : "unavailable" };
    }

    const initialSample = this.sample();
    if (!initialSample) return { status: "unavailable" };
    if (
      initialSample.utcEpochMs < snapshot.session.value.createdAtMs ||
      initialSample.utcEpochMs < snapshot.session.value.lastActivityAtMs
    ) return { status: "conflict" };
    if (initialSample.utcEpochMs >= snapshot.session.value.idleExpiresAtMs ||
        initialSample.utcEpochMs >= snapshot.session.value.absoluteExpiresAtMs) {
      const success = await this.terminalizeSnapshot(
        snapshot,
        "expired",
        initialSample.utcEpochMs,
        snapshot.activeReceipt?.value.phase === "external_intent"
          ? "indeterminate"
          : undefined
      );
      return { status: success ? "expired" : "unavailable" };
    }

    const binding = await this.resolveBinding(accountSnapshot, "protected");
    if (binding.status === "unavailable") return { status: "unavailable" };

    const latest = await this.readSnapshot(partitionKey, operationId);
    if (latest.status !== "found") return { status: latest.status };
    if (latest.snapshot.session.value.status !== "active") {
      return {
        status: latest.snapshot.session.value.status === "expired"
          ? "expired"
          : latest.snapshot.session.value.status === "reauth_required"
            ? "reauth_required"
            : "revoked"
      };
    }
    if (!this.sameSnapshotVersion(snapshot, latest.snapshot)) {
      return { status: "conflict" };
    }
    snapshot = latest.snapshot;
    const sample = this.sample();
    if (!sample) return { status: "unavailable" };
    if (sample.utcEpochMs < snapshot.session.value.lastActivityAtMs) {
      return { status: "conflict" };
    }
    if (sample.utcEpochMs >= snapshot.session.value.idleExpiresAtMs ||
        sample.utcEpochMs >= snapshot.session.value.absoluteExpiresAtMs) {
      const expired = await this.terminalizeSnapshot(
        snapshot,
        "expired",
        sample.utcEpochMs,
        snapshot.activeReceipt?.value.phase === "external_intent"
          ? "indeterminate"
          : undefined
      );
      return { status: expired ? "expired" : "unavailable" };
    }

    if (
      binding.status !== "authorized" ||
      binding.active !== true ||
      binding.role !== "pastor" ||
      !validIdentity(binding) ||
      !sameIdentity(snapshot.session.value, {
        tenantId: binding.tenantId,
        entraObjectId: binding.entraObjectId,
        canonicalStaffId: binding.canonicalStaffId
      })
    ) {
      const terminalized = await this.terminalizeSnapshot(
        snapshot,
        "reauth_required",
        sample.utcEpochMs,
        snapshot.activeReceipt?.value.phase === "external_intent"
          ? "indeterminate"
          : undefined
      );
      return { status: terminalized ? "reauth_required" : "unavailable" };
    }
    return { status: "authorized", snapshot, sample };
  }

  private async resolveBinding(
    account: VerifiedMsalAccountV2,
    operation: "issue" | "protected"
  ): Promise<CanonicalBindingResultV2> {
    try {
      return await this.dependencies.resolveCanonicalBinding(account, operation);
    } catch {
      return { status: "unavailable" };
    }
  }

  private async readSnapshot(
    partitionKey: CoordinationPartitionKey,
    requestedOperationId?: CoordinationUuid
  ): Promise<
    | { status: "found"; snapshot: Snapshot }
    | { status: FailureStatus }
  > {
    const [sessionRead, cacheRead] = await Promise.all([
      this.dependencies.repository.readSession(partitionKey),
      this.dependencies.repository.readCache(partitionKey)
    ]);
    const sessionStatus = readStatus(sessionRead);
    if (sessionStatus) return { status: sessionStatus };
    const cacheStatus = readStatus(cacheRead);
    if (cacheStatus) return { status: cacheStatus };
    if (sessionRead.status !== "found" || cacheRead.status !== "found") {
      return { status: "unavailable" };
    }

    const activeOperationId = cacheRead.entity.value.lease?.operationId;
    let activeReceipt: Snapshot["activeReceipt"] = null;
    if (activeOperationId) {
      const receiptRead = await this.dependencies.repository.readReceipt(
        partitionKey,
        activeOperationId
      );
      if (receiptRead.status === "found") activeReceipt = receiptRead.entity;
      else if (receiptRead.status !== "missing") {
        return { status: receiptRead.status };
      }
    }
    const bundle: CommunityIntelligenceCoordinationBundleV2 = {
      partitionKey,
      session: sessionRead.entity.value,
      cache: cacheRead.entity.value,
      receipt: activeReceipt?.value ?? null
    };
    if (!isCommunityIntelligenceCoordinationBundleV2(bundle)) {
      return { status: "malformed" };
    }
    if (cacheRead.entity.value.status === "leased" && !activeReceipt) {
      return { status: "malformed" };
    }

    let receipt = activeReceipt;
    if (requestedOperationId &&
        requestedOperationId !== activeOperationId) {
      const requestedRead = await this.dependencies.repository.readReceipt(
        partitionKey,
        requestedOperationId
      );
      if (requestedRead.status !== "found") {
        return { status: requestedRead.status === "missing" ? "malformed" : requestedRead.status };
      }
      const requested = requestedRead.entity.value;
      if (
        requested.operationId !== requestedOperationId ||
        requested.sessionBindingId !== sessionRead.entity.value.sessionBindingId ||
        requested.cacheId !== cacheRead.entity.value.cacheId ||
        requested.createdAtMs < sessionRead.entity.value.createdAtMs ||
        requested.sessionEpoch > sessionRead.entity.value.epoch ||
        requested.fence > cacheRead.entity.value.fencingToken ||
        requested.updatedAtMs > cacheRead.entity.value.updatedAtMs ||
        requested.phase === "prepared" ||
        requested.phase === "external_intent" ||
        (requested.outcomeCacheRevision !== null &&
          requested.outcomeCacheRevision > cacheRead.entity.value.revision)
      ) return { status: "malformed" };
      receipt = requestedRead.entity;
    }
    return {
      status: "found",
      snapshot: {
        partitionKey,
        session: sessionRead.entity,
        cache: cacheRead.entity,
        receipt,
        activeReceipt
      }
    };
  }

  private async terminalizeSnapshot(
    snapshot: Snapshot,
    reason: CommunityIntelligenceCacheV2TerminalReason,
    now: number,
    activeReceiptPhase?: "indeterminate"
  ): Promise<boolean> {
    if (snapshot.session.value.status !== "active") {
      return snapshot.cache.value.status === "terminal" &&
        snapshot.cache.value.terminalReason === reason;
    }
    if (
      !Number.isSafeInteger(now) ||
      now < snapshot.session.value.createdAtMs ||
      now < snapshot.session.value.lastActivityAtMs ||
      now < snapshot.cache.value.updatedAtMs ||
      (snapshot.activeReceipt &&
        now < snapshot.activeReceipt.value.updatedAtMs)
    ) return false;

    const sessionRevision = increment(snapshot.session.value.revision);
    const epoch = increment(snapshot.session.value.epoch);
    const cacheRevision = increment(snapshot.cache.value.revision);
    const fence = increment(snapshot.cache.value.fencingToken);
    if (!sessionRevision || !epoch || !cacheRevision || !fence) return false;
    const status = TERMINAL_STATUS[reason];
    const session: CommunityIntelligenceSessionV2 = {
      ...snapshot.session.value,
      status,
      terminalAtMs: now,
      revokedAtMs: reason === "revoked" ? now : null,
      revision: sessionRevision,
      epoch
    };
    const cache: CommunityIntelligenceCacheV2 = {
      ...snapshot.cache.value,
      status: "terminal",
      updatedAtMs: now,
      revision: cacheRevision,
      fencingToken: fence,
      sessionEpoch: epoch,
      lease: null,
      encryptedCache: null,
      terminalAtMs: now,
      terminalReason: reason
    };
    const activeReceipt = snapshot.activeReceipt;
    const receipt = activeReceipt?.value;
    if (
      receipt &&
      (receipt.phase === "prepared" || receipt.phase === "external_intent")
    ) {
      if (activeReceiptPhase === "indeterminate" &&
          receipt.phase !== "external_intent") return false;
      const nextReceipt: CommunityIntelligenceOperationReceiptV2 = {
        ...receipt,
        phase: receipt.phase === "external_intent"
          ? activeReceiptPhase ?? "indeterminate"
          : "invalidated",
        updatedAtMs: now,
        outcomeCacheRevision: null
      };
      await this.dependencies.repository.updateSessionCacheReceipt(
        snapshot.partitionKey,
        session,
        snapshot.session.etag,
        cache,
        snapshot.cache.etag,
        nextReceipt,
        activeReceipt!.etag,
        false
      );
    } else {
      await this.dependencies.repository.updateSessionAndCache(
        snapshot.partitionKey,
        session,
        snapshot.session.etag,
        cache,
        snapshot.cache.etag,
        snapshot.receipt?.value ?? null
      );
    }
    const confirmed = await this.readSnapshot(
      snapshot.partitionKey,
      activeReceipt?.value.operationId ?? snapshot.receipt?.value.operationId
    );
    const success = confirmed.status === "found" &&
      confirmed.snapshot.session.value.status === status &&
      confirmed.snapshot.session.value.epoch === epoch &&
      confirmed.snapshot.cache.value.status === "terminal" &&
      confirmed.snapshot.cache.value.encryptedCache === null &&
      confirmed.snapshot.cache.value.terminalReason === reason;
    if (success) {
      if (activeReceipt) {
        this.externalStartByOperation.delete(activeReceipt.value.operationId);
        this.loadedOperations.delete(activeReceipt.value.operationId);
      }
    }
    return success;
  }

  private async reclaimPreparedLease(
    snapshot: Snapshot,
    now: number
  ): Promise<"committed" | FailureStatus> {
    if (
      snapshot.receipt?.value.phase !== "prepared" ||
      snapshot.cache.value.status !== "leased" ||
      (snapshot.cache.value.lease?.expiresAtMs ?? Infinity) > now
    ) return "conflict";
    const next = this.nextActiveState(snapshot, now);
    const cacheRevision = next && increment(snapshot.cache.value.revision);
    const fence = increment(snapshot.cache.value.fencingToken);
    if (!next || !cacheRevision || !fence) return "unavailable";
    const cache: CommunityIntelligenceCacheV2 = {
      ...next.cache,
      status: "ready",
      revision: cacheRevision,
      fencingToken: fence,
      lease: null
    };
    const receipt: CommunityIntelligenceOperationReceiptV2 = {
      ...snapshot.receipt.value,
      phase: "aborted_pre_contact",
      updatedAtMs: now,
      outcomeCacheRevision: null
    };
    const result = await this.dependencies.repository.updateSessionCacheReceipt(
      snapshot.partitionKey,
      next.session,
      snapshot.session.etag,
      cache,
      snapshot.cache.etag,
      receipt,
      snapshot.receipt.etag,
      false
    );
    const confirmed = await this.readSnapshot(
      snapshot.partitionKey,
      receipt.operationId
    );
    return confirmed.status === "found" &&
      confirmed.snapshot.cache.value.status === "ready" &&
      confirmed.snapshot.cache.value.lease === null &&
      confirmed.snapshot.receipt?.value.phase === "aborted_pre_contact"
      ? "committed"
      : result.status === "conflict" ? "conflict" : "unavailable";
  }

  private nextActiveState(
    snapshot: Snapshot,
    now: number
  ): { session: CommunityIntelligenceSessionV2; cache: CommunityIntelligenceCacheV2 } | null {
    const sessionRevision = increment(snapshot.session.value.revision);
    const cacheRevision = increment(snapshot.cache.value.revision);
    if (!sessionRevision || !cacheRevision ||
        now < snapshot.session.value.lastActivityAtMs ||
        now < snapshot.cache.value.updatedAtMs) return null;
    const session: CommunityIntelligenceSessionV2 = {
      ...snapshot.session.value,
      revision: sessionRevision
    };
    const cache: CommunityIntelligenceCacheV2 = {
      ...snapshot.cache.value,
      updatedAtMs: now,
      revision: cacheRevision
    };
    return { session, cache };
  }

  private operationHandle(
    partitionKey: CoordinationPartitionKey,
    session: CommunityIntelligenceSessionV2,
    cache: CommunityIntelligenceCacheV2,
    receipt: CommunityIntelligenceOperationReceiptV2
  ): SessionCacheOperationHandleV2 {
    return {
      partitionKey,
      sessionBindingId: session.sessionBindingId,
      cacheId: cache.cacheId,
      operationId: receipt.operationId,
      leaseId: receipt.leaseId,
      fence: receipt.fence,
      epoch: receipt.sessionEpoch
    };
  }

  private exactInitialState(
    snapshot: Snapshot,
    session: CommunityIntelligenceSessionV2,
    cache: CommunityIntelligenceCacheV2
  ): boolean {
    return snapshot.receipt === null &&
      exactJson(snapshot.session.value) === exactJson(session) &&
      exactJson(snapshot.cache.value) === exactJson(cache) &&
      snapshot.cache.value.status === "ready" &&
      snapshot.session.value.revision === 0 &&
      snapshot.session.value.epoch === 1 &&
      snapshot.cache.value.revision === 0 &&
      snapshot.cache.value.fencingToken === 1;
  }

  private matchesState(
    snapshot: Snapshot,
    session: CommunityIntelligenceSessionV2,
    cache: CommunityIntelligenceCacheV2,
    receipt: CommunityIntelligenceOperationReceiptV2
  ): boolean {
    return exactJson(snapshot.session.value) === exactJson(session) &&
      exactJson(snapshot.cache.value) === exactJson(cache) &&
      snapshot.receipt !== null &&
      exactJson(snapshot.receipt.value) === exactJson(receipt);
  }

  private sameSnapshotVersion(left: Snapshot, right: Snapshot): boolean {
    return left.session.etag === right.session.etag &&
      left.cache.etag === right.cache.etag &&
      left.receipt?.etag === right.receipt?.etag &&
      left.activeReceipt?.etag === right.activeReceipt?.etag &&
      exactJson(left.session.value) === exactJson(right.session.value) &&
      exactJson(left.cache.value) === exactJson(right.cache.value) &&
      JSON.stringify(left.receipt?.value ?? null) ===
        JSON.stringify(right.receipt?.value ?? null) &&
      JSON.stringify(left.activeReceipt?.value ?? null) ===
        JSON.stringify(right.activeReceipt?.value ?? null);
  }

  private withinExternalBudget(
    sample: CoordinationClockSampleV2,
    startedAtMonotonicMs: number
  ): boolean {
    const elapsed = sample.monotonicMs - startedAtMonotonicMs;
    return elapsed >= 0 &&
      elapsed <= COMMUNITY_INTELLIGENCE_V2_MAX_EXTERNAL_MS;
  }

  private hasCommitReserve(
    snapshot: Snapshot,
    sample: CoordinationClockSampleV2
  ): boolean {
    const leaseExpiry = snapshot.cache.value.lease?.expiresAtMs;
    if (!leaseExpiry) return false;
    return safeDeadline(snapshot.session.value, leaseExpiry) -
      sample.utcEpochMs >= COMMUNITY_INTELLIGENCE_V2_COMMIT_RESERVE_MS;
  }

  private sample(): CoordinationClockSampleV2 | null {
    let sample: CoordinationClockSampleV2;
    try {
      sample = this.dependencies.clock.sample();
    } catch {
      return null;
    }
    if (
      !safeClockSample(sample) ||
      sample.utcEpochMs < this.lastUtcMs ||
      sample.monotonicMs < this.lastMonotonicMs
    ) return null;
    this.lastUtcMs = sample.utcEpochMs;
    this.lastMonotonicMs = sample.monotonicMs;
    return sample;
  }

  private uuid(): CoordinationUuid | null {
    let value: CoordinationUuid;
    try {
      value = this.dependencies.generateUuid?.() ?? createCoordinationUuid();
    } catch {
      return null;
    }
    return UUID_V4.test(value) ? value : null;
  }
}
