import type { TableClient } from "@azure/data-tables";
import type { GeographicSnapshotCandidate } from "../domain/communityIntelligence/contracts";
import { canonicalGeographicSnapshot } from "../domain/communityIntelligence/snapshotPersistence";

export type GeographicSnapshotTable = Pick<TableClient, "createEntity" | "getEntity">;
export type GeographicSnapshotCreateResult = "created" | "exists" | "confirmed_present";
export interface GeographicSnapshotRepository {
  createIfAbsent(candidate: GeographicSnapshotCandidate): Promise<GeographicSnapshotCreateResult>;
  get(snapshotKey: string): Promise<GeographicSnapshotCandidate | null>;
}

/** Conservative application budget modeled on the existing create-only storage
 * precedent. This is not a statement about production capacity or service limits. */
export const MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES = 16384;
const ROW_KEY = "candidate";
const RECORD_TYPE = "geographic-snapshot-candidate";
const SCHEMA_VERSION = 1;

function address(snapshotKey: string) {
  if (typeof snapshotKey !== "string" || !/^sha256:[a-f0-9]{64}$/.test(snapshotKey)) {
    throw new Error("INVALID_GEOGRAPHIC_SNAPSHOT_KEY");
  }
  return { partitionKey: "geographic-snapshot-" + snapshotKey.slice(7), rowKey: ROW_KEY };
}

function storageError(error: unknown): { status: unknown; code: unknown } {
  try {
    const e = error as { statusCode?: unknown; code?: unknown; details?: { errorCode?: unknown } } | null;
    const serviceCode = e?.details?.errorCode;
    return {
      status: e?.statusCode,
      code: typeof serviceCode === "string" && serviceCode.length > 0 ? serviceCode : e?.code
    };
  } catch {
    return { status: undefined, code: undefined };
  }
}

/** Disconnected create/read adapter. An already supplied table is the only
 * dependency. No table lifecycle, environment lookup, active pointer, upsert,
 * deletion, source acceptance, authorization or runtime registration. */
export class GeographicSnapshotStorageRepository implements GeographicSnapshotRepository {
  constructor(private readonly table: GeographicSnapshotTable) {}

  async createIfAbsent(candidate: GeographicSnapshotCandidate): Promise<GeographicSnapshotCreateResult> {
    const canonical = canonicalGeographicSnapshot(candidate);
    const recordJson = JSON.stringify(canonical);
    if (Buffer.byteLength(recordJson, "utf8") > MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES) {
      throw new Error("GEOGRAPHIC_SNAPSHOT_TOO_LARGE");
    }
    const entity = {
      ...address(canonical.snapshotKey), schemaVersion: SCHEMA_VERSION,
      recordType: RECORD_TYPE, snapshotKey: canonical.snapshotKey, recordJson
    };
    let result: GeographicSnapshotCreateResult = "created";
    try {
      await this.table.createEntity(entity);
    } catch (error) {
      const { status, code } = storageError(error);
      // An uncertain response is not a failed write or a successful replay.
      // Do not resubmit. Only validated matching readback can confirm presence.
      result = status === 409 && code === "EntityAlreadyExists" ? "exists" : "confirmed_present";
    }
    const stored = await this.get(canonical.snapshotKey);
    if (stored === null) throw new Error("GEOGRAPHIC_SNAPSHOT_CREATE_UNCONFIRMED");
    if (JSON.stringify(stored) !== recordJson) throw new Error("GEOGRAPHIC_SNAPSHOT_CONTENT_CONFLICT");
    return result;
  }

  async get(snapshotKey: string): Promise<GeographicSnapshotCandidate | null> {
    const key = address(snapshotKey);
    let entity;
    try {
      entity = await this.table.getEntity(key.partitionKey, key.rowKey);
    } catch (error) {
      const { status, code } = storageError(error);
      if (status === 404 && (code === "ResourceNotFound" || code === "EntityNotFound")) return null;
      throw new Error("GEOGRAPHIC_SNAPSHOT_READ_UNAVAILABLE");
    }
    try {
      if (entity.partitionKey !== key.partitionKey || entity.rowKey !== key.rowKey ||
          entity.schemaVersion !== SCHEMA_VERSION || entity.recordType !== RECORD_TYPE ||
          entity.snapshotKey !== snapshotKey || typeof entity.recordJson !== "string" ||
          Buffer.byteLength(entity.recordJson, "utf8") > MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES) {
        throw new Error("Invalid entity");
      }
      const canonical = canonicalGeographicSnapshot(JSON.parse(entity.recordJson));
      if (canonical.snapshotKey !== snapshotKey || JSON.stringify(canonical) !== entity.recordJson) {
        throw new Error("Invalid identity or serialization");
      }
      return canonical;
    } catch {
      throw new Error("INVALID_STORED_GEOGRAPHIC_SNAPSHOT");
    }
  }
}
