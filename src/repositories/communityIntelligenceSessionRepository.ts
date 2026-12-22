import { randomBytes } from "node:crypto";

import {
  COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS,
  COMMUNITY_INTELLIGENCE_IDLE_EXPIRATION_MS,
  COMMUNITY_INTELLIGENCE_SESSION_PURPOSE,
  isCommunityIntelligenceAuthoritativeSessionV1,
  type CommunityIntelligenceAuthoritativeSessionV1
} from "../contracts/oauthAuthoritativeSession.v1";

export const COMMUNITY_INTELLIGENCE_SESSION_TABLE_NAME =
  "CommunityIntelligenceSessions";
export const COMMUNITY_INTELLIGENCE_SESSION_PARTITION =
  "COMMUNITY_INTELLIGENCE_SESSIONS";

export interface CommunityIntelligenceSessionEntity {
  partitionKey: string;
  rowKey: string;
  sessionJson: string;
  etag: string;
}

export type CommunityIntelligenceSessionWriteEntity = Pick<
  CommunityIntelligenceSessionEntity,
  "partitionKey" | "rowKey" | "sessionJson"
>;

export interface CommunityIntelligenceSessionTablePort {
  getEntity(
    partitionKey: string,
    rowKey: string
  ): Promise<CommunityIntelligenceSessionEntity>;
  createEntity(
    entity: CommunityIntelligenceSessionWriteEntity
  ): Promise<unknown>;
  updateEntity(
    entity: CommunityIntelligenceSessionWriteEntity,
    mode: "Replace",
    options: { etag: string }
  ): Promise<unknown>;
}

type PersistedExpirationResult =
  | { status: "expired" }
  | { status: "conflict" | "missing" | "unavailable" | "malformed" };

export interface CommunityIntelligenceSyntheticIdentity {
  tenantId: string;
  entraObjectId: string;
  canonicalStaffId: string;
}

export type CommunityIntelligenceSessionStatus =
  | "created"
  | "active"
  | "revoked"
  | "session_revoked"
  | "expired"
  | "missing"
  | "malformed"
  | "conflict"
  | "unavailable";

export type CommunityIntelligenceSessionCreateResult =
  | { status: "created"; session: CommunityIntelligenceAuthoritativeSessionV1 }
  | { status: Exclude<CommunityIntelligenceSessionStatus, "created" | "active"> };

export type CommunityIntelligenceSessionReadResult =
  | { status: "active"; session: CommunityIntelligenceAuthoritativeSessionV1 }
  | { status: Exclude<CommunityIntelligenceSessionStatus, "created" | "active"> };

export type CommunityIntelligenceSessionWriteResult =
  | { status: "active"; session: CommunityIntelligenceAuthoritativeSessionV1 }
  | { status: "revoked"; session: CommunityIntelligenceAuthoritativeSessionV1 }
  | { status: "session_revoked" }
  | { status: Exclude<CommunityIntelligenceSessionStatus, "active" | "revoked" | "session_revoked" | "created"> };

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const OPAQUE =
  /^[A-Za-z0-9_-]{43}$/;

function validIdentity(value: CommunityIntelligenceSyntheticIdentity): boolean {
  return !!value &&
    typeof value === "object" &&
    typeof value.tenantId === "string" &&
    UUID.test(value.tenantId) &&
    typeof value.entraObjectId === "string" &&
    UUID.test(value.entraObjectId) &&
    typeof value.canonicalStaffId === "string" &&
    value.canonicalStaffId.length > 0 &&
    value.canonicalStaffId.length <= 256 &&
    value.canonicalStaffId === value.canonicalStaffId.trim();
}

function snapshotIdentity(
  value: CommunityIntelligenceSyntheticIdentity
): CommunityIntelligenceSyntheticIdentity | null {
  if (!value || typeof value !== "object") return null;

  const snapshot = {
    tenantId: value.tenantId,
    entraObjectId: value.entraObjectId,
    canonicalStaffId: value.canonicalStaffId
  };
  return validIdentity(snapshot) ? snapshot : null;
}

function validClock(value: number): boolean {
  return Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 8640000000000000;
}

function storageStatus(error: unknown): number {
  if (!error || typeof error !== "object") return 0;
  const value = error as { statusCode?: unknown; status?: unknown };
  return Number(value.statusCode ?? value.status ?? 0);
}

function opaqueSessionReference(): string {
  return randomBytes(32).toString("base64url");
}

export class CommunityIntelligenceSessionRepository {
  constructor(
    private readonly table: CommunityIntelligenceSessionTablePort,
    private readonly clock: () => number = Date.now
  ) {}

  async create(
    identity: CommunityIntelligenceSyntheticIdentity,
    generateSessionBindingId: () => string = opaqueSessionReference
  ): Promise<CommunityIntelligenceSessionCreateResult> {
    const identitySnapshot = snapshotIdentity(identity);
    if (
      !this.table ||
      !identitySnapshot
    ) {
      return { status: "malformed" };
    }

    const now = this.clock();
    if (!validClock(now)) return { status: "unavailable" };

    let sessionBindingId: string;
    try {
      sessionBindingId = generateSessionBindingId();
    } catch {
      return { status: "unavailable" };
    }

    if (
      typeof sessionBindingId !== "string" ||
      !OPAQUE.test(sessionBindingId)
    ) {
      return { status: "malformed" };
    }

    const createdAt = new Date(now).toISOString();
    const session: CommunityIntelligenceAuthoritativeSessionV1 = {
      schemaVersion: 1,
      purpose: COMMUNITY_INTELLIGENCE_SESSION_PURPOSE,
      sessionBindingId,
      tenantId: identitySnapshot.tenantId,
      entraObjectId: identitySnapshot.entraObjectId,
      canonicalStaffId: identitySnapshot.canonicalStaffId,
      status: "active",
      createdAt,
      lastActivityAt: createdAt,
      idleExpiresAt: new Date(
        now + COMMUNITY_INTELLIGENCE_IDLE_EXPIRATION_MS
      ).toISOString(),
      absoluteExpiresAt: new Date(
        now + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS
      ).toISOString(),
      revokedAt: null,
      revision: 0
    };

    if (!isCommunityIntelligenceAuthoritativeSessionV1(session)) {
      return { status: "malformed" };
    }

    try {
      await this.table.createEntity({
        partitionKey: COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
        rowKey: sessionBindingId,
        sessionJson: JSON.stringify(session)
      });
      return { status: "created", session: { ...session } };
    } catch (error) {
      const status = storageStatus(error);
      if (status === 409 || status === 412) return { status: "conflict" };
      if (status === 404) return { status: "missing" };
      return { status: "unavailable" };
    }
  }

  async resolve(
    sessionBindingId: string,
    identity: CommunityIntelligenceSyntheticIdentity
  ): Promise<CommunityIntelligenceSessionReadResult> {
    const identitySnapshot = snapshotIdentity(identity);
    if (
      typeof sessionBindingId !== "string" ||
      !OPAQUE.test(sessionBindingId) ||
      !identitySnapshot
    ) {
      return { status: "malformed" };
    }

    const entity = await this.readEntity(sessionBindingId, identitySnapshot);
    if (entity.status === "identity_mismatch") {
      return { status: "malformed" };
    }
    if (entity.status !== "active") return entity;

    const session = entity.session;
    if (
      session.sessionBindingId !== sessionBindingId ||
      session.sessionBindingId !== entity.entity.rowKey
    ) {
      return { status: "malformed" };
    }
    if (session.status !== "active") {
      return { status: session.status };
    }

    return { status: "active", session: { ...session } };
  }

  async touch(
    sessionBindingId: string,
    identity: CommunityIntelligenceSyntheticIdentity,
    expectedRevision: number
  ): Promise<CommunityIntelligenceSessionWriteResult> {
    const identitySnapshot = snapshotIdentity(identity);
    if (
      typeof sessionBindingId !== "string" ||
      !OPAQUE.test(sessionBindingId) ||
      !identitySnapshot ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0
    ) {
      return { status: "malformed" };
    }

    const read = await this.readEntity(sessionBindingId, identitySnapshot);
    if (read.status === "identity_mismatch") {
      return { status: "conflict" };
    }
    if (read.status === "revoked") {
      return { status: "session_revoked" };
    }
    if (read.status !== "active") return read;

    const checkedAt = this.clock();
    if (!validClock(checkedAt)) return { status: "unavailable" };
    if (
      read.session.revision !== expectedRevision ||
      checkedAt < Date.parse(read.session.lastActivityAt)
    ) {
      return { status: "conflict" };
    }

    if (this.isExpired(read.session, checkedAt)) {
      return {
        status: (await this.persistExpiration(read.entity, read.session)).status
      };
    }

    const commitCheckAt = this.clock();
    if (!validClock(commitCheckAt)) return { status: "unavailable" };
    if (
      commitCheckAt < checkedAt ||
      commitCheckAt < Date.parse(read.session.lastActivityAt)
    ) return { status: "conflict" };
    if (this.isExpired(read.session, commitCheckAt)) {
      return {
        status: (await this.persistExpiration(read.entity, read.session)).status
      };
    }

    const touched: CommunityIntelligenceAuthoritativeSessionV1 = {
      ...read.session,
      lastActivityAt: new Date(commitCheckAt).toISOString(),
      idleExpiresAt: new Date(
        commitCheckAt + COMMUNITY_INTELLIGENCE_IDLE_EXPIRATION_MS
      ).toISOString(),
      revision: read.session.revision + 1
    };

    if (!isCommunityIntelligenceAuthoritativeSessionV1(touched)) {
      return { status: "malformed" };
    }

    return this.replace(read.entity, touched, "active");
  }

  async revoke(
    sessionBindingId: string,
    identity: CommunityIntelligenceSyntheticIdentity,
    expectedRevision: number
  ): Promise<CommunityIntelligenceSessionWriteResult> {
    const identitySnapshot = snapshotIdentity(identity);
    if (
      typeof sessionBindingId !== "string" ||
      !OPAQUE.test(sessionBindingId) ||
      !identitySnapshot ||
      !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0
    ) {
      return { status: "malformed" };
    }

    const read = await this.readEntity(sessionBindingId, identitySnapshot);
    if (read.status === "identity_mismatch") {
      return { status: "conflict" };
    }
    if (read.status === "revoked") {
      return { status: "session_revoked" };
    }
    if (read.status !== "active") return read;

    const checkedAt = this.clock();
    if (!validClock(checkedAt)) return { status: "unavailable" };
    if (
      read.session.revision !== expectedRevision ||
      checkedAt < Date.parse(read.session.lastActivityAt)
    ) {
      return { status: "conflict" };
    }

    if (this.isExpired(read.session, checkedAt)) {
      return {
        status: (await this.persistExpiration(read.entity, read.session)).status
      };
    }

    const commitAt = this.clock();
    if (!validClock(commitAt)) return { status: "unavailable" };
    if (
      commitAt < checkedAt ||
      commitAt < Date.parse(read.session.lastActivityAt)
    ) return { status: "conflict" };
    if (this.isExpired(read.session, commitAt)) {
      return {
        status: (await this.persistExpiration(read.entity, read.session)).status
      };
    }

    const revoked: CommunityIntelligenceAuthoritativeSessionV1 = {
      ...read.session,
      status: "revoked",
      revokedAt: new Date(commitAt).toISOString(),
      revision: read.session.revision + 1
    };

    if (!isCommunityIntelligenceAuthoritativeSessionV1(revoked)) {
      return { status: "malformed" };
    }

    return this.replace(read.entity, revoked, "revoked");
  }

  private async readEntity(
    sessionBindingId: string,
    identity: CommunityIntelligenceSyntheticIdentity
  ): Promise<
    | { status: "active"; entity: CommunityIntelligenceSessionEntity; session: CommunityIntelligenceAuthoritativeSessionV1 }
    | { status: "revoked"; session: CommunityIntelligenceAuthoritativeSessionV1 }
    | { status: "expired"; session?: CommunityIntelligenceAuthoritativeSessionV1 }
    | { status: "missing" | "malformed" | "unavailable" | "conflict" }
    | { status: "identity_mismatch" }
  > {
    let entity: CommunityIntelligenceSessionEntity;
    try {
      entity = await this.table.getEntity(
        COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
        sessionBindingId
      );
    } catch (error) {
      const status = storageStatus(error);
      if (status === 404) return { status: "missing" };
      return { status: "unavailable" };
    }

    if (
      !entity ||
      entity.partitionKey !== COMMUNITY_INTELLIGENCE_SESSION_PARTITION ||
      entity.rowKey !== sessionBindingId ||
      typeof entity.etag !== "string" ||
      !entity.etag.trim() ||
      entity.etag === "*" ||
      typeof entity.sessionJson !== "string"
    ) {
      return { status: "malformed" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(entity.sessionJson);
    } catch {
      return { status: "malformed" };
    }

    if (!isCommunityIntelligenceAuthoritativeSessionV1(parsed)) {
      return { status: "malformed" };
    }
    if (
      parsed.sessionBindingId !== sessionBindingId ||
      entity.rowKey !== sessionBindingId ||
      entity.partitionKey !== COMMUNITY_INTELLIGENCE_SESSION_PARTITION
    ) {
      return { status: "malformed" };
    }
    if (!this.matchesIdentity(parsed, identity)) {
      return { status: "identity_mismatch" };
    }

    const now = this.clock();
    if (!validClock(now)) return { status: "unavailable" };
    if (parsed.status === "revoked") {
      return { status: "revoked", session: parsed };
    }
    if (parsed.status === "expired") {
      return { status: "expired", session: parsed };
    }
    if (now < Date.parse(parsed.lastActivityAt)) {
      return { status: "conflict" };
    }
    if (this.isExpired(parsed, now)) {
      const expiration = await this.persistExpiration(entity, parsed);
      if (expiration.status !== "expired") return expiration;
      return { status: "expired" };
    }

    return {
      status: "active",
      entity,
      session: parsed
    };
  }

  private async persistExpiration(
    entity: CommunityIntelligenceSessionEntity,
    session: CommunityIntelligenceAuthoritativeSessionV1
  ): Promise<PersistedExpirationResult> {
    const expired: CommunityIntelligenceAuthoritativeSessionV1 = {
      ...session,
      status: "expired",
      revision: session.revision + 1
    };
    if (!isCommunityIntelligenceAuthoritativeSessionV1(expired)) {
      return { status: "malformed" };
    }

    try {
      await this.table.updateEntity(
        {
          partitionKey: COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
          rowKey: entity.rowKey,
          sessionJson: JSON.stringify(expired)
        },
        "Replace",
        { etag: entity.etag }
      );
      return { status: "expired" };
    } catch (error) {
      const status = storageStatus(error);
      if (status === 409 || status === 412) return { status: "conflict" };
      if (status === 404) return { status: "missing" };
      return { status: "unavailable" };
    }
  }

  private matchesIdentity(
    session: CommunityIntelligenceAuthoritativeSessionV1,
    identity: CommunityIntelligenceSyntheticIdentity
  ): boolean {
    return session.tenantId === identity.tenantId &&
      session.entraObjectId === identity.entraObjectId &&
      session.canonicalStaffId === identity.canonicalStaffId;
  }

  private isExpired(
    session: CommunityIntelligenceAuthoritativeSessionV1,
    now: number
  ): boolean {
    return session.status !== "active" ||
      now >= Date.parse(session.idleExpiresAt) ||
      now >= Date.parse(session.absoluteExpiresAt);
  }

  private async replace(
    entity: CommunityIntelligenceSessionEntity,
    session: CommunityIntelligenceAuthoritativeSessionV1,
    status: "active" | "revoked"
  ): Promise<CommunityIntelligenceSessionWriteResult> {
    try {
      await this.table.updateEntity(
        {
          partitionKey: COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
          rowKey: session.sessionBindingId,
          sessionJson: JSON.stringify(session)
        },
        "Replace",
        { etag: entity.etag }
      );
      return { status, session: { ...session } };
    } catch (error) {
      const storageStatusCode = storageStatus(error);
      if (storageStatusCode === 409 || storageStatusCode === 412) {
        return { status: "conflict" };
      }
      if (storageStatusCode === 404) return { status: "missing" };
      return { status: "unavailable" };
    }
  }
}
