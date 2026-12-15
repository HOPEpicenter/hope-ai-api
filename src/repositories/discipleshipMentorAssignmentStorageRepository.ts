import type { TableClient } from "@azure/data-tables";
import { isDeepStrictEqual } from "node:util";
import { isMentorAssignment, type MentorAssignment } from "../domain/discipleship/mentorAssignment";
import { validEnrollmentIdentifier } from "../domain/discipleship/participantEnrollment";
import type { DiscipleshipMentorAssignmentRepository } from "./discipleshipMentorAssignmentRepository";
import { DiscipleshipCreateOnlyTable, type DiscipleshipCreateReadTable } from "./discipleshipCreateOnlyTable";

function assignmentIdentity(visitorId: string, curriculumId: string): readonly string[] {
  if (!validEnrollmentIdentifier(visitorId) || typeof curriculumId !== "string" ||
      !curriculumId.length || curriculumId !== curriculumId.trim()) throw new Error("INVALID_MENTOR_IDENTITY");
  return [visitorId, curriculumId];
}

export function canonicalAssignment(value: unknown): MentorAssignment {
  if (!isMentorAssignment(value)) throw new Error("INVALID_MENTOR_RECORD");
  return {
    visitorId: value.visitorId, curriculumId: value.curriculumId, curriculumVersion: value.curriculumVersion,
    mentorStaffId: value.mentorStaffId, suitabilityEvidenceRef: value.suitabilityEvidenceRef,
    requestId: value.requestId, assignedByStaffId: value.assignedByStaffId,
    assignedAt: value.assignedAt, status: value.status
  };
}

export type MentorAssignmentOperationOutcome = Readonly<{
  operationId: string;
  candidate: MentorAssignment;
  outcome: "committed" | "cancelled";
}>;

function missing(error: unknown): boolean {
  const e = error as {statusCode?: number; code?: string; details?: {errorCode?: string}};
  return e?.statusCode === 404 && ["ResourceNotFound", "EntityNotFound"].includes(e.details?.errorCode ?? e.code ?? "");
}

/** Create-only mentor relationships. Persistence is not suitability or access approval. */
export class DiscipleshipMentorAssignmentStorageRepository implements DiscipleshipMentorAssignmentRepository {
  private readonly assignments: DiscipleshipCreateOnlyTable<MentorAssignment>;

  constructor(private readonly table: DiscipleshipCreateReadTable & Partial<Pick<TableClient,"submitTransaction">>) {
    this.assignments = new DiscipleshipCreateOnlyTable(table, "mentor-assignment", canonicalAssignment,
      r => assignmentIdentity(r.visitorId, r.curriculumId));
  }

  createIfAbsent(assignment: MentorAssignment): Promise<"created" | "exists"> {
    return this.assignments.create(assignment);
  }
  private operationEntity(candidate: MentorAssignment, operationId: string, outcome: MentorAssignmentOperationOutcome["outcome"]) {
    if (!validEnrollmentIdentifier(operationId)) throw new Error("INVALID_MENTOR_OPERATION");
    const record = { operationId, candidate: canonicalAssignment(candidate), outcome };
    const prepared = this.assignments.prepareCreateEntity(record.candidate);
    const recordJson = JSON.stringify(record);
    if (Buffer.byteLength(recordJson,"utf8") > 16384) throw new Error("MENTOR_OPERATION_TOO_LARGE");
    return { partitionKey: prepared.partitionKey, rowKey: `operation-${operationId}`, schemaVersion: 1, recordType: "mentor-assignment-operation", recordJson };
  }

  private async assignmentState(candidate: MentorAssignment) {
    const address=this.assignments.prepareCreateEntity(candidate);
    let row;
    try {row=await this.table.getEntity(address.partitionKey,address.rowKey);}
    catch(error){if(missing(error))return null;throw new Error("MENTOR_ASSIGNMENT_UNAVAILABLE");}
    const assignment=await this.get(candidate.visitorId,candidate.curriculumId);
    if(!assignment||row.partitionKey!==address.partitionKey||row.rowKey!==address.rowKey||
        (row.operationId!==undefined&&!validEnrollmentIdentifier(row.operationId))) throw new Error("MENTOR_ASSIGNMENT_CORRUPT");
    return {assignment,operationId:row.operationId};
  }

  async readOperation(candidate: MentorAssignment, operationId: string): Promise<MentorAssignmentOperationOutcome | null> {
    const expected = this.operationEntity(candidate,operationId,"committed");
    let stored;
    try { stored = await this.table.getEntity(expected.partitionKey,expected.rowKey); }
    catch (error) { if (missing(error)) return null; throw new Error("MENTOR_OPERATION_UNAVAILABLE"); }
    if (stored.partitionKey !== expected.partitionKey || stored.rowKey !== expected.rowKey || stored.schemaVersion !== 1 ||
        stored.recordType !== expected.recordType || typeof stored.recordJson !== "string" || Buffer.byteLength(stored.recordJson,"utf8") > 16384) throw new Error("MENTOR_OPERATION_CORRUPT");
    const raw = JSON.parse(stored.recordJson) as MentorAssignmentOperationOutcome;
    if (raw?.outcome !== "committed" && raw?.outcome !== "cancelled") throw new Error("MENTOR_OPERATION_CORRUPT");
    if (stored.recordJson !== this.operationEntity(candidate,operationId,raw.outcome).recordJson) throw new Error("MENTOR_OPERATION_CORRUPT");
    const assignment=await this.assignmentState(candidate);
    if (raw.outcome === "committed" ? !assignment || assignment.operationId!==operationId || !isDeepStrictEqual(assignment.assignment,canonicalAssignment(candidate)) : assignment?.operationId===operationId) throw new Error("MENTOR_OPERATION_CORRUPT");
    return raw;
  }

  /** The cancellation row and assignment transaction compete on the same
   * immutable operation key. Absence of an assignment never proves that a
   * delayed create has stopped. No deletion or overwrite of assignments. */
  async cancelOperation(candidate: MentorAssignment, operationId: string): Promise<MentorAssignmentOperationOutcome> {
    const before = await this.readOperation(candidate,operationId);
    if (before) return before;
    // A row bearing this operation ID cannot exist without its committed
    // receipt. Re-read for a racing commit; never mask missing provenance.
    const assignment=await this.assignmentState(candidate);
    if(assignment?.operationId===operationId) {
      const committed=await this.readOperation(candidate,operationId);
      if(committed?.outcome!=="committed")throw new Error("MENTOR_OPERATION_CORRUPT");
      return committed;
    }
    try { await this.table.createEntity(this.operationEntity(candidate,operationId,"cancelled")); } catch { /* read authoritative outcome */ }
    const after = await this.readOperation(candidate,operationId);
    if (!after) throw new Error("MENTOR_OPERATION_UNCONFIRMED");
    return after;
  }

  async commitOperation(candidate: MentorAssignment, operationId: string): Promise<MentorAssignmentOperationOutcome> {
    const before = await this.readOperation(candidate,operationId);
    if (before) return before;
    if (!this.table.submitTransaction) throw new Error("MENTOR_TRANSACTION_UNAVAILABLE");
    const assignment = {...this.assignments.prepareCreateEntity(candidate),operationId};
    try { await this.table.submitTransaction([["create",assignment],["create",this.operationEntity(candidate,operationId,"committed")]]); } catch { /* read authoritative outcome */ }
    const after = await this.readOperation(candidate,operationId);
    if (after) return after;
    // An occupied immutable assignment key prevents the delayed transaction
    // from creating its row. Still fence this particular operation explicitly.
    if (await this.get(candidate.visitorId,candidate.curriculumId)) return this.cancelOperation(candidate,operationId);
    throw new Error("MENTOR_ASSIGNMENT_UNCONFIRMED");
  }

  async get(visitorId: string, curriculumId: string): Promise<MentorAssignment | null> {
    return this.assignments.get(assignmentIdentity(visitorId, curriculumId));
  }
}
