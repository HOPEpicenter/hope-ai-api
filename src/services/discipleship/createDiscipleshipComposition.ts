import type { MentorAssignment } from "../../domain/discipleship/mentorAssignment";
import { isDeepStrictEqual } from "node:util";
import { readCurriculumCatalog } from "../../domain/curriculum/curriculumCatalog";
import { StageAdvancementStorageRepository } from "../../repositories/participantEnrollmentStorageRepository";
import { DiscipleshipCohortStorageRepository } from "../../repositories/discipleshipCohortStorageRepository";
import { DiscipleshipMentorAssignmentStorageRepository } from "../../repositories/discipleshipMentorAssignmentStorageRepository";
import { DiscipleshipCompletionEvidenceStorageRepository, type CompletionEvidenceTable } from "../../repositories/discipleshipCompletionEvidenceRepository";
import { enrollParticipant, type EnrollParticipantDependencies } from "./enrollParticipant";
import { createCohort, assignParticipantToCohort } from "./cohortManagement";
import { assignMentor, type AssignMentorDependencies } from "./assignMentor";
import { verifyModuleCompletion, correctModuleCompletion, type VerifyModuleCompletionDependencies } from "./verifyModuleCompletion";
import { readDigitalDiscipleshipPassport } from "./readDigitalDiscipleshipPassport";
import { decideStageAdvancement } from "./decideStageAdvancement";

export type DiscipleshipCompositionDependencies = Readonly<
  Pick<EnrollParticipantDependencies, "verification" | "authorization" | "visitors" | "catalog" | "now"> &
  Pick<AssignMentorDependencies, "readMentorSuitability"> &
  Pick<VerifyModuleCompletionDependencies, "readSupportingEvidence"> & { table: CompletionEvidenceTable; mentorWriteGuard?: (candidate: MentorAssignment, persist: () => Promise<"created" | "exists">) => Promise<"created" | "exists"> }
>;

/** Disconnected composition only. The trusted server supplies every dependency.
 * No environment lookup, client construction, route, publication, table lifecycle,
 * authorization change or live provider. One table enforces the existing shared
 * enrollment/evidence/advancement partition; relationship repositories retain
 * their separate canonical identities. No raw repository is returned. */
export function createDiscipleshipComposition(input: DiscipleshipCompositionDependencies) {
  const catalog = readCurriculumCatalog(input.catalog);
  const { table, now, readMentorSuitability, readSupportingEvidence } = input;
  const { getById } = input.visitors;
  const { readStaffDirectory, resolveSigningKey, readMinistryAreas } = input.authorization;
  if (!table || [table.createEntity, table.getEntity, table.listEntities, table.submitTransaction,
    now, readMentorSuitability, readSupportingEvidence, getById, readStaffDirectory,
    resolveSigningKey, readMinistryAreas].some(fn => typeof fn !== "function")) {
    throw new Error("DISCIPLESHIP_COMPOSITION_INVALID");
  }
  // The visitor method may depend on its original repository receiver.
  const visitors = { getById: getById.bind(input.visitors) };
  const verification = structuredClone(input.verification);
  const authorization = { readStaffDirectory: readStaffDirectory.bind(input.authorization),
    resolveSigningKey, readMinistryAreas: readMinistryAreas.bind(input.authorization) };
  const common = { verification, authorization, catalog, now };
  const enrollments = new StageAdvancementStorageRepository(table, catalog);
  const cohorts = new DiscipleshipCohortStorageRepository(table);
  const mentors = new DiscipleshipMentorAssignmentStorageRepository(table);
  const completion = new DiscipleshipCompletionEvidenceStorageRepository(table, catalog, readSupportingEvidence);
  const mentorWriteGuard = input.mentorWriteGuard;
  const mentorWriter = { get: mentors.get.bind(mentors), createIfAbsent: (candidate: MentorAssignment) =>
    mentorWriteGuard ? mentorWriteGuard(candidate, () => mentors.createIfAbsent(candidate)) : mentors.createIfAbsent(candidate) };
  const readCompletionEvidence = completion.readCompletionEvidence.bind(completion);
  const passportDeps = { ...common, enrollments, cohorts, mentors, readCompletionEvidence };
  const cohortDeps = { ...common, enrollments, repository: cohorts };
  return Object.freeze({
    enroll: (request: Parameters<typeof enrollParticipant>[0]) => enrollParticipant(structuredClone(request), { ...common, visitors, repository: enrollments }),
    createCohort: (request: Parameters<typeof createCohort>[0]) => createCohort(structuredClone(request), cohortDeps),
    assignCohort: (request: Parameters<typeof assignParticipantToCohort>[0]) => assignParticipantToCohort(structuredClone(request), cohortDeps),
    assignMentor: (request: Parameters<typeof assignMentor>[0]) => assignMentor(structuredClone(request), { ...common, enrollments, repository: mentorWriter, readMentorSuitability }),
    verifyCompletion: (request: Parameters<typeof verifyModuleCompletion>[0]) => verifyModuleCompletion(structuredClone(request), { ...common, enrollments, repository: completion, readSupportingEvidence }),
    correctCompletion: (request: Parameters<typeof correctModuleCompletion>[0]) => correctModuleCompletion(structuredClone(request), { ...common, repository: completion }),
    readPassport: (request: Parameters<typeof readDigitalDiscipleshipPassport>[0]) => readDigitalDiscipleshipPassport(structuredClone(request), passportDeps),
    decideAdvancement: (request: Parameters<typeof decideStageAdvancement>[0]) => decideStageAdvancement(structuredClone(request), { ...common, enrollments, readCompletionEvidence }),
    async readPastoralState(request: Parameters<typeof readDigitalDiscipleshipPassport>[0]) {
      // Capture the head only inside the existing authorized Passport read.
      // A failed or changed evidence snapshot must not become a false review clearance.
      const captured: { head?: Awaited<ReturnType<typeof enrollments.readHead>>; evidenceRead?: boolean } = {};
      const passport = await readDigitalDiscipleshipPassport(structuredClone(request), {
        ...passportDeps,
        enrollments: { async get(visitorId, curriculumId) {
          captured.head = await enrollments.readHead(visitorId, curriculumId);
          return captured.head?.enrollment ?? null;
        } },
        async readCompletionEvidence(identity) {
          const result = await readCompletionEvidence(identity);
          captured.evidenceRead = true;
          return result;
        }
      });
      const before = captured.head;
      if (!before || !captured.evidenceRead || typeof before.etag !== "string" || !before.etag || before.etag === "*" ||
          passport.totals.UNAVAILABLE || passport.totals.UNVERIFIED) throw new Error("PASTORAL_STATE_UNAVAILABLE");
      const after = await enrollments.readHead(passport.visitorId, passport.curriculumId);
      if (!after || !isDeepStrictEqual(before, after)) throw new Error("PASTORAL_STATE_UNAVAILABLE");
      // Revision is a command precondition, not a grant of authority. Relationship
      // reads remain independent; this is not a multi-partition database snapshot.
      return { passport, enrollmentRevision: before.revision, pastoralReviewRequired: before.pendingReviewRefs.length > 0 };
    }
  });
}
