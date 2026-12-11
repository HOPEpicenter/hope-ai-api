import { readCurriculumModule, type CurriculumCatalog } from "../../domain/curriculum/curriculumCatalog";
import {
  createParticipantEnrollment, isParticipantEnrollment, validEnrollmentIdentifier, validUtcTimestamp,
  type ParticipantEnrollment
} from "../../domain/discipleship/participantEnrollment";
import type { ParticipantEnrollmentRepository } from "../../repositories/participantEnrollmentRepository";
import type { VisitorsRepository } from "../../repositories/visitorsRepository";
import {
  resolveTrustedMinistryAuthorizationContext,
  type ResolveTrustedMinistryAuthorizationContextDependencies
} from "../authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

type AuthorizationDependencies = Required<ResolveTrustedMinistryAuthorizationContextDependencies>;

export type EnrollParticipantDependencies = {
  verification: EntraStaffTokenVerificationConfiguration;
  authorization: AuthorizationDependencies;
  visitors: Pick<VisitorsRepository, "getById">;
  repository: ParticipantEnrollmentRepository;
  catalog: CurriculumCatalog;
  now: () => string;
};

export type EnrollmentErrorCode =
  | "ACCESS_DENIED" | "INVALID_INPUT" | "PERSON_NOT_FOUND"
  | "INVALID_CURRICULUM" | "DUPLICATE_ENROLLMENT" | "RETRY_CONFLICT" | "UNAVAILABLE";

export class EnrollmentError extends Error {
  constructor(readonly code: EnrollmentErrorCode) {
    super(code);
    this.name = "EnrollmentError";
  }
}

export async function enrollParticipant(
  input: { accessToken: string; visitorId: string; requestId: string; participationAgreed: boolean },
  dependencies: EnrollParticipantDependencies
): Promise<{ created: boolean; enrollment: ParticipantEnrollment }> {
  if (typeof input?.accessToken !== "string" || !input.accessToken.trim() ||
      !dependencies?.authorization?.readStaffDirectory ||
      !dependencies.authorization.resolveSigningKey ||
      !dependencies.authorization.readMinistryAreas) {
    throw new EnrollmentError("ACCESS_DENIED");
  }
  let actor;
  try {
    actor = await resolveTrustedMinistryAuthorizationContext(
      input.accessToken, dependencies.verification, dependencies.authorization
    );
  } catch {
    throw new EnrollmentError("ACCESS_DENIED");
  }
  if (actor.active !== true || actor.role !== "pastor" ||
      !validEnrollmentIdentifier(actor.verifiedStaffId)) {
    throw new EnrollmentError("ACCESS_DENIED");
  }
  if (!validEnrollmentIdentifier(input.visitorId) ||
      !validEnrollmentIdentifier(input.requestId) || input.participationAgreed !== true) {
    throw new EnrollmentError("INVALID_INPUT");
  }

  let person;
  try {
    person = await dependencies.visitors.getById(input.visitorId);
  } catch {
    throw new EnrollmentError("UNAVAILABLE");
  }
  if (!person) throw new EnrollmentError("PERSON_NOT_FOUND");
  if (person.visitorId !== input.visitorId) throw new EnrollmentError("UNAVAILABLE");

  let timestamp: string;
  try {
    timestamp = dependencies.now();
  } catch {
    throw new EnrollmentError("UNAVAILABLE");
  }
  if (!validUtcTimestamp(timestamp)) throw new EnrollmentError("UNAVAILABLE");

  let candidate: ParticipantEnrollment;
  try {
    candidate = createParticipantEnrollment({
      visitorId: input.visitorId, requestId: input.requestId,
      enrolledByStaffId: actor.verifiedStaffId, enrolledAt: timestamp,
      participationAgreed: input.participationAgreed, catalog: dependencies.catalog
    });
  } catch {
    throw new EnrollmentError("INVALID_CURRICULUM");
  }

  let outcome: "created" | "exists" | "uncertain";
  try {
    outcome = await dependencies.repository.createIfAbsent(candidate);
  } catch {
    outcome = "uncertain";
  }
  if (outcome === "created") return { created: true, enrollment: candidate };
  if (outcome !== "exists" && outcome !== "uncertain") throw new EnrollmentError("UNAVAILABLE");

  let existing: unknown;
  try {
    existing = await dependencies.repository.get(candidate.visitorId, candidate.curriculumId);
  } catch {
    throw new EnrollmentError("UNAVAILABLE");
  }
  if (!isParticipantEnrollment(existing) ||
      existing.visitorId !== candidate.visitorId ||
      existing.curriculumId !== candidate.curriculumId) {
    throw new EnrollmentError("UNAVAILABLE");
  }
  if (existing.requestId !== candidate.requestId) throw new EnrollmentError("DUPLICATE_ENROLLMENT");
  if (existing.curriculumVersion !== candidate.curriculumVersion ||
      existing.initialStageId !== candidate.initialStageId ||
      existing.enrolledByStaffId !== candidate.enrolledByStaffId ||
      existing.participationAgreed !== candidate.participationAgreed) {
    throw new EnrollmentError("RETRY_CONFLICT");
  }
  try {
    if (readCurriculumModule(dependencies.catalog, existing.week).stageId !== existing.stageId) {
      throw new EnrollmentError("UNAVAILABLE");
    }
  } catch {
    throw new EnrollmentError("UNAVAILABLE");
  }
  return { created: false, enrollment: existing };
}
