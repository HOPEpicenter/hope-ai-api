import { isMentorAssignment, type MentorAssignment } from "../domain/discipleship/mentorAssignment";
import { validEnrollmentIdentifier } from "../domain/discipleship/participantEnrollment";
import type { DiscipleshipMentorAssignmentRepository } from "./discipleshipMentorAssignmentRepository";
import { DiscipleshipCreateOnlyTable, type DiscipleshipCreateReadTable } from "./discipleshipCreateOnlyTable";

function assignmentIdentity(visitorId: string, curriculumId: string): readonly string[] {
  if (!validEnrollmentIdentifier(visitorId) || typeof curriculumId !== "string" ||
      !curriculumId.length || curriculumId !== curriculumId.trim()) throw new Error("INVALID_MENTOR_IDENTITY");
  return [visitorId, curriculumId];
}

function canonicalAssignment(value: unknown): MentorAssignment {
  if (!isMentorAssignment(value)) throw new Error("INVALID_MENTOR_RECORD");
  return {
    visitorId: value.visitorId, curriculumId: value.curriculumId, curriculumVersion: value.curriculumVersion,
    mentorStaffId: value.mentorStaffId, suitabilityEvidenceRef: value.suitabilityEvidenceRef,
    requestId: value.requestId, assignedByStaffId: value.assignedByStaffId,
    assignedAt: value.assignedAt, status: value.status
  };
}

/** Create-only mentor relationships. Persistence is not suitability or access approval. */
export class DiscipleshipMentorAssignmentStorageRepository implements DiscipleshipMentorAssignmentRepository {
  private readonly assignments: DiscipleshipCreateOnlyTable<MentorAssignment>;

  constructor(table: DiscipleshipCreateReadTable) {
    this.assignments = new DiscipleshipCreateOnlyTable(table, "mentor-assignment", canonicalAssignment,
      r => assignmentIdentity(r.visitorId, r.curriculumId));
  }

  createIfAbsent(assignment: MentorAssignment): Promise<"created" | "exists"> {
    return this.assignments.create(assignment);
  }
  async get(visitorId: string, curriculumId: string): Promise<MentorAssignment | null> {
    return this.assignments.get(assignmentIdentity(visitorId, curriculumId));
  }
}
