import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TableClient } from "@azure/data-tables";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { adaptCreationPathwayCatalog } from "../../src/domain/curriculum/creationPathwayCatalogAdapter";
import { createParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import type { CohortMembership } from "../../src/domain/discipleship/cohort";
import type { MentorAssignment } from "../../src/domain/discipleship/mentorAssignment";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { ParticipantEnrollmentStorageRepository } from "../../src/repositories/participantEnrollmentStorageRepository";
import { DiscipleshipCohortStorageRepository } from "../../src/repositories/discipleshipCohortStorageRepository";
import { DiscipleshipMentorAssignmentStorageRepository } from "../../src/repositories/discipleshipMentorAssignmentStorageRepository";
import type { DiscipleshipCreateReadTable } from "../../src/repositories/discipleshipCreateOnlyTable";
import { createCohort, assignParticipantToCohort, type CohortDependencies } from "../../src/services/discipleship/cohortManagement";
import { assignMentor, type AssignMentorDependencies } from "../../src/services/discipleship/assignMentor";
import { readDigitalDiscipleshipPassport, type ReadDigitalDiscipleshipPassportDependencies } from "../../src/services/discipleship/readDigitalDiscipleshipPassport";
import { fixture } from "../curriculum/syntheticCreationPathway";

// Published Azurite development account only. No environment connection strings.
if (process.env.HOPE_ASSIGNMENT_AZURITE_TABLE_PORT !== "11002") throw new Error("LOCAL_AZURITE_REQUIRED");
const connection = [
  "DefaultEndpointsProtocol=http", "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11002/devstoreaccount1"
].join(";");
const tableName = `Relationships${randomUUID().replace(/-/g, "")}`;
const makeClient = () => TableClient.fromConnectionString(connection, tableName, { allowInsecureConnection: true });
const client = makeClient();
const key = (kind: string, identity: string[]) => `${kind}-${createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex")}`;
const timestamp = "2026-01-02T03:04:05.000Z";
let phase = "START";
function step(name: string) { phase = name; console.log(`PHASE=${name}`); }

async function main() {
  let tableCreated = false;
  try {
    step("CREATE_TABLE");
    await client.createTable();
    tableCreated = true;
    const enrollmentRepo = new ParticipantEnrollmentStorageRepository(client);
    const cohorts = new DiscipleshipCohortStorageRepository(client);
    const mentors = new DiscipleshipMentorAssignmentStorageRepository(client);
    const independent = makeClient();
    const cohortReader = new DiscipleshipCohortStorageRepository(independent);
    const mentorReader = new DiscipleshipMentorAssignmentStorageRepository(independent);
    const enrollmentReader = new ParticipantEnrollmentStorageRepository(independent);

    step("SYNTHETIC_SERVICES");
    const bytes = Buffer.from(JSON.stringify(fixture()));
    const catalog = adaptCreationPathwayCatalog(bytes, createHash("sha256").update(bytes).digest("hex")).catalog;
    const enrollment = createParticipantEnrollment({ visitorId: "synthetic-person-1", requestId: "synthetic-enrollment-1",
      enrolledByStaffId: "synthetic-pastor", enrolledAt: timestamp, participationAgreed: true, catalog });
    const id = enrollment.visitorId, curriculum = enrollment.curriculumId;
    assert.equal(await enrollmentRepo.createIfAbsent(enrollment), "created");
    assert.equal(await cohorts.getCohort("synthetic-cohort-1"), null);
    assert.equal(await cohorts.getMembership(id, curriculum), null);
    assert.equal(await mentors.get(id, curriculum), null);
    const enrollmentHead = await client.getEntity(key("enrollment", [id, curriculum]), "enrollment");

    const tenant = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const object = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const app = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const audience = "api://synthetic-relationships";
    const keys = await generateKeyPair("RS256");
    const jwk = await exportJWK(keys.publicKey);
    jwk.kid = "fictional-key"; jwk.alg = "RS256";
    const resolveSigningKey = createLocalJWKSet({ keys: [jwk] });
    const now = Math.floor(Date.now() / 1000);
    const accessToken = await new SignJWT({ ver: "2.0", tid: tenant, oid: object, azp: app, scp: "staff.access" })
      .setProtectedHeader({ alg: "RS256", kid: "fictional-key" })
      .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`).setAudience(audience)
      .setIssuedAt(now).setExpirationTime(now + 3600).sign(keys.privateKey);
    const pastor: CanonicalStaffIdentity = { staffId: "synthetic-pastor", displayName: "Fictional", roleLabel: "Pastor", status: "active",
      createdAt: null, updatedAt: null, lastEventId: null, entraTenantId: tenant, entraObjectId: object,
      email: null, phone: null, ministryAreaId: null };
    const leader: CanonicalStaffIdentity = { ...pastor, staffId: "synthetic-leader", roleLabel: "Staff", entraTenantId: null, entraObjectId: null };
    const mentor: CanonicalStaffIdentity = { ...leader, staffId: "synthetic-mentor" };
    const staff = [pastor, leader, mentor];
    const common = {
      verification: { tenantId: tenant, audience, requiredPermissions: { scopes: ["staff.access"] }, allowedClientApplicationIds: [app] },
      authorization: { resolveSigningKey, readStaffDirectory: async () => staff, readMinistryAreas: async () => [] },
      enrollments: enrollmentReader, catalog, now: () => timestamp
    };
    const cohortDeps: CohortDependencies = { ...common, repository: cohorts };
    const mentorDeps: AssignMentorDependencies = { ...common, repository: mentors,
      readMentorSuitability: async mentorStaffId => [{ mentorStaffId, status: "approved", evidenceRef: "synthetic-approval" }] };
    const cohortInput = { accessToken, cohortId: "synthetic-cohort-1", requestId: "synthetic-cohort-request", name: "Fictional cohort",
      startDate: "2026-01-02", schedule: { dayOfWeek: 1, localTime: "10:00", timeZone: "America/New_York" }, status: "active" as const, leaderStaffId: leader.staffId };
    const cohortResult = await createCohort(cohortInput, cohortDeps);
    assert.equal(cohortResult.created, true);
    const cohort = cohortResult.cohort;
    const memberInput = { accessToken, visitorId: id, cohortId: cohort.cohortId, requestId: "synthetic-membership-request" };
    const memberResult = await assignParticipantToCohort(memberInput, cohortDeps);
    assert.equal(memberResult.created, true);
    const membership = memberResult.membership;
    const mentorInput = { accessToken, visitorId: id, mentorStaffId: mentor.staffId, requestId: "synthetic-mentor-request" };
    const mentorResult = await assignMentor(mentorInput, mentorDeps);
    assert.equal(mentorResult.created, true);
    const assignment = mentorResult.assignment;
    assert.deepEqual(await cohortReader.getCohort(cohort.cohortId), cohort);
    assert.deepEqual(await cohortReader.getMembership(id, curriculum), membership);
    assert.deepEqual(await mentorReader.get(id, curriculum), assignment);
    const retriedCohortDeps = { ...cohortDeps, repository: cohortReader, now: () => "2026-01-03T03:04:05.000Z" };
    const retriedMentorDeps = { ...mentorDeps, repository: mentorReader, now: () => "2026-01-03T03:04:05.000Z" };
    assert.deepEqual(await createCohort(cohortInput, retriedCohortDeps), { created: false, cohort });
    assert.deepEqual(await assignParticipantToCohort(memberInput, retriedCohortDeps), { created: false, membership });
    assert.deepEqual(await assignMentor(mentorInput, retriedMentorDeps), { created: false, assignment });
    await assert.rejects(createCohort({ ...cohortInput, requestId: "other" }, cohortDeps), /DUPLICATE_COHORT/);
    await assert.rejects(assignParticipantToCohort({ ...memberInput, requestId: "other" }, cohortDeps), /DUPLICATE_MEMBERSHIP/);
    await assert.rejects(assignMentor({ ...mentorInput, requestId: "other" }, mentorDeps), /DUPLICATE_ASSIGNMENT/);
    console.log("[PASS] Real services persist separate records, restart readback, matching retries and conflicting requests");

    step("PASSPORT_INTEGRATION");
    let evidenceReads = 0;
    const passportDeps: ReadDigitalDiscipleshipPassportDependencies = { ...common, cohorts: cohortReader, mentors: mentorReader,
      readCompletionEvidence: async identity => {
        evidenceReads++;
        assert.deepEqual(identity, { visitorId: id, curriculumId: curriculum, curriculumVersion: enrollment.curriculumVersion });
        return { complete: true, records: [] };
      } };
    const passport = await readDigitalDiscipleshipPassport({ accessToken, visitorId: id }, passportDeps);
    assert.equal(passport.cohortId, cohort.cohortId);
    assert.equal(passport.mentorStaffId, mentor.staffId);
    assert.equal(passport.recordedEnrollmentWeek, 1);
    assert.equal(passport.recordedEnrollmentStageId, enrollment.stageId);
    assert.deepEqual(passport.totals, { COMPLETED: 0, OUTSTANDING: 52, UNVERIFIED: 0, UNAVAILABLE: 0 });
    assert.equal(evidenceReads, 1);
    assert.doesNotMatch(JSON.stringify(passport), /synthetic-approval|synthetic-pastor/);
    assert.deepEqual(await enrollmentReader.get(id, curriculum), enrollment);
    assert.deepEqual(await client.getEntity(key("enrollment", [id, curriculum]), "enrollment"), enrollmentHead);
    assert.deepEqual(await cohortReader.getMembership(id, curriculum), membership);
    assert.deepEqual(await mentorReader.get(id, curriculum), assignment);
    let forbiddenReads = 0;
    const deniedDeps: ReadDigitalDiscipleshipPassportDependencies = { ...passportDeps,
      enrollments: { get: async () => { forbiddenReads++; throw new Error("UNEXPECTED_READ"); } },
      cohorts: { getMembership: async () => { forbiddenReads++; throw new Error("UNEXPECTED_READ"); } },
      mentors: { get: async () => { forbiddenReads++; throw new Error("UNEXPECTED_READ"); } } };
    await assert.rejects(readDigitalDiscipleshipPassport({ accessToken: "invalid", visitorId: id }, deniedDeps), /ACCESS_DENIED/);
    assert.equal(forbiddenReads, 0);
    console.log("[PASS] Actual Passport service uses all three durable repositories, preserves enrollment head and enforces existing access");

    step("ATOMIC_UNIQUENESS");
    const otherCohort = { ...cohort, cohortId: "synthetic-cohort-2" };
    const otherCohortVersion = { ...otherCohort, curriculumVersion: "2.0.0", requestId: "other" };
    assert.deepEqual((await Promise.all([cohorts.createCohortIfAbsent(otherCohort), cohortReader.createCohortIfAbsent(otherCohortVersion)])).sort(), ["created", "exists"]);
    const cohortWinner = await cohortReader.getCohort(otherCohort.cohortId);
    assert.ok(cohortWinner && [otherCohort, otherCohortVersion].some(r => isDeepStrictEqual(r, cohortWinner)));
    const raceMembership = { ...membership, visitorId: "synthetic-race" };
    const raceMentor = { ...assignment, visitorId: "synthetic-race" };
    const otherMembership = { ...raceMembership, cohortId: otherCohort.cohortId, curriculumVersion: "2.0.0", requestId: "other" };
    const otherMentor = { ...raceMentor, mentorStaffId: "synthetic-other-mentor", curriculumVersion: "2.0.0", requestId: "other" };
    assert.deepEqual((await Promise.all([cohorts.createMembershipIfAbsent(raceMembership), cohortReader.createMembershipIfAbsent(otherMembership)])).sort(), ["created", "exists"]);
    assert.deepEqual((await Promise.all([mentors.createIfAbsent(raceMentor), mentorReader.createIfAbsent(otherMentor)])).sort(), ["created", "exists"]);
    const membershipWinner = await cohortReader.getMembership(raceMembership.visitorId, curriculum);
    const mentorWinner = await mentorReader.get(raceMentor.visitorId, curriculum);
    assert.ok(membershipWinner && [raceMembership, otherMembership].some(r => isDeepStrictEqual(r, membershipWinner)));
    assert.ok(mentorWinner && [raceMentor, otherMentor].some(r => isDeepStrictEqual(r, mentorWinner)));
    assert.equal(await cohorts.createMembershipIfAbsent({ ...raceMembership, requestId: "another" }), "exists");
    assert.equal(await mentors.createIfAbsent({ ...raceMentor, requestId: "another" }), "exists");
    assert.deepEqual(await cohortReader.getMembership(raceMembership.visitorId, curriculum), membershipWinner);
    assert.deepEqual(await mentorReader.get(raceMentor.visitorId, curriculum), mentorWinner);
    // Global cohort identity, independent relationship types, distinct curriculum and person identities.
    assert.equal(await cohorts.createCohortIfAbsent({ ...cohort, curriculumId: "different-curriculum" }), "exists");
    const otherCurriculum = "synthetic/path#1?unicode-\u00e9";
    assert.equal(await cohorts.createMembershipIfAbsent({ ...membership, curriculumId: otherCurriculum }), "created");
    assert.equal(await mentors.createIfAbsent({ ...assignment, curriculumId: otherCurriculum }), "created");
    assert.equal(await mentors.createIfAbsent({ ...assignment, visitorId: "synthetic-mentor-only" }), "created");
    assert.equal(await cohorts.getMembership("synthetic-mentor-only", curriculum), null);
    assert.equal(await cohorts.createMembershipIfAbsent({ ...membership, visitorId: "synthetic-cohort-only" }), "created");
    assert.equal(await mentors.get("synthetic-cohort-only", curriculum), null);
    console.log("[PASS] Concurrent competing writes, version-independent uniqueness and independent relationship namespaces");

    step("AMBIGUOUS_WRITES");
    const lostAck: DiscipleshipCreateReadTable = {
      createEntity: async entity => { await client.createEntity(entity); throw new Error("synthetic acknowledgement loss"); },
      getEntity: client.getEntity.bind(client)
    };
    const ackCohorts = new DiscipleshipCohortStorageRepository(lostAck);
    const ackMentors = new DiscipleshipMentorAssignmentStorageRepository(lostAck);
    const ambiguousCohortInput = { ...cohortInput, cohortId: "synthetic-ack-cohort", requestId: "synthetic-ack-cohort-request" };
    const recovered = await createCohort(ambiguousCohortInput, { ...cohortDeps, repository: ackCohorts });
    assert.equal(recovered.created, false);
    assert.deepEqual(await cohortReader.getCohort(ambiguousCohortInput.cohortId), recovered.cohort);
    const ackPerson = "synthetic-ack-person";
    assert.equal(await enrollmentRepo.createIfAbsent({ ...enrollment, visitorId: ackPerson, requestId: "synthetic-ack-enrollment" }), "created");
    const recoveredMembership = await assignParticipantToCohort({ ...memberInput, visitorId: ackPerson, requestId: "synthetic-ack-membership" }, { ...cohortDeps, repository: ackCohorts });
    const recoveredMentor = await assignMentor({ ...mentorInput, visitorId: ackPerson, requestId: "synthetic-ack-mentor" }, { ...mentorDeps, repository: ackMentors });
    assert.equal(recoveredMembership.created, false);
    assert.equal(recoveredMentor.created, false);
    assert.deepEqual(await cohortReader.getMembership(ackPerson, curriculum), recoveredMembership.membership);
    assert.deepEqual(await mentorReader.get(ackPerson, curriculum), recoveredMentor.assignment);
    console.log("[PASS] Lost acknowledgements recovered by existing service readback, without a second write");

    step("SDK_ERRORS");
    function operations(error: unknown) {
      const failing: DiscipleshipCreateReadTable = { createEntity: async () => { throw error; }, getEntity: async () => { throw error; } };
      const c = new DiscipleshipCohortStorageRepository(failing), m = new DiscipleshipMentorAssignmentStorageRepository(failing);
      return [
        { create: () => c.createCohortIfAbsent(cohort), read: () => c.getCohort(cohort.cohortId) },
        { create: () => c.createMembershipIfAbsent(membership), read: () => c.getMembership(id, curriculum) },
        { create: () => m.createIfAbsent(assignment), read: () => m.get(id, curriculum) }
      ];
    }
    for (const error of [{ statusCode: 404, details: { errorCode: "ResourceNotFound" } }, { statusCode: 404, code: "EntityNotFound" }]) {
      for (const op of operations(error)) assert.equal(await op.read(), null);
    }
    for (const error of [{ statusCode: 409, details: { errorCode: "EntityAlreadyExists" } }, { statusCode: 409, code: "EntityAlreadyExists" }]) {
      for (const op of operations(error)) assert.equal(await op.create(), "exists");
    }
    for (const error of [{ statusCode: 404 }, { statusCode: 404, code: "ResourceNotFound", details: { errorCode: "TableNotFound" } },
      { statusCode: 409 }, { statusCode: 409, code: "EntityAlreadyExists", details: { errorCode: "TableAlreadyExists" } }, { statusCode: 503, code: "ServerBusy" }]) {
      for (const op of operations(error)) {
        await assert.rejects(op.read(), /DISCIPLESHIP_READ_UNAVAILABLE/);
        await assert.rejects(op.create(), /DISCIPLESHIP_CREATE_UNCERTAIN/);
      }
    }
    console.log("[PASS] Correct SDK nested/top-level error classification for every record type");

    step("INVALID_AND_CORRUPT_RECORDS");
    let writes = 0;
    const noWrite: DiscipleshipCreateReadTable = { createEntity: async () => { writes++; throw new Error("UNEXPECTED_WRITE"); }, getEntity: client.getEntity.bind(client) };
    const invalidCohorts = new DiscipleshipCohortStorageRepository(noWrite), invalidMentors = new DiscipleshipMentorAssignmentStorageRepository(noWrite);
    await assert.rejects(invalidCohorts.createCohortIfAbsent({ ...cohort, schedule: { ...cohort.schedule, dayOfWeek: 7 } }), /INVALID_COHORT_RECORD/);
    await assert.rejects(invalidCohorts.createMembershipIfAbsent({ ...membership, status: "inactive" } as unknown as CohortMembership), /INVALID_MEMBERSHIP_RECORD/);
    await assert.rejects(invalidMentors.createIfAbsent({ ...assignment, suitabilityEvidenceRef: "" }), /INVALID_MENTOR_RECORD/);
    await assert.rejects(invalidMentors.createIfAbsent({ ...assignment, extra: true } as unknown as MentorAssignment), /INVALID_MENTOR_RECORD/);
    assert.equal(writes, 0);
    const corruptCohort = { ...cohort, cohortId: "synthetic-corrupt-cohort" };
    assert.equal(await cohorts.createCohortIfAbsent(corruptCohort), "created");
    const corruptIdentity = "synthetic-corrupt-person";
    assert.equal(await cohorts.createMembershipIfAbsent({ ...membership, visitorId: corruptIdentity }), "created");
    assert.equal(await mentors.createIfAbsent({ ...assignment, visitorId: corruptIdentity }), "created");
    await client.updateEntity({ partitionKey: key("cohort", [corruptCohort.cohortId]), rowKey: "record", schemaVersion: 2 }, "Merge");
    await assert.rejects(cohortReader.getCohort(corruptCohort.cohortId), /INVALID_STORED_DISCIPLESHIP_RECORD/);
    await client.updateEntity({ partitionKey: key("cohort-membership", [corruptIdentity, curriculum]), rowKey: "record", identityJson: JSON.stringify(["other", curriculum]) }, "Merge");
    await assert.rejects(cohortReader.getMembership(corruptIdentity, curriculum), /INVALID_STORED_DISCIPLESHIP_RECORD/);
    await client.updateEntity({ partitionKey: key("mentor-assignment", [corruptIdentity, curriculum]), rowKey: "record", recordJson: JSON.stringify({ ...assignment, visitorId: corruptIdentity, extra: true }) }, "Merge");
    await assert.rejects(mentorReader.get(corruptIdentity, curriculum), /INVALID_STORED_DISCIPLESHIP_RECORD/);
    assert.deepEqual(await enrollmentReader.get(id, curriculum), enrollment);
    assert.deepEqual(await client.getEntity(key("enrollment", [id, curriculum]), "enrollment"), enrollmentHead);
    assert.deepEqual(await cohortReader.getMembership(id, curriculum), membership);
    assert.deepEqual(await mentorReader.get(id, curriculum), assignment);
    console.log("[PASS] Invalid inputs never reach storage, corrupt records fail closed, original enrollment and relationships unchanged");
    console.log("DURABLE_COHORT_MENTOR_AZURITE=PASS");
  } finally {
    if (tableCreated) await client.deleteTable();
  }
}
main().catch(error => {
  const e = error && typeof error === "object" ? error as { name?: unknown; message?: unknown; statusCode?: unknown; details?: { errorCode?: unknown }; stack?: unknown } : {};
  const safe = (v: unknown) => typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(v) ? v : undefined;
  console.error("RELATIONSHIP_DIAGNOSTIC=" + JSON.stringify({ phase, name: safe(e.name), message: safe(e.message), status: typeof e.statusCode === "number" ? e.statusCode : undefined,
    serviceCode: safe(e.details?.errorCode), location: typeof e.stack === "string" ? e.stack.match(/(?:discipleshipRelationshipStorageRepository\.test|discipleshipCreateOnlyTable|discipleshipCohortStorageRepository|discipleshipMentorAssignmentStorageRepository)\.ts:\d+:\d+/)?.[0] : undefined }));
  console.error("DURABLE_COHORT_MENTOR_AZURITE=FAIL");
  process.exitCode = 1;
});
