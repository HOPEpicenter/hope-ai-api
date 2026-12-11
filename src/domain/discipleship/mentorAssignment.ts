import { isParticipantEnrollment, validEnrollmentIdentifier, validUtcTimestamp, type ParticipantEnrollment } from "./participantEnrollment";

export type MentorSuitabilityApproval = Readonly<{
  mentorStaffId: string;
  status: "approved";
  evidenceRef: string;
}>;

export type MentorAssignment = Readonly<{
  visitorId: string;
  curriculumId: string;
  curriculumVersion: string;
  mentorStaffId: string;
  suitabilityEvidenceRef: string;
  requestId: string;
  assignedByStaffId: string;
  assignedAt: string;
  status: "active";
}>;

function hasExactKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

export function isMentorSuitabilityApproval(value: unknown): value is MentorSuitabilityApproval {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !hasExactKeys(value, ["mentorStaffId", "status", "evidenceRef"])) return false;
  const approval = value as Partial<MentorSuitabilityApproval>;
  return validEnrollmentIdentifier(approval.mentorStaffId) && approval.status === "approved" &&
    validEnrollmentIdentifier(approval.evidenceRef);
}

export function isMentorAssignment(value: unknown): value is MentorAssignment {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !hasExactKeys(value, [
        "visitorId", "curriculumId", "curriculumVersion", "mentorStaffId", "suitabilityEvidenceRef",
        "requestId", "assignedByStaffId", "assignedAt", "status"
      ])) return false;
  const assignment = value as Partial<MentorAssignment>;
  return validEnrollmentIdentifier(assignment.visitorId) &&
    typeof assignment.curriculumId === "string" && assignment.curriculumId.length > 0 &&
    assignment.curriculumId === assignment.curriculumId.trim() &&
    typeof assignment.curriculumVersion === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(assignment.curriculumVersion) &&
    validEnrollmentIdentifier(assignment.mentorStaffId) &&
    validEnrollmentIdentifier(assignment.suitabilityEvidenceRef) &&
    validEnrollmentIdentifier(assignment.requestId) &&
    validEnrollmentIdentifier(assignment.assignedByStaffId) &&
    validUtcTimestamp(assignment.assignedAt) && assignment.status === "active";
}

export function createMentorAssignment(input: {
  enrollment: ParticipantEnrollment;
  mentorStaffId: string;
  suitabilityEvidenceRef: string;
  requestId: string;
  assignedByStaffId: string;
  assignedAt: string;
}): MentorAssignment {
  if (!isParticipantEnrollment(input.enrollment)) throw new Error("INVALID_ENROLLMENT");
  const assignment = {
    visitorId: input.enrollment.visitorId,
    curriculumId: input.enrollment.curriculumId,
    curriculumVersion: input.enrollment.curriculumVersion,
    mentorStaffId: input.mentorStaffId,
    suitabilityEvidenceRef: input.suitabilityEvidenceRef,
    requestId: input.requestId,
    assignedByStaffId: input.assignedByStaffId,
    assignedAt: input.assignedAt,
    status: "active" as const
  };
  if (!isMentorAssignment(assignment)) throw new Error("INVALID_MENTOR_ASSIGNMENT");
  return Object.freeze(assignment);
}
