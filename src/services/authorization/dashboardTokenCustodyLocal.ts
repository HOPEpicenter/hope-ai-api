import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { jwtVerify, type JWTVerifyGetKey } from "jose";
import type { TableClient } from "@azure/data-tables";
import { normalizeEntraStaffBinding, type CanonicalStaffIdentity } from "../../domain/staff/projectStaffDirectory";
import { verifyEntraStaffAccessToken, type EntraStaffTokenVerificationConfiguration } from "./verifyEntraStaffAccessToken";
import { modelTokenCustodyTransition } from "./modelTokenCustodyTransition";
import { requireLocalCustody, type CustodyEnvironment } from "../../config/dashboardTokenCustodyLocal";

export interface LocalCustodyKeyProvider {
  currentVersion(): Promise<string>;
  getKey(version: string): Promise<Buffer>;
}

export interface LocalCustodyDependencies {
  table: TableClient;
  keys: LocalCustodyKeyProvider;
  resolveSigningKey: JWTVerifyGetKey;
  readStaffDirectory(): Promise<CanonicalStaffIdentity[]>;
  verification: EntraStaffTokenVerificationConfiguration;
}

type CustodyRow = {
  partitionKey: string;
  rowKey: string;
  schemaVersion: number;
  keyVersion: string;
  tenantId: string;
  objectId: string;
  staffId: string;
  expiresAtMs: number;
  state: "active" | "revoked";
  revision: number;
  rotationRevision: number;
  revocationRevision: number;
  nonce: string;
  ciphertext: string;
  tag: string;
};

export class LocalCustodyDenied extends Error {}

const partitionKey = "dashboard-local-v1";
const referencePattern = /^[A-Za-z0-9_-]{43}$/;
const versionPattern = /^[A-Za-z0-9._-]{1,64}$/;
const tokenPattern = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function referenceKey(reference: string): string {
  if (!referencePattern.test(reference) ||
      Buffer.from(reference, "base64url").toString("base64url") !== reference) {
    throw new LocalCustodyDenied();
  }
  return createHash("sha256").update(reference).digest("hex");
}

function aad(row: CustodyRow): Buffer {
  return Buffer.from(JSON.stringify([
    "hope-dashboard-local-custody", row.schemaVersion, row.partitionKey,
    row.rowKey, row.keyVersion, row.tenantId, row.objectId, row.staffId, row.expiresAtMs
  ]));
}

function decode(value: string, size?: number): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new LocalCustodyDenied();
  }
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value ||
      (size !== undefined && bytes.length !== size)) throw new LocalCustodyDenied();
  return bytes;
}

export class DashboardTokenCustodyLocal {
  constructor(
    private readonly dependencies: LocalCustodyDependencies,
    private readonly environment: CustodyEnvironment = process.env
  ) {
    this.guard();
  }

  private guard(): void {
    const endpoint = requireLocalCustody(this.environment);
    if (new URL(this.dependencies.table.url).href !== endpoint) {
      throw new Error("Guarded loopback client required");
    }
  }

  private async key(version: string): Promise<Buffer> {
    if (!versionPattern.test(version)) throw new Error("Key unavailable");
    const key = await this.dependencies.keys.getKey(version);
    if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error("Key unavailable");
    return key;
  }

  private async verify(accessToken: string) {
    if (!tokenPattern.test(accessToken) || accessToken.length > 24 * 1024) {
      throw new LocalCustodyDenied();
    }
    const { verification, resolveSigningKey, readStaffDirectory } = this.dependencies;
    let verified;
    let expiresAtMs: number;
    try {
      // Existing delegated verifier remains the authentication boundary.
      verified = await verifyEntraStaffAccessToken(accessToken, verification, resolveSigningKey);
      if (!verified.scopes.includes("staff.access")) throw new LocalCustodyDenied();
      const { payload } = await jwtVerify(accessToken, resolveSigningKey, {
        algorithms: ["RS256"], audience: verification.audience,
        issuer: `https://login.microsoftonline.com/${verified.tenantId}/v2.0`
      });
      expiresAtMs = Number(payload.exp) * 1000;
      if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= Date.now()) {
        throw new LocalCustodyDenied();
      }
    } catch { throw new LocalCustodyDenied(); }
    const directory = await readStaffDirectory();
    if (!Array.isArray(directory)) throw new Error("Identity unavailable");
    const matches = directory.filter(staff => {
      const binding = normalizeEntraStaffBinding(staff?.entraTenantId, staff?.entraObjectId);
      return binding?.entraTenantId === verified.tenantId &&
        binding.entraObjectId === verified.objectId;
    });
    const staff = matches[0];
    if (matches.length !== 1 || !staff || staff.status !== "active" ||
        typeof staff.staffId !== "string" || !staff.staffId.trim() ||
        staff.staffId !== staff.staffId.trim() ||
        directory.filter(item => item?.staffId === staff.staffId).length !== 1) {
      throw new LocalCustodyDenied();
    }
    return { ...verified, staffId: staff.staffId, expiresAtMs };
  }

  async create(accessToken: string): Promise<string> {
    this.guard();
    const identity = await this.verify(accessToken);
    const keyVersion = await this.dependencies.keys.currentVersion();
    const key = await this.key(keyVersion);
    const sessionReference = randomBytes(32).toString("base64url");
    const row: CustodyRow = {
      partitionKey, rowKey: referenceKey(sessionReference), schemaVersion: 1,
      keyVersion, tenantId: identity.tenantId, objectId: identity.objectId,
      staffId: identity.staffId, expiresAtMs: identity.expiresAtMs,
      state: "active", revision: 0, rotationRevision: 0, revocationRevision: 0,
      nonce: "", ciphertext: "", tag: ""
    };
    // AES-GCM foundation, with a dedicated authenticated local schema.
    // Synthetic OAuth envelopes cannot authorize or represent this custody record.
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad(row));
    row.ciphertext = Buffer.concat([cipher.update(accessToken, "utf8"), cipher.final()]).toString("base64url");
    row.nonce = nonce.toString("base64url");
    row.tag = cipher.getAuthTag().toString("base64url");
    if (row.expiresAtMs <= Date.now()) throw new LocalCustodyDenied();
    // Create-only, never overwrite an existing reference on collision.
    await this.dependencies.table.createEntity(row);
    return sessionReference;
  }

  private async read(reference: string) {
    const rowKey = referenceKey(reference);
    try {
      const row = await this.dependencies.table.getEntity<CustodyRow>(partitionKey, rowKey);
      if (!row.etag || row.etag === "*" || row.schemaVersion !== 1 ||
          row.partitionKey !== partitionKey || row.rowKey !== rowKey ||
          !Number.isSafeInteger(row.expiresAtMs) ||
          !["active", "revoked"].includes(row.state)) throw new LocalCustodyDenied();
      return row;
    } catch (error: any) {
      if (error?.statusCode === 404) throw new LocalCustodyDenied();
      throw error;
    }
  }

  async resolve(reference: string): Promise<{ accessToken: string; expiresAt: string }> {
    this.guard();
    for (let attempt = 0; ; attempt++) {
      try { return await this.resolveOnce(reference); }
      catch (error: any) {
        // Harmless concurrent resolutions can race the same ETag. Every retry
        // must reread, decrypt, and reauthorize; revoked state is never retried.
        if (error?.statusCode !== 412 || attempt >= 3) throw error;
        this.guard();
      }
    }
  }

  private async resolveOnce(reference: string): Promise<{ accessToken: string; expiresAt: string }> {
    const row = await this.read(reference);
    if (row.state !== "active" || row.expiresAtMs <= Date.now()) throw new LocalCustodyDenied();
    const key = await this.key(row.keyVersion);
    let accessToken: string;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, decode(row.nonce, 12), { authTagLength: 16 });
      decipher.setAAD(aad(row));
      decipher.setAuthTag(decode(row.tag, 16));
      accessToken = Buffer.concat([decipher.update(decode(row.ciphertext)), decipher.final()]).toString("utf8");
    } catch { throw new LocalCustodyDenied(); }
    const identity = await this.verify(accessToken);
    if (identity.tenantId !== row.tenantId || identity.objectId !== row.objectId ||
        identity.staffId !== row.staffId || identity.expiresAtMs !== row.expiresAtMs ||
        row.expiresAtMs <= Date.now()) throw new LocalCustodyDenied();
    // Linearize resolution against concurrent revoke/resolve, never wildcard ETags.
    await this.dependencies.table.updateEntity({
      partitionKey, rowKey: row.rowKey, lastResolvedAt: new Date().toISOString()
    }, "Merge", { etag: row.etag });
    if (row.expiresAtMs <= Date.now()) throw new LocalCustodyDenied();
    return { accessToken, expiresAt: new Date(row.expiresAtMs).toISOString() };
  }

  async revoke(reference: string): Promise<void> {
    this.guard();
    for (let attempt = 0; ; attempt++) {
      try { return await this.revokeOnce(reference); }
      catch (error: any) {
        if (error?.statusCode !== 412 || attempt >= 3) throw error;
        this.guard();
      }
    }
  }

  private async revokeOnce(reference: string): Promise<void> {
    const row = await this.read(reference);
    const transition = modelTokenCustodyTransition({
      recordId: row.rowKey, revision: row.revision,
      rotationRevision: row.rotationRevision, revocationRevision: row.revocationRevision,
      state: row.state, accessExpiresAtMs: row.expiresAtMs
    }, {
      action: "revoke", expectedRevision: row.revision,
      expectedRotationRevision: row.rotationRevision,
      expectedRevocationRevision: row.revocationRevision,
      authorized: true, executionEnabled: true
    });
    if (row.state === "revoked" && transition.outcome === "denied" &&
        transition.reason === "custody_not_active" &&
        row.revocationRevision > 0 &&
        row.nonce === "" && row.ciphertext === "" && row.tag === "") {
      return;
    }
    // The model proposes metadata only. HTTP server key + reference possession
    // authorize local revocation; the Table ETag supplies the actual CAS.
    if (transition.outcome !== "proposed") throw new LocalCustodyDenied();
    const { etag, timestamp, ...entity } = row;
    await this.dependencies.table.updateEntity({
      ...entity, state: "revoked", revision: transition.next.revision,
      revocationRevision: transition.next.revocationRevision,
      nonce: "", ciphertext: "", tag: ""
    }, "Replace", { etag });
  }
}
