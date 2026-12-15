import { createHash } from "node:crypto";
import type { TableClient, TransactionAction } from "@azure/data-tables";
import { isParticipantEnrollment, validEnrollmentIdentifier, type ParticipantEnrollment } from "../domain/discipleship/participantEnrollment";
import type { ParticipantEnrollmentRepository, StageAdvancementEnrollmentRepository, StageDecisionReceipt } from "./participantEnrollmentRepository";
import { readCurriculumCatalog, type CurriculumCatalog } from "../domain/curriculum/curriculumCatalog";
import { enrollmentMatchesCatalog, isStageDecisionForCatalog, type StageDecision } from "../domain/discipleship/stageAdvancement";

const HEAD_ROW = "enrollment";
const MAX_JSON_BYTES = 16384;

export function enrollmentPartitionKey(visitorId: string, curriculumId: string): string {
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

/** Build the same conditional enrollment head update for all authoritative mutations. */
function canonicalPendingReviews(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 256 || value.some(x => !validEnrollmentIdentifier(x)) ||
      new Set(value).size !== value.length || JSON.stringify(value) !== JSON.stringify([...value].sort())) {
    throw new Error("INVALID_PENDING_EVIDENCE_REVIEWS");
  }
  return [...value];
}

export function enrollmentRevisionAction(enrollment: ParticipantEnrollment, revisionAfter: number, etag: string,
    pendingReviewRefs: readonly string[] = []): TransactionAction {
  if (!Number.isSafeInteger(revisionAfter) || revisionAfter < 1 ||
      typeof etag !== "string" || !etag.length || etag === "*") throw new Error("INVALID_ENROLLMENT_REVISION");
  const record = canonicalRecord(enrollment);
  return ["update", { partitionKey: enrollmentPartitionKey(record.visitorId, record.curriculumId),
    rowKey: HEAD_ROW, schemaVersion: 1, revision: revisionAfter, visitorId: record.visitorId,
    curriculumId: record.curriculumId, enrollmentJson: JSON.stringify(record),
    pendingReviewRefsJson: JSON.stringify(canonicalPendingReviews(pendingReviewRefs)) }, "Replace", { etag }];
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
 * creation, upserts, or progress writes. The transactional extension below uses atomic
 * same-partition head/receipt transactions; revision zero is the initial head.
 */
export class ParticipantEnrollmentStorageRepository implements ParticipantEnrollmentRepository {
  constructor(private readonly table: Pick<TableClient, "createEntity" | "getEntity">) {}

  async createIfAbsent(enrollment: ParticipantEnrollment): Promise<"created" | "exists"> {
    const record = canonicalRecord(enrollment);
    if (record.week !== 1 || record.stageId !== record.initialStageId) {
      throw new Error("INVALID_INITIAL_ENROLLMENT");
    }
    const key = enrollmentPartitionKey(record.visitorId, record.curriculumId);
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
    const head = await this.readHead(visitorId, curriculumId);
    return head === null ? null : head.enrollment;
  }

  /** Internal shared persistence boundary. Never expose the ETag to a caller. */
  async readHead(visitorId: string, curriculumId: string) {
    const key = enrollmentPartitionKey(visitorId, curriculumId);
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
      const pendingReviewRefs = entity.pendingReviewRefsJson === undefined ? [] :
        canonicalPendingReviews(JSON.parse(typeof entity.pendingReviewRefsJson === "string" ? entity.pendingReviewRefsJson : "null"));
      if (entity.pendingReviewRefsJson !== undefined && JSON.stringify(pendingReviewRefs) !== entity.pendingReviewRefsJson) throw new Error("INVALID_REVIEW_HEAD");
      return { enrollment: record, revision: entity.revision, etag: entity.etag, pendingReviewRefs };
    } catch {
      throw new Error("INVALID_STORED_ENROLLMENT");
    }
  }
}

function decisionRow(requestId: string): string {
  if (!validEnrollmentIdentifier(requestId)) throw new Error("INVALID_DECISION_IDENTITY");
  return `decision-${requestId}`;
}

function canonicalDecision(value: unknown, catalog: CurriculumCatalog): StageDecision {
  if (!isStageDecisionForCatalog(value, catalog)) throw new Error("INVALID_STAGE_DECISION");
  const decision: StageDecision = {
    requestId: value.requestId, visitorId: value.visitorId, curriculumId: value.curriculumId,
    curriculumVersion: value.curriculumVersion, expectedRevision: value.expectedRevision,
    outcome: value.outcome, actorStaffId: value.actorStaffId, decidedAt: value.decidedAt,
    previousStageId: value.previousStageId, previousWeek: value.previousWeek,
    proposedStageId: value.proposedStageId, proposedWeek: value.proposedWeek,
    evidence: value.evidence.map(item => ({ moduleId: item.moduleId, week: item.week,
      state: item.state, evidenceRef: item.evidenceRef }))
  };
  if (Buffer.byteLength(JSON.stringify(decision), "utf8") > MAX_JSON_BYTES) throw new Error("DECISION_RECORD_TOO_LARGE");
  return decision;
}

export type StageAdvancementTable = Pick<TableClient, "createEntity" | "getEntity" | "submitTransaction">;

/** Disconnected transactional extension of the existing enrollment repository.
 * Same head address/schema, separate create-only receipts, no table lifecycle,
 * environment access, authorization decisions or live wiring. */
export class StageAdvancementStorageRepository extends ParticipantEnrollmentStorageRepository implements StageAdvancementEnrollmentRepository {
  private readonly catalog: CurriculumCatalog;
  constructor(private readonly transactions: StageAdvancementTable, catalog: CurriculumCatalog) {
    super(transactions);
    this.catalog = readCurriculumCatalog(catalog);
  }

  private async decisionHead(visitorId: string, curriculumId: string) {
    if (curriculumId !== this.catalog.curriculumId) throw new Error("INVALID_DECISION_IDENTITY");
    const head = await this.readHead(visitorId, curriculumId);
    if (head === null) return null;
    if (!enrollmentMatchesCatalog(head.enrollment, this.catalog) ||
        typeof head.etag !== "string" || !head.etag.length || head.etag === "*") {
      throw new Error("INVALID_DECISION_HEAD");
    }
    return { enrollment: head.enrollment, revision: head.revision, etag: head.etag, pendingReviewRefs: head.pendingReviewRefs };
  }

  async getForDecision(visitorId: string, curriculumId: string): Promise<{ enrollment: ParticipantEnrollment; revision: number } | null> {
    const head = await this.decisionHead(visitorId, curriculumId);
    return head === null ? null : { enrollment: head.enrollment, revision: head.revision };
  }

  async getDecision(visitorId: string, curriculumId: string, requestId: string): Promise<StageDecisionReceipt | null> {
    if (curriculumId !== this.catalog.curriculumId) throw new Error("INVALID_DECISION_IDENTITY");
    const key = enrollmentPartitionKey(visitorId, curriculumId), row = decisionRow(requestId);
    let entity;
    try { entity = await this.transactions.getEntity(key, row); }
    catch (error) {
      const { status, code } = storageError(error);
      if (status === 404 && (code === "ResourceNotFound" || code === "EntityNotFound")) return null;
      throw new Error("DECISION_READ_UNAVAILABLE");
    }
    let decision: StageDecision;
    try {
      if (entity.partitionKey !== key || entity.rowKey !== row || entity.schemaVersion !== 1 ||
          entity.recordType !== "stage-decision" || entity.visitorId !== visitorId || entity.curriculumId !== curriculumId ||
          entity.requestId !== requestId || typeof entity.decisionJson !== "string" ||
          Buffer.byteLength(entity.decisionJson, "utf8") > MAX_JSON_BYTES) throw new Error("INVALID_STORED_DECISION");
      decision = canonicalDecision(JSON.parse(entity.decisionJson), this.catalog);
      if (decision.visitorId !== visitorId || decision.curriculumId !== curriculumId || decision.requestId !== requestId ||
          entity.revisionAfter !== decision.expectedRevision + 1 || JSON.stringify(decision) !== entity.decisionJson) {
        throw new Error("INVALID_STORED_DECISION");
      }
    } catch { throw new Error("INVALID_STORED_DECISION"); }
    // Receipt first, head second: a later committed head is valid historical evidence.
    const head = await this.decisionHead(visitorId, curriculumId);
    const revisionAfter = decision.expectedRevision + 1;
    const week = decision.outcome === "APPROVE" ? decision.proposedWeek : decision.previousWeek;
    const stage = decision.outcome === "APPROVE" ? decision.proposedStageId : decision.previousStageId;
    if (!head || head.revision < revisionAfter || head.enrollment.week < week ||
        (head.revision === revisionAfter && (head.enrollment.week !== week || head.enrollment.stageId !== stage))) {
      throw new Error("INCONSISTENT_DECISION_RECEIPT");
    }
    return { decision, revisionAfter };
  }

  async recordDecision(value: StageDecision): Promise<"recorded" | "exists" | "stale" | "missing" | "uncertain" | "review_required"> {
    // Snapshot before any await. Domain validation does not establish authorization.
    const decision = canonicalDecision(value, this.catalog);
    const { visitorId, curriculumId, requestId } = decision;
    const key = enrollmentPartitionKey(visitorId, curriculumId), row = decisionRow(requestId);
    if (await this.getDecision(visitorId, curriculumId, requestId)) return "exists";
    const head = await this.decisionHead(visitorId, curriculumId);
    if (!head) return "missing";
    if (head.revision !== decision.expectedRevision || head.enrollment.curriculumVersion !== decision.curriculumVersion ||
        head.enrollment.stageId !== decision.previousStageId || head.enrollment.week !== decision.previousWeek) {
      // A concurrent matching request may have committed between the point reads.
      return await this.getDecision(visitorId, curriculumId, requestId) ? "exists" : "stale";
    }
    if (decision.outcome === "APPROVE" && head.pendingReviewRefs.length > 0) {
      return await this.getDecision(visitorId, curriculumId, requestId) ? "exists" : "review_required";
    }
    const revisionAfter = head.revision + 1;
    const enrollment = canonicalRecord(decision.outcome === "APPROVE" ? {
      ...head.enrollment, stageId: decision.proposedStageId, week: decision.proposedWeek
    } : head.enrollment);
    const actions: TransactionAction[] = [
      ["create", { partitionKey: key, rowKey: row, schemaVersion: 1, recordType: "stage-decision",
        visitorId, curriculumId, requestId, revisionAfter, decisionJson: JSON.stringify(decision) }],
      enrollmentRevisionAction(enrollment, revisionAfter, head.etag, head.pendingReviewRefs)
    ];
    try {
      await this.transactions.submitTransaction(actions);
      return "recorded";
    } catch (error) {
      const { status } = storageError(error);
      if (status !== 409 && status !== 412) return "uncertain";
      // No automatic resubmission. Check receipt before classifying a conflict.
      try {
        if (await this.getDecision(visitorId, curriculumId, requestId)) return "exists";
        const current = await this.decisionHead(visitorId, curriculumId);
        if (await this.getDecision(visitorId, curriculumId, requestId)) return "exists";
        if (current && (current.revision !== head.revision || current.etag !== head.etag)) return "stale";
      } catch { return "uncertain"; }
      return "uncertain";
    }
  }
}
