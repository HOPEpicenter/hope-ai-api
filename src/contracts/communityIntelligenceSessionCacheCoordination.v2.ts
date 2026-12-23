import { createHash, randomBytes, randomUUID } from "node:crypto";

import {
  isOAuthEncryptedEnvelopeV3,
  type OAuthEncryptedEnvelopeV3
} from "./oauthEncryptedEnvelope.v3";

const brand: unique symbol = Symbol("communityIntelligenceCoordinationV2");

export type BrowserPossessionCredential =
  string & { readonly [brand]: "BrowserPossessionCredential" };
export type BrowserPossessionDigest =
  string & { readonly [brand]: "BrowserPossessionDigest" };
export type CoordinationPartitionKey =
  string & { readonly [brand]: "CoordinationPartitionKey" };
export type InternalSessionBindingId =
  string & { readonly [brand]: "InternalSessionBindingId" };
export type CoordinationUuid =
  string & { readonly [brand]: "CoordinationUuid" };

export const COMMUNITY_INTELLIGENCE_COORDINATION_V2_TABLE =
  "CommunityIntelligenceCoordinationV2";
export const COMMUNITY_INTELLIGENCE_COORDINATION_V2_SESSION_ROW = "session";
export const COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW = "cache";
export const COMMUNITY_INTELLIGENCE_COORDINATION_V2_PARTITION_PREFIX = "ci2_";
export const COMMUNITY_INTELLIGENCE_SESSION_V2_PURPOSE =
  "community-intelligence-session-v2" as const;
export const COMMUNITY_INTELLIGENCE_CACHE_V2_PURPOSE =
  "community-intelligence-msal-cache-v2" as const;
export const COMMUNITY_INTELLIGENCE_OPERATION_V2_PURPOSE =
  "community-intelligence-msal-operation-v2" as const;
export const COMMUNITY_INTELLIGENCE_CACHE_V2_PLAINTEXT_PURPOSE =
  "HOPE-COMMUNITY-INTELLIGENCE-MSAL-CACHE-V2\0";

export const COMMUNITY_INTELLIGENCE_V2_IDLE_MS = 30 * 60 * 1000;
export const COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS = 8 * 60 * 60 * 1000;
export const COMMUNITY_INTELLIGENCE_V2_MAX_LEASE_MS = 30_000;
export const COMMUNITY_INTELLIGENCE_V2_SAFE_MARGIN_MS = 2_000;
export const COMMUNITY_INTELLIGENCE_V2_MIN_WINDOW_MS = 15_000;
export const COMMUNITY_INTELLIGENCE_V2_MAX_EXTERNAL_MS = 10_000;
export const COMMUNITY_INTELLIGENCE_V2_COMMIT_RESERVE_MS = 5_000;
export const COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES = 16 * 1024;
export const COMMUNITY_INTELLIGENCE_V2_MAX_SESSION_JSON_CODE_UNITS = 8_000;
export const COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS = 30_000;
export const COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_ENVELOPE_CODE_UNITS = 26_000;
export const COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_METADATA_CODE_UNITS = 4_000;
export const COMMUNITY_INTELLIGENCE_V2_MAX_CIPHERTEXT_CODE_UNITS = 22_000;
export const COMMUNITY_INTELLIGENCE_V2_MAX_WRAPPED_KEY_CODE_UNITS = 1_366;
export const COMMUNITY_INTELLIGENCE_V2_MAX_RECEIPT_JSON_CODE_UNITS = 2_048;
export const COMMUNITY_INTELLIGENCE_V2_MAX_TRANSACTION_WIRE_BYTES = 256 * 1024;
export const COMMUNITY_INTELLIGENCE_V2_MAX_KEY_REFERENCE_CODE_UNITS = 512;
export const COMMUNITY_INTELLIGENCE_V2_MAX_WRAPPED_KEY_BYTES = 1_024;

export type CommunityIntelligenceSessionV2Status =
  | "active"
  | "revoked"
  | "expired"
  | "reauth_required";

export interface CommunityIntelligenceSessionV2 {
  schemaVersion: 2;
  purpose: typeof COMMUNITY_INTELLIGENCE_SESSION_V2_PURPOSE;
  sessionBindingId: InternalSessionBindingId;
  possessionDigest: BrowserPossessionDigest;
  cacheId: CoordinationUuid;
  tenantId: string;
  entraObjectId: string;
  canonicalStaffId: string;
  msalHomeAccountId: string;
  status: CommunityIntelligenceSessionV2Status;
  createdAtMs: number;
  lastActivityAtMs: number;
  idleExpiresAtMs: number;
  absoluteExpiresAtMs: number;
  terminalAtMs: number | null;
  revokedAtMs: number | null;
  revision: number;
  epoch: number;
}

export function isCoordinationPartitionKey(
  value: unknown
): value is CoordinationPartitionKey {
  return typeof value === "string" && /^ci2_[0-9a-f]{64}$/.test(value);
}

export interface CommunityIntelligenceCacheV2Owner {
  tenantId: string;
  entraObjectId: string;
  canonicalStaffId: string;
  sessionBindingId: InternalSessionBindingId;
}

export interface CommunityIntelligenceCacheV2Lease {
  leaseId: CoordinationUuid;
  operationId: CoordinationUuid;
  expiresAtMs: number;
  fence: number;
  sessionEpoch: number;
}

export type CommunityIntelligenceCacheV2Status =
  | "ready"
  | "leased"
  | "terminal";

export type CommunityIntelligenceCacheV2TerminalReason =
  | "revoked"
  | "expired"
  | "reauth_required";

export interface CommunityIntelligenceCacheV2 {
  schemaVersion: 2;
  purpose: typeof COMMUNITY_INTELLIGENCE_CACHE_V2_PURPOSE;
  cacheId: CoordinationUuid;
  owner: CommunityIntelligenceCacheV2Owner;
  status: CommunityIntelligenceCacheV2Status;
  createdAtMs: number;
  updatedAtMs: number;
  absoluteExpiresAtMs: number;
  revision: number;
  fencingToken: number;
  sessionEpoch: number;
  lease: CommunityIntelligenceCacheV2Lease | null;
  encryptedCache: OAuthEncryptedEnvelopeV3 | null;
  terminalAtMs: number | null;
  terminalReason: CommunityIntelligenceCacheV2TerminalReason | null;
}

export type CommunityIntelligenceOperationV2Phase =
  | "prepared"
  | "external_intent"
  | "committed_changed"
  | "committed_unchanged"
  | "aborted_pre_contact"
  | "invalidated"
  | "indeterminate";

export interface CommunityIntelligenceOperationReceiptV2 {
  schemaVersion: 2;
  purpose: typeof COMMUNITY_INTELLIGENCE_OPERATION_V2_PURPOSE;
  operationId: CoordinationUuid;
  sessionBindingId: InternalSessionBindingId;
  cacheId: CoordinationUuid;
  sessionEpoch: number;
  fence: number;
  leaseId: CoordinationUuid;
  phase: CommunityIntelligenceOperationV2Phase;
  createdAtMs: number;
  updatedAtMs: number;
  outcomeCacheRevision: number | null;
}

export interface CommunityIntelligenceCoordinationOwnerV2 {
  tenantId: string;
  entraObjectId: string;
  canonicalStaffId: string;
  msalHomeAccountId: string;
}

export interface CommunityIntelligenceCoordinationBundleV2 {
  partitionKey: CoordinationPartitionKey;
  session: CommunityIntelligenceSessionV2;
  cache: CommunityIntelligenceCacheV2;
  receipt: CommunityIntelligenceOperationReceiptV2 | null;
}

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CREDENTIAL = /^[A-Za-z0-9_-]{43}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const STAFF_ID = /^[^\r\n\u0000-\u001f\u007f]{1,256}$/;
const ACCOUNT_ID = /^[^\r\n\u0000-\u001f\u007f]{1,512}$/;
const SAFE_TIME_MAX = 8_640_000_000_000_000;
const SESSION_KEYS = [
  "schemaVersion", "purpose", "sessionBindingId", "possessionDigest",
  "cacheId", "tenantId", "entraObjectId", "canonicalStaffId",
  "msalHomeAccountId", "status", "createdAtMs", "lastActivityAtMs",
  "idleExpiresAtMs", "absoluteExpiresAtMs", "terminalAtMs", "revokedAtMs",
  "revision", "epoch"
] as const;
const CACHE_KEYS = [
  "schemaVersion", "purpose", "cacheId", "owner", "status", "createdAtMs",
  "updatedAtMs", "absoluteExpiresAtMs", "revision", "fencingToken",
  "sessionEpoch", "lease", "encryptedCache", "terminalAtMs", "terminalReason"
] as const;
const OWNER_KEYS = [
  "tenantId", "entraObjectId", "canonicalStaffId", "sessionBindingId"
] as const;
const LEASE_KEYS = [
  "leaseId", "operationId", "expiresAtMs", "fence", "sessionEpoch"
] as const;
const RECEIPT_KEYS = [
  "schemaVersion", "purpose", "operationId", "sessionBindingId", "cacheId",
  "sessionEpoch", "fence", "leaseId", "phase", "createdAtMs", "updatedAtMs",
  "outcomeCacheRevision"
] as const;

function objectWithExactKeys(
  value: unknown,
  keys: readonly string[]
): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value);
  return actual.length === keys.length &&
    actual.every(key => keys.includes(key));
}

function safeInteger(value: unknown, minimum = 0): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= SAFE_TIME_MAX;
}

function validUuid(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function validUuidV4(value: unknown): value is string {
  return typeof value === "string" && UUID_V4.test(value);
}

function validOpaqueReference(value: unknown): value is string {
  if (typeof value !== "string" || !CREDENTIAL.test(value)) return false;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value;
}

function validAccountId(value: unknown): value is string {
  return typeof value === "string" &&
    ACCOUNT_ID.test(value) &&
    value === value.trim();
}

function validIdentity(value: {
  tenantId?: unknown;
  entraObjectId?: unknown;
  canonicalStaffId?: unknown;
  msalHomeAccountId?: unknown;
}): boolean {
  return typeof value.tenantId === "string" &&
    validUuid(value.tenantId) &&
    typeof value.entraObjectId === "string" &&
    validUuid(value.entraObjectId) &&
    typeof value.canonicalStaffId === "string" &&
    STAFF_ID.test(value.canonicalStaffId) &&
    value.canonicalStaffId === value.canonicalStaffId.trim() &&
    (value.msalHomeAccountId === undefined ||
      validAccountId(value.msalHomeAccountId));
}

function validOwner(value: unknown): value is CommunityIntelligenceCacheV2Owner {
  if (!objectWithExactKeys(value, OWNER_KEYS)) return false;
  return validIdentity(value) &&
    validOpaqueReference(value.sessionBindingId);
}

function validLease(value: unknown): value is CommunityIntelligenceCacheV2Lease {
  return objectWithExactKeys(value, LEASE_KEYS) &&
    validUuidV4(value.leaseId) &&
    validUuidV4(value.operationId) &&
    safeInteger(value.expiresAtMs, 1) &&
    safeInteger(value.fence, 1) &&
    safeInteger(value.sessionEpoch, 1);
}

export function createBrowserPossessionCredential(): BrowserPossessionCredential {
  return randomBytes(32).toString("base64url") as BrowserPossessionCredential;
}

export function parseBrowserPossessionCredential(
  value: unknown
): BrowserPossessionCredential | null {
  if (typeof value !== "string" || !CREDENTIAL.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === 32 && decoded.toString("base64url") === value
    ? value as BrowserPossessionCredential
    : null;
}

export function parseInternalSessionBindingId(
  value: unknown
): InternalSessionBindingId | null {
  return validOpaqueReference(value)
    ? value as InternalSessionBindingId
    : null;
}

export function deriveBrowserPossessionDigest(
  credential: BrowserPossessionCredential
): BrowserPossessionDigest {
  const parsed = parseBrowserPossessionCredential(credential);
  if (!parsed) throw new Error("INVALID_BROWSER_POSSESSION_CREDENTIAL");
  const decoded = Buffer.from(parsed, "base64url");
  return createHash("sha256")
    .update("HOPE-CI-BROWSER-POSSESSION-V1", "ascii")
    .update(Buffer.from([0]))
    .update(decoded)
    .digest("hex") as BrowserPossessionDigest;
}

export function createInternalSessionBindingId(): InternalSessionBindingId {
  return randomBytes(32).toString("base64url") as InternalSessionBindingId;
}

export function createCoordinationUuid(): CoordinationUuid {
  return randomUUID() as CoordinationUuid;
}

export function deriveCoordinationPartitionKey(
  digest: BrowserPossessionDigest
): CoordinationPartitionKey {
  if (!DIGEST.test(digest)) throw new Error("INVALID_POSSESSION_DIGEST");
  return `${COMMUNITY_INTELLIGENCE_COORDINATION_V2_PARTITION_PREFIX}${digest}` as CoordinationPartitionKey;
}

export function isCommunityIntelligenceSessionV2(
  value: unknown
): value is CommunityIntelligenceSessionV2 {
  if (!objectWithExactKeys(value, SESSION_KEYS)) return false;
  if (
    value.schemaVersion !== 2 ||
    value.purpose !== COMMUNITY_INTELLIGENCE_SESSION_V2_PURPOSE ||
    !validOpaqueReference(value.sessionBindingId) ||
    typeof value.possessionDigest !== "string" ||
    !DIGEST.test(value.possessionDigest) ||
    !validUuidV4(value.cacheId) ||
    !validIdentity(value) ||
    !validAccountId(value.msalHomeAccountId) ||
    !safeInteger(value.createdAtMs) ||
    !safeInteger(value.lastActivityAtMs) ||
    !safeInteger(value.idleExpiresAtMs) ||
    !safeInteger(value.absoluteExpiresAtMs) ||
    !safeInteger(value.revision) ||
    !safeInteger(value.epoch, 1) ||
    value.createdAtMs > value.lastActivityAtMs ||
    value.lastActivityAtMs >= value.absoluteExpiresAtMs ||
    value.absoluteExpiresAtMs !==
      value.createdAtMs + COMMUNITY_INTELLIGENCE_V2_ABSOLUTE_MS ||
    value.idleExpiresAtMs !== Math.min(
      value.lastActivityAtMs + COMMUNITY_INTELLIGENCE_V2_IDLE_MS,
      value.absoluteExpiresAtMs
    )
  ) return false;

  if (value.status === "active") {
    return value.terminalAtMs === null && value.revokedAtMs === null;
  }
  if (
    value.status !== "revoked" &&
    value.status !== "expired" &&
    value.status !== "reauth_required"
  ) return false;
  if (!safeInteger(value.terminalAtMs) ||
      value.terminalAtMs < value.createdAtMs ||
      value.terminalAtMs < value.lastActivityAtMs) return false;
  if (value.status === "revoked") {
    return value.revokedAtMs === value.terminalAtMs;
  }
  if (value.revokedAtMs !== null) return false;
  return value.status !== "expired" ||
    value.terminalAtMs >= Math.min(
      value.idleExpiresAtMs,
      value.absoluteExpiresAtMs
    );
}

export function isCommunityIntelligenceCacheV2(
  value: unknown
): value is CommunityIntelligenceCacheV2 {
  if (!objectWithExactKeys(value, CACHE_KEYS)) return false;
  if (
    value.schemaVersion !== 2 ||
    value.purpose !== COMMUNITY_INTELLIGENCE_CACHE_V2_PURPOSE ||
    !validUuidV4(value.cacheId) ||
    !validOwner(value.owner) ||
    !safeInteger(value.createdAtMs) ||
    !safeInteger(value.updatedAtMs) ||
    !safeInteger(value.absoluteExpiresAtMs) ||
    !safeInteger(value.revision) ||
    !safeInteger(value.fencingToken, 1) ||
    !safeInteger(value.sessionEpoch, 1) ||
    value.createdAtMs > value.updatedAtMs ||
    (value.encryptedCache !== null &&
      !isOAuthEncryptedEnvelopeV3(value.encryptedCache))
  ) return false;

  if (value.status === "ready") {
    return value.lease === null &&
      value.encryptedCache !== null &&
      value.terminalAtMs === null &&
      value.terminalReason === null &&
      value.updatedAtMs < value.absoluteExpiresAtMs;
  }
  if (value.status === "leased") {
    return validLease(value.lease) &&
      value.lease.fence === value.fencingToken &&
      value.lease.sessionEpoch === value.sessionEpoch &&
      value.encryptedCache !== null &&
      value.terminalAtMs === null &&
      value.terminalReason === null &&
      value.updatedAtMs < value.absoluteExpiresAtMs;
  }
  if (value.status !== "terminal") return false;
  return value.lease === null &&
    value.encryptedCache === null &&
    safeInteger(value.terminalAtMs) &&
    value.updatedAtMs <= value.terminalAtMs &&
    value.createdAtMs <= value.terminalAtMs &&
    value.terminalReason !== null &&
    (
      value.terminalReason === "revoked" ||
      value.terminalReason === "expired" ||
      value.terminalReason === "reauth_required"
    );
}

export function isCommunityIntelligenceOperationReceiptV2(
  value: unknown
): value is CommunityIntelligenceOperationReceiptV2 {
  if (!objectWithExactKeys(value, RECEIPT_KEYS)) return false;
  if (
    value.schemaVersion !== 2 ||
    value.purpose !== COMMUNITY_INTELLIGENCE_OPERATION_V2_PURPOSE ||
    !validUuidV4(value.operationId) ||
    !validOpaqueReference(value.sessionBindingId) ||
    !validUuidV4(value.cacheId) ||
    !safeInteger(value.sessionEpoch, 1) ||
    !safeInteger(value.fence, 1) ||
    !validUuidV4(value.leaseId) ||
    !safeInteger(value.createdAtMs) ||
    !safeInteger(value.updatedAtMs) ||
    value.updatedAtMs < value.createdAtMs ||
    !(
      value.phase === "prepared" ||
      value.phase === "external_intent" ||
      value.phase === "committed_changed" ||
      value.phase === "committed_unchanged" ||
      value.phase === "aborted_pre_contact" ||
      value.phase === "invalidated" ||
      value.phase === "indeterminate"
    )
  ) return false;

  if (value.phase === "committed_changed" ||
      value.phase === "committed_unchanged") {
    return safeInteger(value.outcomeCacheRevision, 1);
  }
  return value.outcomeCacheRevision === null;
}

export function isCommunityIntelligenceCoordinationBundleV2(
  value: unknown
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const bundle = value as CommunityIntelligenceCoordinationBundleV2;
  const { partitionKey, session, cache, receipt } = bundle;
  if (
    !isCommunityIntelligenceSessionV2(session) ||
    !isCommunityIntelligenceCacheV2(cache) ||
    deriveCoordinationPartitionKey(session.possessionDigest) !== partitionKey ||
    session.cacheId !== cache.cacheId ||
    session.sessionBindingId !== cache.owner.sessionBindingId ||
    session.tenantId !== cache.owner.tenantId ||
    session.entraObjectId !== cache.owner.entraObjectId ||
    session.canonicalStaffId !== cache.owner.canonicalStaffId ||
    session.absoluteExpiresAtMs !== cache.absoluteExpiresAtMs ||
    session.epoch !== cache.sessionEpoch
  ) return false;

  if (session.status === "active") {
    if (cache.status === "terminal") return false;
  } else if (
    cache.status !== "terminal" ||
    cache.terminalAtMs !== session.terminalAtMs ||
    cache.terminalReason !== session.status
  ) return false;

  if (cache.status !== "leased") return receipt === null ||
    isCommunityIntelligenceOperationReceiptV2(receipt) &&
    receipt.sessionBindingId === session.sessionBindingId &&
    receipt.cacheId === cache.cacheId &&
    receipt.createdAtMs >= session.createdAtMs &&
    receipt.sessionEpoch <= session.epoch &&
    receipt.fence <= cache.fencingToken &&
    receipt.updatedAtMs <= cache.updatedAtMs &&
    receipt.phase !== "prepared" &&
    receipt.phase !== "external_intent";

  return receipt !== null &&
    isCommunityIntelligenceOperationReceiptV2(receipt) &&
    (receipt.phase === "prepared" || receipt.phase === "external_intent") &&
    receipt.sessionBindingId === session.sessionBindingId &&
    receipt.cacheId === cache.cacheId &&
    receipt.operationId === cache.lease?.operationId &&
    receipt.leaseId === cache.lease?.leaseId &&
    receipt.fence === cache.lease?.fence &&
    receipt.sessionEpoch === session.epoch &&
    receipt.createdAtMs >= session.createdAtMs &&
    receipt.createdAtMs <= cache.updatedAtMs &&
    typeof cache.lease?.expiresAtMs === "number" &&
    cache.lease.expiresAtMs > receipt.createdAtMs &&
    cache.lease.expiresAtMs <=
      Math.min(receipt.createdAtMs + COMMUNITY_INTELLIGENCE_V2_MAX_LEASE_MS,
        session.idleExpiresAtMs - COMMUNITY_INTELLIGENCE_V2_SAFE_MARGIN_MS,
        session.absoluteExpiresAtMs - COMMUNITY_INTELLIGENCE_V2_SAFE_MARGIN_MS);
}

export function serializeStrictV2Record(
  value: object,
  maximumCodeUnits: number
): string | null {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" &&
      serialized.length <= maximumCodeUnits
      ? serialized
      : null;
  } catch {
    return null;
  }
}

export function parseStrictV2Record(
  serialized: unknown,
  maximumCodeUnits: number
): unknown | null {
  if (typeof serialized !== "string" ||
      serialized.length > maximumCodeUnits) return null;
  try {
    const parsed: unknown = JSON.parse(serialized);
    return JSON.stringify(parsed) === serialized ? parsed : null;
  } catch {
    return null;
  }
}

export function validateCacheV2Capacity(
  record: CommunityIntelligenceCacheV2
): boolean {
  if (!isCommunityIntelligenceCacheV2(record)) return false;
  const recordJson = serializeStrictV2Record(
    record,
    COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS
  );
  if (!recordJson) return false;
  const envelopeJson = record.encryptedCache === null
    ? null
    : JSON.stringify(record.encryptedCache);
  const envelope = record.encryptedCache;
  if (
    envelopeJson !== null &&
    envelopeJson.length >
    COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_ENVELOPE_CODE_UNITS
  ) return false;
  if (envelope && (
    envelope.ciphertext.length >
    COMMUNITY_INTELLIGENCE_V2_MAX_CIPHERTEXT_CODE_UNITS ||
    Buffer.from(envelope.ciphertext, "base64url").length >
    COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES +
      Buffer.byteLength(COMMUNITY_INTELLIGENCE_CACHE_V2_PLAINTEXT_PURPOSE, "utf8") ||
    envelope.wrappedDataKey.length >
    COMMUNITY_INTELLIGENCE_V2_MAX_WRAPPED_KEY_CODE_UNITS ||
    envelope.keyReference.length >
    COMMUNITY_INTELLIGENCE_V2_MAX_KEY_REFERENCE_CODE_UNITS
  )) return false;
  const metadata = {
    ...record,
    encryptedCache: null
  };
  const metadataLength = JSON.stringify(metadata).length -
    (record.encryptedCache === null ? 0 : 4);
  return metadataLength <=
    COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_METADATA_CODE_UNITS;
}

export function validateCacheV2Payload(payload: unknown): payload is Buffer {
  return Buffer.isBuffer(payload) &&
    payload.length > 0 &&
    payload.length <= COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES;
}

export function operationRowKey(operationId: CoordinationUuid): string {
  if (!validUuidV4(operationId)) throw new Error("INVALID_OPERATION_ID");
  return `op_${operationId}`;
}

export function isCoordinationUuid(value: unknown): value is CoordinationUuid {
  return validUuidV4(value);
}
