import { createHash } from "node:crypto";

import {
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES,
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS,
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PURPOSE,
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_SCHEMA_VERSION,
  isCommunityIntelligenceEncryptedTokenCacheRecordV1,
  type CommunityIntelligenceEncryptedTokenCacheRecordV1,
  type CommunityIntelligenceTokenCacheLeaseV1,
  type CommunityIntelligenceTokenCacheOwnerV1
} from "../contracts/communityIntelligenceEncryptedTokenCache.v1";
import type { OAuthEncryptedEnvelopeV3 } from "../contracts/oauthEncryptedEnvelope.v3";
import {
  encryptOAuthCredentialEnvelopeV3,
  decryptOAuthCredentialEnvelopeV3
} from "../services/authorization/oauthEncryptedEnvelopeV3Coordinator";
import type {
  OAuthEncryptedAadBindingV1
} from "../contracts/oauthEncryptedEnvelope.v2";
import type {
  OAuthKeyWrapClient,
  OAuthKeyWrapPolicy
} from "../services/authorization/oauthKeyVaultWrapping";
import type {
  CommunityIntelligenceSessionRepository,
  CommunityIntelligenceSyntheticIdentity
} from "./communityIntelligenceSessionRepository";

export const COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION =
  "COMMUNITY_INTELLIGENCE_TOKEN_CACHE_V1";
export const COMMUNITY_INTELLIGENCE_TOKEN_CACHE_LEASE_MS = 30_000;

export interface CommunityIntelligenceTokenCacheEntity {
  partitionKey: string;
  rowKey: string;
  recordJson: string;
  etag: string;
}

export type CommunityIntelligenceTokenCacheWriteEntity = Pick<
  CommunityIntelligenceTokenCacheEntity,
  "partitionKey" | "rowKey" | "recordJson"
>;

export interface CommunityIntelligenceTokenCacheTablePort {
  getEntity(
    partitionKey: string,
    rowKey: string
  ): Promise<CommunityIntelligenceTokenCacheEntity>;
  createEntity(
    entity: CommunityIntelligenceTokenCacheWriteEntity
  ): Promise<unknown>;
  updateEntity(
    entity: CommunityIntelligenceTokenCacheWriteEntity,
    mode: "Replace",
    options: { etag: string }
  ): Promise<unknown>;
}

export interface CommunityIntelligenceTokenCacheRefreshLease {
  cacheId: string;
  owner: CommunityIntelligenceTokenCacheOwnerV1;
  lease: CommunityIntelligenceTokenCacheLeaseV1;
  revision: number;
  expectedEtag: string;
}

export type CommunityIntelligenceTokenCacheFailure =
  | "conflict"
  | "denied"
  | "expired"
  | "malformed"
  | "missing"
  | "revoked"
  | "unavailable";

export type CommunityIntelligenceTokenCacheAcquireResult =
  | {
      status: "acquired";
      lease: CommunityIntelligenceTokenCacheRefreshLease;
    }
  | { status: CommunityIntelligenceTokenCacheFailure };

export type CommunityIntelligenceTokenCacheSaveResult =
  | {
      status: "saved";
      revision: number;
      fencingToken: number;
    }
  | { status: CommunityIntelligenceTokenCacheFailure };

export type CommunityIntelligenceTokenCacheReadResult =
  | {
      status: "active";
      payload: Buffer;
      revision: number;
      fencingToken: number;
    }
  | { status: CommunityIntelligenceTokenCacheFailure };

type CacheRead =
  | { status: "found"; entity: CommunityIntelligenceTokenCacheEntity; record: CommunityIntelligenceEncryptedTokenCacheRecordV1 }
  | { status: CommunityIntelligenceTokenCacheFailure };

type AuthorizedSession =
  | {
      status: "authorized";
      owner: CommunityIntelligenceTokenCacheOwnerV1;
      expiresAtMs: number;
      now: number;
    }
  | { status: CommunityIntelligenceTokenCacheFailure };

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPAQUE_SESSION_BINDING = /^[A-Za-z0-9_-]{43}$/;
const CACHE_DOMAIN = Buffer.from(
  "HOPE-COMMUNITY-INTELLIGENCE-MSAL-CACHE-V1\0",
  "utf8"
);

function validIdentity(
  value: CommunityIntelligenceSyntheticIdentity
): CommunityIntelligenceSyntheticIdentity | null {
  if (!value || typeof value !== "object") return null;
  const snapshot = {
    tenantId: value.tenantId,
    entraObjectId: value.entraObjectId,
    canonicalStaffId: value.canonicalStaffId
  };
  if (
    typeof snapshot.tenantId !== "string" ||
    !UUID.test(snapshot.tenantId) ||
    typeof snapshot.entraObjectId !== "string" ||
    !UUID.test(snapshot.entraObjectId) ||
    typeof snapshot.canonicalStaffId !== "string" ||
    snapshot.canonicalStaffId.length === 0 ||
    snapshot.canonicalStaffId.length > 256 ||
    snapshot.canonicalStaffId !== snapshot.canonicalStaffId.trim() ||
    /[\r\n]/.test(snapshot.canonicalStaffId)
  ) {
    return null;
  }
  return snapshot;
}

function sameOwner(
  left: CommunityIntelligenceTokenCacheOwnerV1,
  right: CommunityIntelligenceTokenCacheOwnerV1
): boolean {
  return left.tenantId === right.tenantId &&
    left.entraObjectId === right.entraObjectId &&
    left.canonicalStaffId === right.canonicalStaffId &&
    left.sessionBindingId === right.sessionBindingId;
}

function isOwner(
  value: CommunityIntelligenceTokenCacheOwnerV1,
  identity: CommunityIntelligenceSyntheticIdentity,
  sessionBindingId: string
): boolean {
  return value.tenantId === identity.tenantId &&
    value.entraObjectId === identity.entraObjectId &&
    value.canonicalStaffId === identity.canonicalStaffId &&
    value.sessionBindingId === sessionBindingId;
}

function storageStatus(error: unknown): number {
  if (!error || typeof error !== "object") return 0;
  const value = error as { statusCode?: unknown; status?: unknown };
  return Number(value.statusCode ?? value.status ?? 0);
}

function storageFailure(error: unknown): CommunityIntelligenceTokenCacheFailure {
  const status = storageStatus(error);
  if (status === 404) return "missing";
  if (status === 409 || status === 412) return "conflict";
  return "unavailable";
}

function bindingFor(
  cacheId: string,
  owner: CommunityIntelligenceTokenCacheOwnerV1
): OAuthEncryptedAadBindingV1 {
  // V3 accepts UUIDs for every AAD identifier; hash opaque canonical IDs
  // into separate UUID-shaped namespaces while retaining exact IDs in the owner record.
  const aadIdentifier = (namespace: string, value: string): string => {
    const bytes = createHash("sha256")
      .update(`hope-ci-cache-aad-v1\0${namespace}\0${value}`, "utf8")
      .digest()
      .subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };

  return {
    credentialId: cacheId,
    tenantId: owner.tenantId,
    entraObjectId: owner.entraObjectId,
    canonicalStaffId: aadIdentifier("canonical-staff", owner.canonicalStaffId),
    sessionBindingId: aadIdentifier("session", owner.sessionBindingId)
  };
}

function cacheRecordJson(
  record: CommunityIntelligenceEncryptedTokenCacheRecordV1
): string | null {
  if (!isCommunityIntelligenceEncryptedTokenCacheRecordV1(record)) {
    return null;
  }
  const json = JSON.stringify(record);
  return json.length <=
    COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS
    ? json
    : null;
}

function sameLease(
  record: CommunityIntelligenceEncryptedTokenCacheRecordV1,
  lease: CommunityIntelligenceTokenCacheRefreshLease
): boolean {
  return record.lease !== null &&
    record.lease.leaseId === lease.lease.leaseId &&
    record.lease.fencingToken === lease.lease.fencingToken &&
    record.lease.expiresAtMs === lease.lease.expiresAtMs &&
    record.fencingToken === lease.lease.fencingToken &&
    record.revision === lease.revision &&
    sameOwner(record.owner, lease.owner);
}

function copyLease(
  value: CommunityIntelligenceTokenCacheRefreshLease
): CommunityIntelligenceTokenCacheRefreshLease | null {
  if (
    !value ||
    typeof value !== "object" ||
    !UUID.test(value.cacheId) ||
    !value.owner ||
    !UUID.test(value.owner.tenantId) ||
    !UUID.test(value.owner.entraObjectId) ||
    !OPAQUE_SESSION_BINDING.test(value.owner.sessionBindingId) ||
    typeof value.owner.canonicalStaffId !== "string" ||
    value.owner.canonicalStaffId.length === 0 ||
    value.owner.canonicalStaffId.length > 256 ||
    value.owner.canonicalStaffId !== value.owner.canonicalStaffId.trim() ||
    !value.lease ||
    !UUID.test(value.lease.leaseId) ||
    !Number.isSafeInteger(value.lease.expiresAtMs) ||
    !Number.isSafeInteger(value.lease.fencingToken) ||
    !Number.isSafeInteger(value.revision) ||
    typeof value.expectedEtag !== "string" ||
    value.expectedEtag.length === 0 ||
    value.expectedEtag.length > 256 ||
    value.expectedEtag !== value.expectedEtag.trim() ||
    value.expectedEtag === "*" ||
    /[\r\n]/.test(value.expectedEtag)
  ) {
    return null;
  }

  return {
    cacheId: value.cacheId,
    owner: { ...value.owner },
    lease: { ...value.lease },
    revision: value.revision,
    expectedEtag: value.expectedEtag
  };
}

export class CommunityIntelligenceEncryptedTokenCacheRepository {
  private lastObservedClock = -1;

  constructor(
    private readonly table: CommunityIntelligenceTokenCacheTablePort,
    private readonly sessions: CommunityIntelligenceSessionRepository,
    private readonly keyClient: OAuthKeyWrapClient,
    private readonly keyPolicy: OAuthKeyWrapPolicy,
    private readonly clock: () => number = Date.now
  ) {}

  async acquireRefreshLease(
    cacheId: string,
    identity: CommunityIntelligenceSyntheticIdentity,
    sessionBindingId: string,
    leaseId: string
  ): Promise<CommunityIntelligenceTokenCacheAcquireResult> {
    const identitySnapshot = validIdentity(identity);
    if (
      !identitySnapshot ||
      !UUID.test(cacheId) ||
      !OPAQUE_SESSION_BINDING.test(sessionBindingId) ||
      !UUID.test(leaseId) ||
      !this.table ||
      !this.sessions
    ) {
      return { status: "malformed" };
    }

    const authorization = await this.authorizeSession(
      identitySnapshot,
      sessionBindingId
    );
    if (authorization.status !== "authorized") {
      return { status: authorization.status };
    }

    const existing = await this.readRecord(cacheId);
    if (existing.status === "missing") {
      const beforeCreate = await this.authorizeSession(
        identitySnapshot,
        sessionBindingId
      );
      if (beforeCreate.status !== "authorized") {
        return { status: beforeCreate.status };
      }
      if (!sameOwner(beforeCreate.owner, authorization.owner)) {
        return { status: "denied" };
      }
      const expiresAt = new Date(beforeCreate.expiresAtMs).toISOString();
      const leaseExpiresAtMs = Math.min(
        beforeCreate.now + COMMUNITY_INTELLIGENCE_TOKEN_CACHE_LEASE_MS,
        beforeCreate.expiresAtMs
      );
      if (leaseExpiresAtMs <= beforeCreate.now) return { status: "expired" };

      const record: CommunityIntelligenceEncryptedTokenCacheRecordV1 = {
        schemaVersion: COMMUNITY_INTELLIGENCE_TOKEN_CACHE_SCHEMA_VERSION,
        purpose: COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PURPOSE,
        cacheId,
        owner: { ...beforeCreate.owner },
        status: "active",
        createdAt: new Date(beforeCreate.now).toISOString(),
        updatedAt: new Date(beforeCreate.now).toISOString(),
        expiresAt,
        revision: 0,
        fencingToken: 1,
        lease: {
          leaseId,
          expiresAtMs: leaseExpiresAtMs,
          fencingToken: 1
        },
        encryptedCache: null
      };
      const recordJson = cacheRecordJson(record);
      if (!recordJson) return { status: "malformed" };

      try {
        await this.table.createEntity({
          partitionKey: COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
          rowKey: cacheId,
          recordJson
        });
      } catch (error) {
        return { status: storageFailure(error) };
      }

      return this.confirmLease(cacheId, record, beforeCreate.owner);
    }
    if (existing.status !== "found") {
      return { status: existing.status };
    }

    const { entity, record } = existing;
    if (!this.recordMatches(record, cacheId, authorization.owner)) {
      return { status: "denied" };
    }
    if (record.status !== "active") return { status: "revoked" };

    const beforeUpdate = await this.authorizeSession(
      identitySnapshot,
      sessionBindingId
    );
    if (beforeUpdate.status !== "authorized") {
      return { status: beforeUpdate.status };
    }
    if (!sameOwner(beforeUpdate.owner, authorization.owner)) {
      return { status: "denied" };
    }
    if (beforeUpdate.now >= Date.parse(record.expiresAt)) {
      return { status: "expired" };
    }
    if (record.lease && record.lease.expiresAtMs > beforeUpdate.now) {
      return { status: "conflict" };
    }
    if (
      record.fencingToken >= Number.MAX_SAFE_INTEGER ||
      record.revision >= Number.MAX_SAFE_INTEGER
    ) {
      return { status: "unavailable" };
    }

    const fencingToken = record.fencingToken + 1;
    const leaseExpiresAtMs = Math.min(
      beforeUpdate.now + COMMUNITY_INTELLIGENCE_TOKEN_CACHE_LEASE_MS,
      Date.parse(record.expiresAt)
    );
    if (leaseExpiresAtMs <= beforeUpdate.now) return { status: "expired" };
    const next: CommunityIntelligenceEncryptedTokenCacheRecordV1 = {
      ...record,
      updatedAt: new Date(beforeUpdate.now).toISOString(),
      revision: record.revision + 1,
      fencingToken,
      lease: { leaseId, expiresAtMs: leaseExpiresAtMs, fencingToken }
    };
    const recordJson = cacheRecordJson(next);
    if (!recordJson) return { status: "malformed" };

    try {
      await this.table.updateEntity(
        {
          partitionKey: COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
          rowKey: cacheId,
          recordJson
        },
        "Replace",
        { etag: entity.etag }
      );
    } catch (error) {
      return { status: storageFailure(error) };
    }

    return this.confirmLease(cacheId, next, beforeUpdate.owner);
  }

  async saveEncryptedCache(
    cacheId: string,
    identity: CommunityIntelligenceSyntheticIdentity,
    sessionBindingId: string,
    suppliedLease: CommunityIntelligenceTokenCacheRefreshLease,
    payload: Buffer
  ): Promise<CommunityIntelligenceTokenCacheSaveResult> {
    const identitySnapshot = validIdentity(identity);
    const lease = copyLease(suppliedLease);
    if (
      !identitySnapshot ||
      !UUID.test(cacheId) ||
      !OPAQUE_SESSION_BINDING.test(sessionBindingId) ||
      !lease ||
      lease.cacheId !== cacheId ||
      lease.owner.sessionBindingId !== sessionBindingId ||
      !Buffer.isBuffer(payload) ||
      payload.length === 0 ||
      payload.length > COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES
    ) {
      return { status: "malformed" };
    }

    const payloadSnapshot = Buffer.from(payload);
    try {
      return await this.saveSnapshot(
        cacheId,
        identitySnapshot,
        sessionBindingId,
        lease,
        payloadSnapshot
      );
    } finally {
      payloadSnapshot.fill(0);
    }
  }

  async readEncryptedCache(
    cacheId: string,
    identity: CommunityIntelligenceSyntheticIdentity,
    sessionBindingId: string
  ): Promise<CommunityIntelligenceTokenCacheReadResult> {
    const identitySnapshot = validIdentity(identity);
    if (
      !identitySnapshot ||
      !UUID.test(cacheId) ||
      !OPAQUE_SESSION_BINDING.test(sessionBindingId)
    ) {
      return { status: "malformed" };
    }

    const authorization = await this.authorizeSession(
      identitySnapshot,
      sessionBindingId
    );
    if (authorization.status !== "authorized") {
      return { status: authorization.status };
    }

    const read = await this.readRecord(cacheId);
    if (read.status !== "found") return { status: read.status };
    const { entity, record } = read;
    if (!this.recordMatches(record, cacheId, authorization.owner)) {
      return { status: "denied" };
    }
    if (record.status !== "active") return { status: "revoked" };
    if (authorization.now >= Date.parse(record.expiresAt)) {
      return { status: "expired" };
    }
    if (record.lease !== null) return { status: "conflict" };
    if (!record.encryptedCache) return { status: "missing" };

    let plaintext: Buffer;
    try {
      plaintext = await decryptOAuthCredentialEnvelopeV3(
        this.keyClient,
        this.keyPolicy,
        record.encryptedCache,
        bindingFor(cacheId, record.owner)
      );
    } catch {
      return { status: "unavailable" };
    }

    try {
      if (
        plaintext.length <= CACHE_DOMAIN.length ||
        !plaintext.subarray(0, CACHE_DOMAIN.length).equals(CACHE_DOMAIN)
      ) {
        return { status: "malformed" };
      }
      const payload = Buffer.from(plaintext.subarray(CACHE_DOMAIN.length));
      if (
        payload.length === 0 ||
        payload.length > COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES
      ) {
        payload.fill(0);
        return { status: "malformed" };
      }

      const latest = await this.readRecord(cacheId);
      if (latest.status !== "found") {
        payload.fill(0);
        return { status: latest.status };
      }
      if (!this.recordMatches(latest.record, cacheId, authorization.owner)) {
        payload.fill(0);
        return { status: "denied" };
      }
      if (latest.record.status !== "active") {
        payload.fill(0);
        return { status: "revoked" };
      }
      if (
        latest.entity.etag !== entity.etag ||
        latest.record.revision !== record.revision ||
        latest.record.fencingToken !== record.fencingToken
      ) {
        payload.fill(0);
        return { status: "conflict" };
      }
      if (latest.record.lease !== null) {
        payload.fill(0);
        return { status: "conflict" };
      }

      const stillAuthorized = await this.authorizeSession(
        identitySnapshot,
        sessionBindingId
      );
      if (stillAuthorized.status !== "authorized") {
        payload.fill(0);
        return { status: stillAuthorized.status };
      }
      if (
        stillAuthorized.now >= Date.parse(latest.record.expiresAt) ||
        !sameOwner(stillAuthorized.owner, latest.record.owner)
      ) {
        payload.fill(0);
        return {
          status: stillAuthorized.now >= Date.parse(latest.record.expiresAt)
            ? "expired"
            : "denied"
        };
      }

      return {
        status: "active",
        payload,
        revision: record.revision,
        fencingToken: record.fencingToken
      };
    } finally {
      plaintext.fill(0);
    }
  }

  private async saveSnapshot(
    cacheId: string,
    identity: CommunityIntelligenceSyntheticIdentity,
    sessionBindingId: string,
    lease: CommunityIntelligenceTokenCacheRefreshLease,
    payload: Buffer
  ): Promise<CommunityIntelligenceTokenCacheSaveResult> {
    const authorization = await this.authorizeSession(
      identity,
      sessionBindingId
    );
    if (authorization.status !== "authorized") {
      return { status: authorization.status };
    }

    const read = await this.readRecord(cacheId);
    if (read.status !== "found") return { status: read.status };
    const { entity, record } = read;
    if (
      entity.etag !== lease.expectedEtag ||
      !sameLease(record, lease) ||
      !this.recordMatches(record, cacheId, authorization.owner)
    ) {
      return { status: "conflict" };
    }
    if (authorization.now >= Date.parse(record.expiresAt)) {
      return { status: "expired" };
    }
    if (authorization.now >= lease.lease.expiresAtMs) {
      return { status: "conflict" };
    }

    const authenticatedPayload = Buffer.concat([CACHE_DOMAIN, payload]);
    let envelope: OAuthEncryptedEnvelopeV3;
    try {
      envelope = await encryptOAuthCredentialEnvelopeV3(
        this.keyClient,
        this.keyPolicy,
        authenticatedPayload,
        bindingFor(cacheId, record.owner)
      );
    } catch {
      return { status: "unavailable" };
    } finally {
      authenticatedPayload.fill(0);
    }

    if (JSON.stringify(envelope).length >
      COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS) {
      return { status: "malformed" };
    }

    const stillAuthorized = await this.authorizeSession(
      identity,
      sessionBindingId
    );
    if (stillAuthorized.status !== "authorized") {
      return { status: stillAuthorized.status };
    }
    if (
      !sameOwner(stillAuthorized.owner, record.owner) ||
      stillAuthorized.now >= Date.parse(record.expiresAt)
    ) {
      return {
        status: stillAuthorized.now >= Date.parse(record.expiresAt)
          ? "expired"
          : "denied"
      };
    }
    if (stillAuthorized.now >= lease.lease.expiresAtMs) {
      return { status: "conflict" };
    }

    if (record.revision >= Number.MAX_SAFE_INTEGER) {
      return { status: "unavailable" };
    }
    const next: CommunityIntelligenceEncryptedTokenCacheRecordV1 = {
      ...record,
      updatedAt: new Date(stillAuthorized.now).toISOString(),
      revision: record.revision + 1,
      lease: null,
      encryptedCache: envelope
    };
    const recordJson = cacheRecordJson(next);
    if (!recordJson) return { status: "malformed" };

    try {
      await this.table.updateEntity(
        {
          partitionKey: COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
          rowKey: cacheId,
          recordJson
        },
        "Replace",
        { etag: entity.etag }
      );
      return {
        status: "saved",
        revision: next.revision,
        fencingToken: next.fencingToken
      };
    } catch (error) {
      return { status: storageFailure(error) };
    }
  }

  private async confirmLease(
    cacheId: string,
    expected: CommunityIntelligenceEncryptedTokenCacheRecordV1,
    owner: CommunityIntelligenceTokenCacheOwnerV1
  ): Promise<CommunityIntelligenceTokenCacheAcquireResult> {
    if (!expected.lease) return { status: "malformed" };

    const read = await this.readRecord(cacheId);
    if (read.status !== "found") return { status: read.status };
    if (
      read.record.lease?.leaseId !== expected.lease?.leaseId ||
      read.record.lease?.expiresAtMs !== expected.lease.expiresAtMs ||
      read.record.fencingToken !== expected.fencingToken ||
      read.record.revision !== expected.revision ||
      !sameOwner(read.record.owner, owner)
    ) {
      return { status: "conflict" };
    }

    const authorization = await this.authorizeSession(
      {
        tenantId: owner.tenantId,
        entraObjectId: owner.entraObjectId,
        canonicalStaffId: owner.canonicalStaffId
      },
      owner.sessionBindingId
    );
    if (authorization.status !== "authorized") {
      return { status: authorization.status };
    }
    if (!sameOwner(authorization.owner, owner)) {
      return { status: "denied" };
    }
    if (authorization.now >= Date.parse(read.record.expiresAt)) {
      return { status: "expired" };
    }
    if (authorization.now >= expected.lease.expiresAtMs) {
      return { status: "conflict" };
    }

    return {
      status: "acquired",
      lease: {
        cacheId,
        owner: { ...owner },
        lease: { ...expected.lease },
        revision: expected.revision,
        expectedEtag: read.entity.etag
      }
    };
  }

  private async readRecord(cacheId: string): Promise<CacheRead> {
    let entity: CommunityIntelligenceTokenCacheEntity;
    try {
      entity = await this.table.getEntity(
        COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
        cacheId
      );
    } catch (error) {
      return { status: storageFailure(error) };
    }

    if (
      !entity ||
      entity.partitionKey !== COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION ||
      entity.rowKey !== cacheId ||
      typeof entity.etag !== "string" ||
      entity.etag.length === 0 ||
      entity.etag !== entity.etag.trim() ||
      entity.etag === "*" ||
      typeof entity.recordJson !== "string" ||
      entity.recordJson.length >
        COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS
    ) {
      return { status: "malformed" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(entity.recordJson);
    } catch {
      return { status: "malformed" };
    }
    if (
      !isCommunityIntelligenceEncryptedTokenCacheRecordV1(parsed) ||
      parsed.cacheId !== cacheId
    ) {
      return { status: "malformed" };
    }

    return { status: "found", entity, record: parsed };
  }

  private recordMatches(
    record: CommunityIntelligenceEncryptedTokenCacheRecordV1,
    cacheId: string,
    owner: CommunityIntelligenceTokenCacheOwnerV1
  ): boolean {
    return record.cacheId === cacheId &&
      record.purpose === COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PURPOSE &&
      sameOwner(record.owner, owner);
  }

  private async authorizeSession(
    identity: CommunityIntelligenceSyntheticIdentity,
    sessionBindingId: string
  ): Promise<AuthorizedSession> {
    let result;
    try {
      result = await this.sessions.resolve(sessionBindingId, identity);
    } catch {
      return { status: "unavailable" };
    }

    if (result.status !== "active") {
      if (result.status === "revoked") return { status: "revoked" };
      if (result.status === "expired") return { status: "expired" };
      if (result.status === "unavailable") return { status: "unavailable" };
      if (result.status === "conflict") return { status: "conflict" };
      if (result.status === "missing") return { status: "missing" };
      return { status: "denied" };
    }

    const session = result.session;
    if (
      session.sessionBindingId !== sessionBindingId ||
      session.tenantId !== identity.tenantId ||
      session.entraObjectId !== identity.entraObjectId ||
      session.canonicalStaffId !== identity.canonicalStaffId
    ) {
      return { status: "denied" };
    }

    const now = this.readClock();
    if (now === null) return { status: "unavailable" };
    const lastActivityAt = Date.parse(session.lastActivityAt);
    const idleExpiresAt = Date.parse(session.idleExpiresAt);
    const absoluteExpiresAt = Date.parse(session.absoluteExpiresAt);
    if (
      !Number.isFinite(lastActivityAt) ||
      !Number.isFinite(idleExpiresAt) ||
      !Number.isFinite(absoluteExpiresAt) ||
      now < lastActivityAt
    ) {
      return { status: "conflict" };
    }
    if (now >= idleExpiresAt || now >= absoluteExpiresAt) {
      return { status: "expired" };
    }

    return {
      status: "authorized",
      owner: {
        tenantId: session.tenantId,
        entraObjectId: session.entraObjectId,
        canonicalStaffId: session.canonicalStaffId,
        sessionBindingId: session.sessionBindingId
      },
      expiresAtMs: absoluteExpiresAt,
      now
    };
  }

  private readClock(): number | null {
    const value = this.clock();
    if (
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > 8640000000000000 ||
      value < this.lastObservedClock
    ) {
      return null;
    }
    this.lastObservedClock = value;
    return value;
  }
}
