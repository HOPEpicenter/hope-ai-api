import { readCurriculumCatalog, readCurriculumModule, type CurriculumCatalog } from "../../domain/curriculum/curriculumCatalog";
import {
  createDiscipleshipCohort, isCohortMembership, isDiscipleshipCohort,
  type CohortMembership, type CohortSchedule, type DiscipleshipCohort
} from "../../domain/discipleship/cohort";
import { isParticipantEnrollment, validEnrollmentIdentifier, validUtcTimestamp } from "../../domain/discipleship/participantEnrollment";
import type { DiscipleshipCohortRepository } from "../../repositories/discipleshipCohortRepository";
import type { ParticipantEnrollmentRepository } from "../../repositories/participantEnrollmentRepository";
import {
  resolveTrustedMinistryAuthorizationContext,
  type ResolveTrustedMinistryAuthorizationContextDependencies
} from "../authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

export type CohortDependencies = {
  verification: EntraStaffTokenVerificationConfiguration;
  authorization: Required<ResolveTrustedMinistryAuthorizationContextDependencies>;
  enrollments: Pick<ParticipantEnrollmentRepository, "get">;
  repository: DiscipleshipCohortRepository;
  catalog: CurriculumCatalog;
  now: () => string;
};

type CohortErrorCode = "ACCESS_DENIED" | "INVALID_INPUT" | "INVALID_CURRICULUM" |
  "LEADER_UNAVAILABLE" | "COHORT_NOT_FOUND" | "ENROLLMENT_UNAVAILABLE" |
  "CURRICULUM_MISMATCH" | "DUPLICATE_COHORT" | "DUPLICATE_MEMBERSHIP" |
  "RETRY_CONFLICT" | "UNAVAILABLE";

export class CohortError extends Error {
  constructor(readonly code: CohortErrorCode) {
    super(code);
    this.name = "CohortError";
  }
}

async function authorize(accessToken: string, dependencies: CohortDependencies): Promise<string> {
  if (typeof accessToken !== "string" || !accessToken.trim() ||
      !dependencies?.authorization?.readStaffDirectory ||
      !dependencies.authorization.resolveSigningKey || !dependencies.authorization.readMinistryAreas) {
    throw new CohortError("ACCESS_DENIED");
  }
  try {
    const actor = await resolveTrustedMinistryAuthorizationContext(
      accessToken, dependencies.verification, {
        readStaffDirectory: dependencies.authorization.readStaffDirectory,
        resolveSigningKey: dependencies.authorization.resolveSigningKey,
        // Ministry Leaders are denied without resolving their ministry-area scope.
        readMinistryAreas: async () => { throw new CohortError("ACCESS_DENIED"); }
      }
    );
    if (actor.active === true && actor.role === "pastor" && validEnrollmentIdentifier(actor.verifiedStaffId)) {
      return actor.verifiedStaffId;
    }
  } catch {
    throw new CohortError("ACCESS_DENIED");
  }
  throw new CohortError("ACCESS_DENIED");
}

function timestamp(dependencies: CohortDependencies): string {
  let value: string;
  try {
    value = dependencies.now();
  } catch {
    throw new CohortError("UNAVAILABLE");
  }
  if (!validUtcTimestamp(value)) throw new CohortError("UNAVAILABLE");
  return value;
}

function catalogFor(dependencies: CohortDependencies): CurriculumCatalog {
  try {
    return readCurriculumCatalog(dependencies.catalog);
  } catch {
    throw new CohortError("INVALID_CURRICULUM");
  }
}

async function requireActiveLeader(leaderStaffId: string, dependencies: CohortDependencies): Promise<void> {
  let directory;
  try {
    directory = await dependencies.authorization.readStaffDirectory();
  } catch {
    throw new CohortError("UNAVAILABLE");
  }
  if (!Array.isArray(directory)) throw new CohortError("UNAVAILABLE");
  const matches = directory.filter(staff => staff?.staffId === leaderStaffId);
  if (matches.length !== 1 || matches[0].status !== "active") throw new CohortError("LEADER_UNAVAILABLE");
}

export async function createCohort(
  input: {
    accessToken: string; cohortId: string; requestId: string; name: string; startDate: string;
    schedule: CohortSchedule; status: "planned" | "active"; leaderStaffId: string;
  },
  dependencies: CohortDependencies
): Promise<{ created: boolean; cohort: DiscipleshipCohort }> {
  const actor = await authorize(input?.accessToken, dependencies);
  const catalog = catalogFor(dependencies);
  let candidate: DiscipleshipCohort;
  try {
    candidate = createDiscipleshipCohort({ ...input, catalog, createdByStaffId: actor, createdAt: timestamp(dependencies) });
  } catch (error) {
    if (error instanceof CohortError) throw error;
    throw new CohortError("INVALID_INPUT");
  }
  await requireActiveLeader(candidate.leaderStaffId, dependencies);
  let outcome: "created" | "exists" | "uncertain";
  try {
    outcome = await dependencies.repository.createCohortIfAbsent(candidate);
  } catch {
    outcome = "uncertain";
  }
  if (outcome === "created") return { created: true, cohort: candidate };
  if (outcome !== "exists" && outcome !== "uncertain") throw new CohortError("UNAVAILABLE");
  let existing: unknown;
  try {
    existing = await dependencies.repository.getCohort(candidate.cohortId);
  } catch {
    throw new CohortError("UNAVAILABLE");
  }
  if (!isDiscipleshipCohort(existing) || existing.cohortId !== candidate.cohortId) {
    throw new CohortError("UNAVAILABLE");
  }
  if (existing.requestId !== candidate.requestId) throw new CohortError("DUPLICATE_COHORT");
  if (existing.curriculumId !== candidate.curriculumId || existing.curriculumVersion !== candidate.curriculumVersion ||
      existing.name !== candidate.name || existing.startDate !== candidate.startDate ||
      existing.schedule.dayOfWeek !== candidate.schedule.dayOfWeek ||
      existing.schedule.localTime !== candidate.schedule.localTime ||
      existing.schedule.timeZone !== candidate.schedule.timeZone || existing.status !== candidate.status ||
      existing.leaderStaffId !== candidate.leaderStaffId || existing.createdByStaffId !== actor) {
    throw new CohortError("RETRY_CONFLICT");
  }
  return { created: false, cohort: Object.freeze({ ...existing, schedule: Object.freeze({ ...existing.schedule }) }) };
}

export async function assignParticipantToCohort(
  input: { accessToken: string; visitorId: string; cohortId: string; requestId: string },
  dependencies: CohortDependencies
): Promise<{ created: boolean; membership: CohortMembership }> {
  const actor = await authorize(input?.accessToken, dependencies);
  const { visitorId, cohortId, requestId } = input;
  if (!validEnrollmentIdentifier(visitorId) || !validEnrollmentIdentifier(cohortId) ||
      !validEnrollmentIdentifier(requestId)) throw new CohortError("INVALID_INPUT");
  const catalog = catalogFor(dependencies);
  let cohort: unknown;
  try {
    cohort = await dependencies.repository.getCohort(cohortId);
  } catch {
    throw new CohortError("UNAVAILABLE");
  }
  if (cohort === null) throw new CohortError("COHORT_NOT_FOUND");
  if (!isDiscipleshipCohort(cohort) || cohort.cohortId !== cohortId) throw new CohortError("UNAVAILABLE");
  if (cohort.curriculumId !== catalog.curriculumId || cohort.curriculumVersion !== catalog.version) {
    throw new CohortError("CURRICULUM_MISMATCH");
  }
  await requireActiveLeader(cohort.leaderStaffId, dependencies);
  let enrollment: unknown;
  try {
    enrollment = await dependencies.enrollments.get(visitorId, catalog.curriculumId);
  } catch {
    throw new CohortError("UNAVAILABLE");
  }
  if (!isParticipantEnrollment(enrollment) || enrollment.visitorId !== visitorId ||
      enrollment.curriculumId !== catalog.curriculumId) throw new CohortError("ENROLLMENT_UNAVAILABLE");
  if (enrollment.curriculumVersion !== cohort.curriculumVersion) throw new CohortError("CURRICULUM_MISMATCH");
  try {
    if (catalog.stages[0].stageId !== enrollment.initialStageId ||
        readCurriculumModule(catalog, enrollment.week).stageId !== enrollment.stageId) {
      throw new CohortError("ENROLLMENT_UNAVAILABLE");
    }
  } catch {
    throw new CohortError("ENROLLMENT_UNAVAILABLE");
  }
  const candidate: CohortMembership = Object.freeze({
    visitorId, curriculumId: catalog.curriculumId, curriculumVersion: catalog.version,
    cohortId, requestId, assignedByStaffId: actor, assignedAt: timestamp(dependencies), status: "active"
  });
  let outcome: "created" | "exists" | "uncertain";
  try {
    outcome = await dependencies.repository.createMembershipIfAbsent(candidate);
  } catch {
    outcome = "uncertain";
  }
  if (outcome === "created") return { created: true, membership: candidate };
  if (outcome !== "exists" && outcome !== "uncertain") throw new CohortError("UNAVAILABLE");
  let existing: unknown;
  try {
    existing = await dependencies.repository.getMembership(visitorId, catalog.curriculumId);
  } catch {
    throw new CohortError("UNAVAILABLE");
  }
  if (!isCohortMembership(existing) || existing.visitorId !== visitorId ||
      existing.curriculumId !== catalog.curriculumId) throw new CohortError("UNAVAILABLE");
  if (existing.requestId !== requestId) throw new CohortError("DUPLICATE_MEMBERSHIP");
  if (existing.cohortId !== cohortId || existing.curriculumVersion !== catalog.version ||
      existing.assignedByStaffId !== actor) throw new CohortError("RETRY_CONFLICT");
  return { created: false, membership: Object.freeze({ ...existing }) };
}
