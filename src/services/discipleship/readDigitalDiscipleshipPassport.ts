import { readCurriculumCatalog, readCurriculumModule, type CurriculumCatalog } from "../../domain/curriculum/curriculumCatalog";
import { isCohortMembership } from "../../domain/discipleship/cohort";
import { projectDigitalDiscipleshipPassport, type DigitalDiscipleshipPassport } from "../../domain/discipleship/digitalDiscipleshipPassport";
import { isMentorAssignment } from "../../domain/discipleship/mentorAssignment";
import { isParticipantEnrollment, validEnrollmentIdentifier } from "../../domain/discipleship/participantEnrollment";
import type { DiscipleshipCohortRepository } from "../../repositories/discipleshipCohortRepository";
import type { DiscipleshipMentorAssignmentRepository } from "../../repositories/discipleshipMentorAssignmentRepository";
import type { ParticipantEnrollmentRepository } from "../../repositories/participantEnrollmentRepository";
import {
  resolveTrustedMinistryAuthorizationContext,
  type ResolveTrustedMinistryAuthorizationContextDependencies
} from "../authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

export type ReadDigitalDiscipleshipPassportDependencies = {
  verification: EntraStaffTokenVerificationConfiguration;
  authorization: Required<ResolveTrustedMinistryAuthorizationContextDependencies>;
  enrollments: Pick<ParticipantEnrollmentRepository, "get">;
  cohorts: Pick<DiscipleshipCohortRepository, "getMembership">;
  mentors: Pick<DiscipleshipMentorAssignmentRepository, "get">;
  catalog: CurriculumCatalog;
  // Only trusted synthetic composition may assert a complete, verified evidence snapshot.
  readCompletionEvidence: (identity: Readonly<{
    visitorId: string; curriculumId: string; curriculumVersion: string;
  }>) => Promise<unknown>;
};

type PassportErrorCode = "ACCESS_DENIED" | "INVALID_INPUT" | "INVALID_CURRICULUM" |
  "ENROLLMENT_UNAVAILABLE" | "CURRICULUM_MISMATCH" | "RELATIONSHIP_UNAVAILABLE" | "UNAVAILABLE";

export class DigitalDiscipleshipPassportError extends Error {
  constructor(readonly code: PassportErrorCode) {
    super(code);
    this.name = "DigitalDiscipleshipPassportError";
  }
}

async function authorize(accessToken: string, dependencies: ReadDigitalDiscipleshipPassportDependencies): Promise<void> {
  if (typeof accessToken !== "string" || !accessToken.trim() ||
      !dependencies?.authorization?.readStaffDirectory || !dependencies.authorization.resolveSigningKey ||
      !dependencies.authorization.readMinistryAreas) throw new DigitalDiscipleshipPassportError("ACCESS_DENIED");
  try {
    const actor = await resolveTrustedMinistryAuthorizationContext(accessToken, dependencies.verification, {
      readStaffDirectory: dependencies.authorization.readStaffDirectory,
      resolveSigningKey: dependencies.authorization.resolveSigningKey,
      readMinistryAreas: async () => { throw new DigitalDiscipleshipPassportError("ACCESS_DENIED"); }
    });
    if (actor.active === true && actor.role === "pastor" && validEnrollmentIdentifier(actor.verifiedStaffId)) return;
  } catch {
    throw new DigitalDiscipleshipPassportError("ACCESS_DENIED");
  }
  throw new DigitalDiscipleshipPassportError("ACCESS_DENIED");
}

export async function readDigitalDiscipleshipPassport(
  input: { accessToken: string; visitorId: string },
  dependencies: ReadDigitalDiscipleshipPassportDependencies
): Promise<DigitalDiscipleshipPassport> {
  await authorize(input?.accessToken, dependencies);
  const visitorId = input.visitorId;
  if (!validEnrollmentIdentifier(visitorId)) throw new DigitalDiscipleshipPassportError("INVALID_INPUT");
  let catalog: CurriculumCatalog;
  try {
    catalog = readCurriculumCatalog(dependencies.catalog);
  } catch {
    throw new DigitalDiscipleshipPassportError("INVALID_CURRICULUM");
  }

  let rawEnrollment: unknown;
  try {
    rawEnrollment = await dependencies.enrollments.get(visitorId, catalog.curriculumId);
  } catch {
    throw new DigitalDiscipleshipPassportError("UNAVAILABLE");
  }
  if (!isParticipantEnrollment(rawEnrollment) || rawEnrollment.visitorId !== visitorId ||
      rawEnrollment.curriculumId !== catalog.curriculumId) throw new DigitalDiscipleshipPassportError("ENROLLMENT_UNAVAILABLE");
  if (rawEnrollment.curriculumVersion !== catalog.version) throw new DigitalDiscipleshipPassportError("CURRICULUM_MISMATCH");
  try {
    if (catalog.stages[0].stageId !== rawEnrollment.initialStageId ||
        readCurriculumModule(catalog, rawEnrollment.week).stageId !== rawEnrollment.stageId) {
      throw new DigitalDiscipleshipPassportError("ENROLLMENT_UNAVAILABLE");
    }
  } catch {
    throw new DigitalDiscipleshipPassportError("ENROLLMENT_UNAVAILABLE");
  }
  const enrollment = Object.freeze({ ...rawEnrollment });

  let rawMembership: unknown;
  try {
    rawMembership = await dependencies.cohorts.getMembership(enrollment.visitorId, enrollment.curriculumId);
  } catch {
    throw new DigitalDiscipleshipPassportError("UNAVAILABLE");
  }
  if (rawMembership !== null && (!isCohortMembership(rawMembership) ||
      rawMembership.visitorId !== enrollment.visitorId || rawMembership.curriculumId !== enrollment.curriculumId ||
      rawMembership.curriculumVersion !== enrollment.curriculumVersion)) {
    throw new DigitalDiscipleshipPassportError("RELATIONSHIP_UNAVAILABLE");
  }
  const cohortId = rawMembership === null ? null : rawMembership.cohortId;

  let rawMentor: unknown;
  try {
    rawMentor = await dependencies.mentors.get(enrollment.visitorId, enrollment.curriculumId);
  } catch {
    throw new DigitalDiscipleshipPassportError("UNAVAILABLE");
  }
  if (rawMentor !== null && (!isMentorAssignment(rawMentor) ||
      rawMentor.visitorId !== enrollment.visitorId || rawMentor.curriculumId !== enrollment.curriculumId ||
      rawMentor.curriculumVersion !== enrollment.curriculumVersion)) {
    throw new DigitalDiscipleshipPassportError("RELATIONSHIP_UNAVAILABLE");
  }
  const mentorStaffId = rawMentor === null ? null : rawMentor.mentorStaffId;
  let evidence: { status: "available"; snapshot: unknown } | { status: "unavailable" };
  try {
    const snapshot = await dependencies.readCompletionEvidence(Object.freeze({
      visitorId: enrollment.visitorId,
      curriculumId: enrollment.curriculumId,
      curriculumVersion: enrollment.curriculumVersion
    }));
    evidence = { status: "available", snapshot };
  } catch {
    evidence = { status: "unavailable" };
  }
  return projectDigitalDiscipleshipPassport({ catalog, enrollment, cohortId, mentorStaffId, evidence });
}
