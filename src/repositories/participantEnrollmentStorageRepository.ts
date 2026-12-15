import { createHash } from "node:crypto";
import type { TableClient } from "@azure/data-tables";
import { isParticipantEnrollment, validEnrollmentIdentifier, type ParticipantEnrollment } from "../domain/discipleship/participantEnrollment";
import type { ParticipantEnrollmentRepository } from "./participantEnrollmentRepository";

const HEAD_ROW = "enrollment";
const MAX_JSON_BYTES = 16384;

function partitionKey(visitorId: string, curriculumId: string): string {
  if (!validEnrollmentIdentifier(visitorId) || typeof curriculumId !== "string" ||
      !curriculumId.length || curriculumId.trim() !== curriculumId) {
    throw new Error("INVALID_ENROLLMENT_IDENTITY");
  }
  // JSON tuple framing avoids delimiter ambiguity. Version is intentionally absent.
  return `enrollment-${createHash("sha256").update(JSON.stringify([visitorId, curriculumId]), "utf8").digest("hex")}`;
}

function canonicalRecord(value: unknown): ParticipantEnrollment {
  if (!isParticipantEnrollment(value)) throw new Error("INVALID_ENROLLMENT_RECORD");
  const record: ParticipantEnrollment = {
    visitorId: value.visitorId, curriculumId: value.curriculumId,
    curriculumVersion: value.curriculumVersion, requestId: value.requestId,
    initialStageId: value.initialStageId, stageId: value.stageId, week: value.week,
    status: value.status, enrolledByStaffId: value.enrolledByStaffId,
    enrolledAt: value.enrolledAt, participationAgreed: value.participationAgreed,
    cohortId: value.cohortId, mentorStaffId: value.mentorStaffId
  };
  if (Buffer.byteLength(JSON.stringify(record), "utf8") > MAX_JSON_BYTES) {
    throw new Error("ENROLLMENT_RECORD_TOO_LARGE");
  }
  return record;
}

function storageError(error: unknown): { status: unknown; code: unknown } {
  if (!error || typeof error !== "object") return { status: undefined, code: undefined };
  try {
    const e = error as { statusCode?: unknown; code?: unknown; details?: { errorCode?: unknown } };
    // Azure Tables SDK can expose the service code in parsed response details.
    // Prefer that specific code; older SDKs and test doubles may use e.code.
    const serviceCode = e.details?.errorCode;
    return { status: e.statusCode, code: typeof serviceCode === "string" && serviceCode.length > 0 ? serviceCode : e.code };
  } catch {
    return { status: undefined, code: undefined };
  }
}

/** Disconnected create/read adapter. The caller owns table lifecycle and access.
 * No authorization decisions, endpoint registration, environment lookup, table
 * creation, upserts, or progress writes. Future decisions must use atomic
 * same-partition head/receipt transactions; revision zero is the initial head.
 */
export class ParticipantEnrollmentStorageRepository implements ParticipantEnrollmentRepository {
  constructor(private readonly table: Pick<TableClient, "createEntity" | "getEntity">) {}

  async createIfAbsent(enrollment: ParticipantEnrollment): Promise<"created" | "exists"> {
    const record = canonicalRecord(enrollment);
    if (record.week !== 1 || record.stageId !== record.initialStageId) {
      throw new Error("INVALID_INITIAL_ENROLLMENT");
    }
    const key = partitionKey(record.visitorId, record.curriculumId);
    try {
      await this.table.createEntity({
        partitionKey: key, rowKey: HEAD_ROW, schemaVersion: 1, revision: 0,
        visitorId: record.visitorId, curriculumId: record.curriculumId,
        enrollmentJson: JSON.stringify(record)
      });
      return "created";
    } catch (error) {
      const { status, code } = storageError(error);
      if (status === 409 && code === "EntityAlreadyExists") return "exists";
      // Preserve uncertainty: the service owns validated readback.
      throw new Error("ENROLLMENT_CREATE_UNCERTAIN");
    }
  }

  async get(visitorId: string, curriculumId: string): Promise<ParticipantEnrollment | null> {
    const key = partitionKey(visitorId, curriculumId);
    let entity;
    try {
      entity = await this.table.getEntity(key, HEAD_ROW);
    } catch (error) {
      const { status, code } = storageError(error);
      if (status === 404 && (code === "ResourceNotFound" || code === "EntityNotFound")) return null;
      throw new Error("ENROLLMENT_READ_UNAVAILABLE");
    }
    try {
      if (entity.partitionKey !== key || entity.rowKey !== HEAD_ROW ||
          entity.schemaVersion !== 1 || entity.visitorId !== visitorId ||
          entity.curriculumId !== curriculumId || typeof entity.revision !== "number" ||
          !Number.isSafeInteger(entity.revision) || entity.revision < 0 ||
          typeof entity.enrollmentJson !== "string" ||
          Buffer.byteLength(entity.enrollmentJson, "utf8") > MAX_JSON_BYTES) {
        throw new Error("INVALID_STORED_ENROLLMENT");
      }
      const record = canonicalRecord(JSON.parse(entity.enrollmentJson));
      if (record.visitorId !== visitorId || record.curriculumId !== curriculumId ||
          JSON.stringify(record) !== entity.enrollmentJson ||
          (entity.revision === 0 && (record.week !== 1 || record.stageId !== record.initialStageId))) {
        throw new Error("INVALID_STORED_ENROLLMENT");
      }
      return record;
    } catch {
      throw new Error("INVALID_STORED_ENROLLMENT");
    }
  }
}
