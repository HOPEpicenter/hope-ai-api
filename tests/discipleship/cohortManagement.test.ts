import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { parseCurriculumCatalog } from "../../src/domain/curriculum/curriculumCatalog";
import { createParticipantEnrollment, type ParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { InMemoryDiscipleshipCohortRepository, type DiscipleshipCohortRepository } from "../../src/repositories/discipleshipCohortRepository";
import { assignParticipantToCohort, CohortError, createCohort, type CohortDependencies } from "../../src/services/discipleship/cohortManagement";
import { cohortFixture } from "./cohort.test";
import { syntheticCatalog } from "./participantEnrollment.test";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLIENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUDIENCE = "api://synthetic-cohort";
let accessToken: string;
let signingKeyResolver: JWTVerifyGetKey;

before(async () => {
  const keys = await generateKeyPair("RS256");
  const jwk = await exportJWK(keys.publicKey);
  jwk.kid = "fictional-key";
  jwk.alg = "RS256";
  const keySet = createLocalJWKSet({ keys: [jwk] });
  signingKeyResolver = (header, token) => keySet(header, token);
  const now = Math.floor(Date.now() / 1000);
  accessToken = await new SignJWT({
    ver: "2.0", tid: TENANT, oid: OBJECT, azp: CLIENT, scp: "staff.access"
  }).setProtectedHeader({ alg: "RS256", kid: "fictional-key" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(AUDIENCE).setIssuedAt(now).setExpirationTime(now + 3600).sign(keys.privateKey);
});

function setup() {
  const pastor: CanonicalStaffIdentity = {
    staffId: "pastor-1", displayName: "Fictional", roleLabel: "Pastor", status: "active",
    createdAt: null, updatedAt: null, lastEventId: null, entraTenantId: TENANT,
    entraObjectId: OBJECT, email: null, phone: null, ministryAreaId: null
  };
  const leader: CanonicalStaffIdentity = {
    ...pastor, staffId: "leader-1", roleLabel: "Staff", entraTenantId: null, entraObjectId: null
  };
  const catalog = syntheticCatalog();
  const enrollment = createParticipantEnrollment({
    visitorId: "person-1", requestId: "enrollment-1", enrolledByStaffId: "pastor-1",
    enrolledAt: "2026-01-02T03:04:05.000Z", participationAgreed: true, catalog
  });
  const state = {
    staff: [pastor, leader], directoryReads: 0, areaReads: 0, cohortReads: 0, cohortWrites: 0,
    enrollmentReads: 0, membershipReads: 0, membershipWrites: 0,
    enrollment: enrollment as ParticipantEnrollment | null
  };
  const memory = new InMemoryDiscipleshipCohortRepository();
  const repository: DiscipleshipCohortRepository = {
    async createCohortIfAbsent(value) { state.cohortWrites++; return memory.createCohortIfAbsent(value); },
    async getCohort(id) { state.cohortReads++; return memory.getCohort(id); },
    async createMembershipIfAbsent(value) { state.membershipWrites++; return memory.createMembershipIfAbsent(value); },
    async getMembership(visitorId, curriculumId) {
      state.membershipReads++;
      return memory.getMembership(visitorId, curriculumId);
    }
  };
  const dependencies: CohortDependencies = {
    verification: { tenantId: TENANT, audience: AUDIENCE, requiredPermissions: { scopes: ["staff.access"] }, allowedClientApplicationIds: [CLIENT] },
    authorization: {
      resolveSigningKey: signingKeyResolver,
      readStaffDirectory: async () => { state.directoryReads++; return state.staff; },
      readMinistryAreas: async () => { state.areaReads++; return []; }
    },
    enrollments: {
      async get(visitorId, curriculumId) {
        state.enrollmentReads++;
        return state.enrollment?.visitorId === visitorId && state.enrollment.curriculumId === curriculumId
          ? state.enrollment : null;
      }
    },
    repository, catalog, now: () => "2026-01-02T03:04:05.000Z"
  };
  const fixture = cohortFixture();
  const cohortInput = {
    accessToken, cohortId: fixture.cohortId, requestId: fixture.requestId, name: fixture.name,
    startDate: fixture.startDate, schedule: fixture.schedule, status: fixture.status, leaderStaffId: fixture.leaderStaffId
  };
  const assignment = { accessToken, visitorId: "person-1", cohortId: "cohort-1", requestId: "assignment-1" };
  return { state, memory, dependencies, cohortInput, assignment };
}

function errorCode(code: string) {
  return (error: unknown) => error instanceof CohortError && error.code === code;
}

test("Pastor creates a cohort and assigns an existing enrollment without changing its progress", async () => {
  const value = setup();
  const progressed = { ...value.state.enrollment!, week: 2, stageId: value.dependencies.catalog.modules[1].stageId };
  value.state.enrollment = progressed;
  const before = structuredClone(progressed);
  const created = await createCohort(value.cohortInput, value.dependencies);
  assert.equal(created.created, true);
  assert.equal(created.cohort.leaderStaffId, "leader-1");
  const assigned = await assignParticipantToCohort(value.assignment, value.dependencies);
  assert.equal(assigned.created, true);
  assert.equal(assigned.membership.visitorId, progressed.visitorId);
  assert.equal(assigned.membership.curriculumVersion, progressed.curriculumVersion);
  assert.deepEqual(value.state.enrollment, before);
  assert.equal(progressed.cohortId, null);
  assert.equal(progressed.mentorStaffId, null);
});

test("unverified, inactive, unlinked, leader, staff and administrator actors fail before other access", async () => {
  for (const [role, status, token, linked] of [
    ["Pastor", "active", "invalid", true], ["Pastor", "inactive", accessToken, true],
    ["Ministry Leader", "active", accessToken, true], ["Staff", "active", accessToken, true],
    ["Administrator", "active", accessToken, true], ["Pastor", "active", accessToken, false]
  ] as const) {
    const value = setup();
    value.state.staff[0].roleLabel = role;
    value.state.staff[0].status = status;
    if (!linked) value.state.staff[0].entraObjectId = null;
    await assert.rejects(createCohort({ ...value.cohortInput, accessToken: token }, value.dependencies), errorCode("ACCESS_DENIED"));
    await assert.rejects(assignParticipantToCohort({ ...value.assignment, accessToken: token }, value.dependencies), errorCode("ACCESS_DENIED"));
    assert.equal(value.state.cohortReads + value.state.cohortWrites + value.state.enrollmentReads +
      value.state.membershipReads + value.state.membershipWrites, 0);
    assert.ok(value.state.directoryReads <= 2);
  }
});

test("authenticated Ministry Leader is denied before area, cohort or enrollment reads for both operations", async () => {
  const value = setup();
  value.state.staff[0].roleLabel = "Ministry Leader";
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("ACCESS_DENIED"));
  assert.equal(value.state.directoryReads, 1);
  assert.equal(value.state.areaReads, 0);
  assert.equal(value.state.cohortReads + value.state.cohortWrites + value.state.membershipReads +
    value.state.membershipWrites + value.state.enrollmentReads, 0);
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("ACCESS_DENIED"));
  assert.equal(value.state.directoryReads, 2);
  assert.equal(value.state.areaReads, 0);
  assert.equal(value.state.cohortReads + value.state.cohortWrites + value.state.membershipReads +
    value.state.membershipWrites + value.state.enrollmentReads, 0);
});

test("creation rejects invalid inputs, unvalidated catalogs, missing, inactive and ambiguous leaders", async () => {
  const value = setup();
  await assert.rejects(createCohort({ ...value.cohortInput, startDate: "2026-02-29" }, value.dependencies), errorCode("INVALID_INPUT"));
  await assert.rejects(createCohort({ ...value.cohortInput, schedule: { ...value.cohortInput.schedule, localTime: "25:00" } }, value.dependencies), errorCode("INVALID_INPUT"));
  value.dependencies.catalog = structuredClone(value.dependencies.catalog);
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("INVALID_CURRICULUM"));
  value.dependencies.catalog = syntheticCatalog();
  value.state.staff.pop();
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("LEADER_UNAVAILABLE"));
  const inactive = { ...value.state.staff[0], staffId: "leader-1", status: "inactive" as const, entraObjectId: null, entraTenantId: null };
  value.state.staff.push(inactive);
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("LEADER_UNAVAILABLE"));
  value.state.staff.push({ ...inactive, status: "active" });
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("LEADER_UNAVAILABLE"));
  assert.equal(value.state.cohortWrites, 0);
});

test("cohort creation is atomic, retry-safe and rejects duplicate or conflicting requests", async () => {
  const value = setup();
  const results = await Promise.all(Array.from({ length: 8 }, () => createCohort(value.cohortInput, value.dependencies)));
  assert.equal(results.filter(result => result.created).length, 1);
  assert.equal(results.filter(result => !result.created).length, 7);
  assert.ok(results.every(result => Object.isFrozen(result.cohort) && Object.isFrozen(result.cohort.schedule)));
  await assert.rejects(createCohort({ ...value.cohortInput, requestId: "other-request" }, value.dependencies), errorCode("DUPLICATE_COHORT"));
  await assert.rejects(createCohort({ ...value.cohortInput, name: "Changed name" }, value.dependencies), errorCode("RETRY_CONFLICT"));
  value.dependencies.catalog = syntheticCatalog("2.0.0");
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("RETRY_CONFLICT"));
});

test("assignment rejects missing or inactive enrollment, missing cohort and mismatched catalog versions", async () => {
  const value = setup();
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("COHORT_NOT_FOUND"));
  await createCohort(value.cohortInput, value.dependencies);
  const enrollment = value.state.enrollment!;
  value.state.enrollment = null;
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  const inactive = { ...enrollment };
  Reflect.set(inactive, "status", "inactive");
  value.state.enrollment = inactive;
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  value.state.enrollment = { ...enrollment, curriculumVersion: "2.0.0" };
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("CURRICULUM_MISMATCH"));
  value.state.enrollment = enrollment;
  value.dependencies.catalog = syntheticCatalog("2.0.0");
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("CURRICULUM_MISMATCH"));
  assert.equal(value.state.membershipWrites, 0);
});

test("assignment rejects mismatched cohort or enrollment curriculum IDs", async () => {
  const value = setup();
  await createCohort(value.cohortInput, value.dependencies);
  const catalog = value.dependencies.catalog;
  value.dependencies.catalog = parseCurriculumCatalog({ ...catalog, curriculumId: "other-curriculum" });
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("CURRICULUM_MISMATCH"));
  value.dependencies.catalog = catalog;
  const enrollment = value.state.enrollment!;
  value.dependencies.enrollments = {
    async get() { return { ...enrollment, curriculumId: "other-curriculum" }; }
  };
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  assert.equal(value.state.membershipWrites, 0);
});

test("assignment rejects a subsequently inactive or missing leader and malformed progress", async () => {
  const value = setup();
  await createCohort(value.cohortInput, value.dependencies);
  value.state.staff[1].status = "inactive";
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("LEADER_UNAVAILABLE"));
  value.state.staff.pop();
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("LEADER_UNAVAILABLE"));
  value.state.staff.push({ ...value.state.staff[0], staffId: "leader-1", entraObjectId: null, entraTenantId: null });
  value.state.enrollment = { ...value.state.enrollment!, week: 2, stageId: "wrong-stage" };
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  assert.equal(value.state.membershipWrites, 0);
});

test("concurrent competing assignments create only one authoritative membership", async () => {
  const value = setup();
  await createCohort(value.cohortInput, value.dependencies);
  await createCohort({ ...value.cohortInput, cohortId: "cohort-2", requestId: "cohort-request-2" }, value.dependencies);
  const attempts = await Promise.allSettled([
    assignParticipantToCohort(value.assignment, value.dependencies),
    assignParticipantToCohort({ ...value.assignment, cohortId: "cohort-2", requestId: "assignment-2" }, value.dependencies)
  ]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  const rejected = attempts.find(result => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected" && errorCode("DUPLICATE_MEMBERSHIP")(rejected.reason));
});

test("matching assignment retries preserve membership; changed requests conflict", async () => {
  const value = setup();
  await createCohort(value.cohortInput, value.dependencies);
  await createCohort({ ...value.cohortInput, cohortId: "cohort-2", requestId: "cohort-request-2" }, value.dependencies);
  const results = await Promise.all(Array.from({ length: 8 }, () => assignParticipantToCohort(value.assignment, value.dependencies)));
  assert.equal(results.filter(result => result.created).length, 1);
  assert.ok(results.every(result => result.membership.assignedAt === "2026-01-02T03:04:05.000Z"));
  value.state.enrollment = { ...value.state.enrollment!, week: 2, stageId: value.dependencies.catalog.modules[1].stageId };
  const progressed = structuredClone(value.state.enrollment);
  value.dependencies.now = () => "2026-02-02T03:04:05.000Z";
  const retry = await assignParticipantToCohort(value.assignment, value.dependencies);
  assert.equal(retry.created, false);
  assert.equal(Object.isFrozen(retry.membership), true);
  assert.deepEqual(retry.membership, results[0].membership);
  assert.deepEqual(value.state.enrollment, progressed);
  await assert.rejects(assignParticipantToCohort({ ...value.assignment, requestId: "other-request" }, value.dependencies), errorCode("DUPLICATE_MEMBERSHIP"));
  await assert.rejects(assignParticipantToCohort({ ...value.assignment, cohortId: "cohort-2" }, value.dependencies), errorCode("RETRY_CONFLICT"));
  value.state.staff[0].staffId = "pastor-2";
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("RETRY_CONFLICT"));
});

test("membership remains unique across curriculum versions", async () => {
  const value = setup();
  await createCohort(value.cohortInput, value.dependencies);
  await assignParticipantToCohort(value.assignment, value.dependencies);
  value.dependencies.catalog = syntheticCatalog("2.0.0");
  value.state.enrollment = { ...value.state.enrollment!, curriculumVersion: "2.0.0" };
  await createCohort({ ...value.cohortInput, cohortId: "cohort-2", requestId: "cohort-request-2" }, value.dependencies);
  await assert.rejects(
    assignParticipantToCohort({ ...value.assignment, cohortId: "cohort-2", requestId: "assignment-2" }, value.dependencies),
    errorCode("DUPLICATE_MEMBERSHIP")
  );
});

test("ambiguous cohort and membership writes require validated matching readback", async () => {
  const value = setup();
  const base = value.dependencies.repository;
  value.dependencies.repository = {
    ...base,
    async createCohortIfAbsent(record) { await value.memory.createCohortIfAbsent(record); throw new Error("fictional failure"); },
    async createMembershipIfAbsent(record) { await value.memory.createMembershipIfAbsent(record); throw new Error("fictional failure"); }
  };
  assert.equal((await createCohort(value.cohortInput, value.dependencies)).created, false);
  assert.equal((await assignParticipantToCohort(value.assignment, value.dependencies)).created, false);
  value.dependencies.repository = {
    ...base, async createCohortIfAbsent() { throw new Error("fictional failure"); },
    async getCohort() { return null; }
  };
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.repository = {
    ...base, async createCohortIfAbsent() { return "exists"; },
    async getCohort() { return { cohortId: "wrong" }; }
  };
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.repository = {
    ...base, async createMembershipIfAbsent() { throw new Error("fictional failure"); },
    async getMembership() { return { visitorId: "wrong" }; }
  };
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.repository = {
    ...base, async createMembershipIfAbsent() { return "exists"; },
    async getMembership() { throw new Error("fictional failure"); }
  };
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("UNAVAILABLE"));
});

test("repository, directory and clock failures do not produce a successful write", async () => {
  const value = setup();
  await createCohort(value.cohortInput, value.dependencies);
  const readDirectory = value.dependencies.authorization.readStaffDirectory;
  let directoryReads = 0;
  value.dependencies.authorization.readStaffDirectory = async () => {
    if (++directoryReads === 1) return readDirectory();
    throw new Error("fictional failure");
  };
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.authorization.readStaffDirectory = readDirectory;
  value.dependencies.enrollments = { async get() { throw new Error("fictional failure"); } };
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.repository = { ...value.dependencies.repository, async getCohort() { throw new Error("fictional failure"); } };
  await assert.rejects(assignParticipantToCohort(value.assignment, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.now = () => "invalid";
  await assert.rejects(createCohort(value.cohortInput, value.dependencies), errorCode("UNAVAILABLE"));
  assert.equal(value.state.membershipWrites, 0);
});
