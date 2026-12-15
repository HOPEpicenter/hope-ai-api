import { createHash } from "node:crypto";
import type { TableClient } from "@azure/data-tables";

export type DiscipleshipCreateReadTable = Pick<TableClient, "createEntity" | "getEntity">;
type RecordKind = "cohort" | "cohort-membership" | "mentor-assignment";
const ROW = "record";
const MAX_JSON_BYTES = 16384;

function storageError(error: unknown): { status: unknown; code: unknown } {
  if (!error || typeof error !== "object") return { status: undefined, code: undefined };
  try {
    const e = error as { statusCode?: unknown; code?: unknown; details?: { errorCode?: unknown } };
    const serviceCode = e.details?.errorCode;
    return { status: e.statusCode, code: typeof serviceCode === "string" && serviceCode.length > 0 ? serviceCode : e.code };
  } catch {
    return { status: undefined, code: undefined };
  }
}

/** Disconnected create/read persistence only. Callers supply validated identity tuples
 * and canonical domain codecs. Table lifecycle, authorization and relationship
 * decisions remain outside this helper. No upserts or progress mutations. */
export class DiscipleshipCreateOnlyTable<T> {
  constructor(
    private readonly table: DiscipleshipCreateReadTable,
    private readonly kind: RecordKind,
    private readonly canonical: (value: unknown) => T,
    private readonly identity: (value: T) => readonly string[]
  ) {}

  private address(identity: readonly string[]) {
    const identityJson = JSON.stringify(identity);
    if (Buffer.byteLength(identityJson, "utf8") > MAX_JSON_BYTES) throw new Error("DISCIPLESHIP_IDENTITY_TOO_LARGE");
    return {
      partitionKey: `${this.kind}-${createHash("sha256").update(identityJson, "utf8").digest("hex")}`,
      rowKey: ROW, identityJson
    };
  }

  prepareCreateEntity(value: T) {
    const record = this.canonical(value);
    const address = this.address(this.identity(record));
    const recordJson = JSON.stringify(record);
    if (Buffer.byteLength(recordJson, "utf8") > MAX_JSON_BYTES) throw new Error("DISCIPLESHIP_RECORD_TOO_LARGE");
    return { ...address, schemaVersion: 1, recordType: this.kind, recordJson };
  }

  async create(value: T): Promise<"created" | "exists"> {
    const entity = this.prepareCreateEntity(value);
    try {
      await this.table.createEntity(entity);
      return "created";
    } catch (error) {
      const { status, code } = storageError(error);
      if (status === 409 && code === "EntityAlreadyExists") return "exists";
      // Existing services own matching readback after uncertain writes.
      throw new Error("DISCIPLESHIP_CREATE_UNCERTAIN");
    }
  }

  async get(identity: readonly string[]): Promise<T | null> {
    const address = this.address(identity);
    let entity;
    try {
      entity = await this.table.getEntity(address.partitionKey, address.rowKey);
    } catch (error) {
      const { status, code } = storageError(error);
      if (status === 404 && (code === "ResourceNotFound" || code === "EntityNotFound")) return null;
      throw new Error("DISCIPLESHIP_READ_UNAVAILABLE");
    }
    try {
      if (entity.partitionKey !== address.partitionKey || entity.rowKey !== address.rowKey ||
          entity.schemaVersion !== 1 || entity.recordType !== this.kind ||
          entity.identityJson !== address.identityJson || typeof entity.recordJson !== "string" ||
          Buffer.byteLength(entity.recordJson, "utf8") > MAX_JSON_BYTES) {
        throw new Error("INVALID_STORED_DISCIPLESHIP_RECORD");
      }
      const record = this.canonical(JSON.parse(entity.recordJson));
      if (JSON.stringify(record) !== entity.recordJson ||
          JSON.stringify(this.identity(record)) !== address.identityJson) {
        throw new Error("INVALID_STORED_DISCIPLESHIP_RECORD");
      }
      return record;
    } catch {
      throw new Error("INVALID_STORED_DISCIPLESHIP_RECORD");
    }
  }
}
