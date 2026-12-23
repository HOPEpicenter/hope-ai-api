import {
  isOAuthEncryptedEnvelopeV3,
  type OAuthEncryptedEnvelopeV3
} from "./oauthEncryptedEnvelope.v3";

export const COMMUNITY_INTELLIGENCE_TOKEN_CACHE_SCHEMA_VERSION = 1 as const;
export const COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PURPOSE =
  "community-intelligence-msal-cache-v1" as const;
export const COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES =
  16 * 1024;
export const COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS =
  30_000;

export interface CommunityIntelligenceTokenCacheOwnerV1 {
  tenantId: string;
  entraObjectId: string;
  canonicalStaffId: string;
  sessionBindingId: string;
}

export interface CommunityIntelligenceTokenCacheLeaseV1 {
  leaseId: string;
  expiresAtMs: number;
  fencingToken: number;
}

export interface CommunityIntelligenceEncryptedTokenCacheRecordV1 {
  schemaVersion: typeof COMMUNITY_INTELLIGENCE_TOKEN_CACHE_SCHEMA_VERSION;
  purpose: typeof COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PURPOSE;
  cacheId: string;
  owner: CommunityIntelligenceTokenCacheOwnerV1;
  status: "active";
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  revision: number;
  fencingToken: number;
  lease: CommunityIntelligenceTokenCacheLeaseV1 | null;
  encryptedCache: OAuthEncryptedEnvelopeV3 | null;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPAQUE_SESSION_BINDING = /^[A-Za-z0-9_-]{43}$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function hasExactlyKeys(
  value: Record<string, unknown>,
  keys: readonly string[]
): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length &&
    actual.every(key => keys.includes(key));
}

function isCanonicalTimestamp(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
  ) {
    return false;
  }

  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) &&
    new Date(timestamp).toISOString() === value;
}

function isOwner(value: unknown): value is CommunityIntelligenceTokenCacheOwnerV1 {
  if (!isObject(value) || !hasExactlyKeys(value, [
    "tenantId",
    "entraObjectId",
    "canonicalStaffId",
    "sessionBindingId"
  ])) {
    return false;
  }

  return typeof value.tenantId === "string" &&
    UUID.test(value.tenantId) &&
    typeof value.entraObjectId === "string" &&
    UUID.test(value.entraObjectId) &&
    typeof value.sessionBindingId === "string" &&
    OPAQUE_SESSION_BINDING.test(value.sessionBindingId) &&
    typeof value.canonicalStaffId === "string" &&
    value.canonicalStaffId.length > 0 &&
    value.canonicalStaffId.length <= 256 &&
    value.canonicalStaffId === value.canonicalStaffId.trim() &&
    !/[\r\n]/.test(value.canonicalStaffId);
}

function isLease(
  value: unknown,
  fencingToken: number,
  expiresAtMs: number
): value is CommunityIntelligenceTokenCacheLeaseV1 {
  return isObject(value) &&
    hasExactlyKeys(value, ["leaseId", "expiresAtMs", "fencingToken"]) &&
    typeof value.leaseId === "string" &&
    UUID.test(value.leaseId) &&
    Number.isSafeInteger(value.expiresAtMs) &&
    Number(value.expiresAtMs) > 0 &&
    Number(value.expiresAtMs) <= expiresAtMs &&
    value.fencingToken === fencingToken;
}

function isWithinSerializedRecordLimit(value: unknown): boolean {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" &&
      serialized.length <=
        COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS;
  } catch {
    return false;
  }
}

export function isCommunityIntelligenceEncryptedTokenCacheRecordV1(
  value: unknown
): value is CommunityIntelligenceEncryptedTokenCacheRecordV1 {
  if (!isObject(value) || !hasExactlyKeys(value, [
    "schemaVersion",
    "purpose",
    "cacheId",
    "owner",
    "status",
    "createdAt",
    "updatedAt",
    "expiresAt",
    "revision",
    "fencingToken",
    "lease",
    "encryptedCache"
  ])) {
    return false;
  }

  if (
    value.schemaVersion !== COMMUNITY_INTELLIGENCE_TOKEN_CACHE_SCHEMA_VERSION ||
    value.purpose !== COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PURPOSE ||
    typeof value.cacheId !== "string" ||
    !UUID.test(value.cacheId) ||
    !isOwner(value.owner) ||
    value.status !== "active" ||
    !isCanonicalTimestamp(value.createdAt) ||
    !isCanonicalTimestamp(value.updatedAt) ||
    !isCanonicalTimestamp(value.expiresAt) ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 0 ||
    !Number.isSafeInteger(value.fencingToken) ||
    Number(value.fencingToken) < 1
  ) {
    return false;
  }

  const createdAt = Date.parse(value.createdAt);
  const updatedAt = Date.parse(value.updatedAt);
  const expiresAt = Date.parse(value.expiresAt);
  if (createdAt > updatedAt || updatedAt >= expiresAt) return false;

  if (
    value.lease !== null &&
    !isLease(value.lease, Number(value.fencingToken), expiresAt)
  ) {
    return false;
  }

  if (
    value.encryptedCache !== null &&
    !isOAuthEncryptedEnvelopeV3(value.encryptedCache)
  ) {
    return false;
  }

  return (value.lease !== null || value.encryptedCache !== null) &&
    isWithinSerializedRecordLimit(value);
}
