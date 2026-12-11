import { readCurriculumCatalog, readCurriculumModule, type CurriculumCatalog } from "../../domain/curriculum/curriculumCatalog";
import {
  createMentorAssignment, isMentorAssignment, isMentorSuitabilityApproval, type MentorAssignment
} from "../../domain/discipleship/mentorAssignment";
import { isParticipantEnrollment, validEnrollmentIdentifier, validUtcTimestamp } from "../../domain/discipleship/participantEnrollment";
import type { DiscipleshipMentorAssignmentRepository } from "../../repositories/discipleshipMentorAssignmentRepository";
import type { ParticipantEnrollmentRepository } from "../../repositories/participantEnrollmentRepository";
import {
  resolveTrustedMinistryAuthorizationContext,
  type ResolveTrustedMinistryAuthorizationContextDependencies
} from "../authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

export type AssignMentorDependencies = {
  verification: EntraStaffTokenVerificationConfiguration;
  authorization: Required<ResolveTrustedMinistryAuthorizationContextDependencies>;
  enrollments: Pick<ParticipantEnrollmentRepository, "get">;
  repository: DiscipleshipMentorAssignmentRepository;
  catalog: CurriculumCatalog;
  // The trusted synthetic provider returns all suitability records for the requested mentor.
  readMentorSuitability: (mentorStaffId: string) => Promise<unknown>;
  now: () => string;
};

type MentorAssignmentErrorCode = "ACCESS_DENIED" | "INVALID_INPUT" | "INVALID_CURRICULUM" |
  "ENROLLMENT_UNAVAILABLE" | "CURRICULUM_MISMATCH" | "MENTOR_UNAVAILABLE" |
  "MENTOR_UNSUITABLE" | "DUPLICATE_ASSIGNMENT" | "RETRY_CONFLICT" | "UNAVAILABLE";

export class MentorAssignmentError extends Error {
  constructor(readonly code: MentorAssignmentErrorCode) {
    super(code);
    this.name = "MentorAssignmentError";
  }
}

async function authorize(accessToken: string, dependencies: AssignMentorDependencies): Promise<string> {
  if (typeof accessToken !== "string" || !accessToken.trim() ||
      !dependencies?.authorization?.readStaffDirectory ||
      !dependencies.authorization.resolveSigningKey || !dependencies.authorization.readMinistryAreas) {
    throw new MentorAssignmentError("ACCESS_DENIED");
  }
  try {
    const actor = await resolveTrustedMinistryAuthorizationContext(
      accessToken, dependencies.verification, {
        readStaffDirectory: dependencies.authorization.readStaffDirectory,
        resolveSigningKey: dependencies.authorization.resolveSigningKey,
        // Ministry Leaders are denied without resolving their ministry-area scope.
        readMinistryAreas: async () => { throw new MentorAssignmentError("ACCESS_DENIED"); }
      }
    );
    if (actor.active === true && actor.role === "pastor" && validEnrollmentIdentifier(actor.verifiedStaffId)) {
      return actor.verifiedStaffId;
    }
  } catch {
    throw new MentorAssignmentError("ACCESS_DENIED");
  }
  throw new MentorAssignmentError("ACCESS_DENIED");
}

async function requireSuitableMentor(mentorStaffId: string, dependencies: AssignMentorDependencies): Promise<string> {
  let directory;
  try {
    directory = await dependencies.authorization.readStaffDirectory();
  } catch {
    throw new MentorAssignmentError("UNAVAILABLE");
  }
  if (!Array.isArray(directory)) throw new MentorAssignmentError("UNAVAILABLE");
  const matches = directory.filter(staff => staff?.staffId === mentorStaffId);
  if (matches.length !== 1 || matches[0].status !== "active") {
    throw new MentorAssignmentError("MENTOR_UNAVAILABLE");
  }
  let records: unknown;
  try {
    records = await dependencies.readMentorSuitability(mentorStaffId);
  } catch {
    throw new MentorAssignmentError("UNAVAILABLE");
  }
  if (!Array.isArray(records)) throw new MentorAssignmentError("UNAVAILABLE");
  if (records.length !== 1 || !isMentorSuitabilityApproval(records[0]) ||
      records[0].mentorStaffId !== mentorStaffId) {
    throw new MentorAssignmentError("MENTOR_UNSUITABLE");
  }
  return records[0].evidenceRef;
}

export async function assignMentor(
  input: { accessToken: string; visitorId: string; mentorStaffId: string; requestId: string },
  dependencies: AssignMentorDependencies
): Promise<{ created: boolean; assignment: MentorAssignment }> {
  const actor = await authorize(input?.accessToken, dependencies);
  const { visitorId, mentorStaffId, requestId } = input;
  if (!validEnrollmentIdentifier(visitorId) || !validEnrollmentIdentifier(mentorStaffId) ||
      !validEnrollmentIdentifier(requestId)) throw new MentorAssignmentError("INVALID_INPUT");
  let catalog: CurriculumCatalog;
  try {
    catalog = readCurriculumCatalog(dependencies.catalog);
  } catch {
    throw new MentorAssignmentError("INVALID_CURRICULUM");
  }
  let enrollment: unknown;
  try {
    enrollment = await dependencies.enrollments.get(visitorId, catalog.curriculumId);
  } catch {
    throw new MentorAssignmentError("UNAVAILABLE");
  }
  if (!isParticipantEnrollment(enrollment) || enrollment.visitorId !== visitorId ||
      enrollment.curriculumId !== catalog.curriculumId) throw new MentorAssignmentError("ENROLLMENT_UNAVAILABLE");
  if (enrollment.curriculumVersion !== catalog.version) throw new MentorAssignmentError("CURRICULUM_MISMATCH");
  try {
    if (catalog.stages[0].stageId !== enrollment.initialStageId ||
        readCurriculumModule(catalog, enrollment.week).stageId !== enrollment.stageId) {
      throw new MentorAssignmentError("ENROLLMENT_UNAVAILABLE");
    }
  } catch {
    throw new MentorAssignmentError("ENROLLMENT_UNAVAILABLE");
  }
  const enrollmentSnapshot = Object.freeze({ ...enrollment });
  const suitabilityEvidenceRef = await requireSuitableMentor(mentorStaffId, dependencies);
  let assignedAt: string;
  try {
    assignedAt = dependencies.now();
  } catch {
    throw new MentorAssignmentError("UNAVAILABLE");
  }
  if (!validUtcTimestamp(assignedAt)) throw new MentorAssignmentError("UNAVAILABLE");
  const candidate = createMentorAssignment({
    enrollment: enrollmentSnapshot, mentorStaffId, suitabilityEvidenceRef, requestId, assignedByStaffId: actor, assignedAt
  });
  let outcome: "created" | "exists" | "uncertain";
  try {
    outcome = await dependencies.repository.createIfAbsent(candidate);
  } catch {
    outcome = "uncertain";
  }
  if (outcome === "created") return { created: true, assignment: candidate };
  if (outcome !== "exists" && outcome !== "uncertain") throw new MentorAssignmentError("UNAVAILABLE");
  let existing: unknown;
  try {
    existing = await dependencies.repository.get(visitorId, catalog.curriculumId);
  } catch {
    throw new MentorAssignmentError("UNAVAILABLE");
  }
  if (!isMentorAssignment(existing) || existing.visitorId !== visitorId ||
      existing.curriculumId !== catalog.curriculumId) throw new MentorAssignmentError("UNAVAILABLE");
  if (existing.requestId !== requestId) throw new MentorAssignmentError("DUPLICATE_ASSIGNMENT");
  if (existing.mentorStaffId !== mentorStaffId || existing.curriculumVersion !== catalog.version ||
      existing.assignedByStaffId !== actor) {
    throw new MentorAssignmentError("RETRY_CONFLICT");
  }
  if (outcome === "uncertain" && existing.suitabilityEvidenceRef !== suitabilityEvidenceRef) {
    throw new MentorAssignmentError("UNAVAILABLE");
  }
  return { created: false, assignment: Object.freeze({ ...existing }) };
}
