import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { parseCurriculumCatalog } from "../../src/domain/curriculum/curriculumCatalog";
import { createParticipantEnrollment, type ParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { InMemoryDiscipleshipCohortRepository } from "../../src/repositories/discipleshipCohortRepository";
import {
  InMemoryDiscipleshipMentorAssignmentRepository, type DiscipleshipMentorAssignmentRepository
} from "../../src/repositories/discipleshipMentorAssignmentRepository";
import { assignMentor, MentorAssignmentError, type AssignMentorDependencies } from "../../src/services/discipleship/assignMentor";
import "./mentorAssignment.test";
import { syntheticCatalog } from "./participantEnrollment.test";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLIENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const MENTOR_OBJECT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const AUDIENCE = "api://synthetic-mentoring";
let accessToken: string;
let mentorAccessToken: string;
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
  mentorAccessToken = await new SignJWT({
    ver: "2.0", tid: TENANT, oid: MENTOR_OBJECT, azp: CLIENT, scp: "staff.access"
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
  const mentor: CanonicalStaffIdentity = {
    ...pastor, staffId: "mentor-1", roleLabel: "Staff", entraTenantId: null, entraObjectId: null
  };
  const secondMentor: CanonicalStaffIdentity = { ...mentor, staffId: "mentor-2" };
  const catalog = syntheticCatalog();
  function enrollment(visitorId: string): ParticipantEnrollment {
    return createParticipantEnrollment({
      visitorId, requestId: `enrollment-${visitorId}`, enrolledByStaffId: "pastor-1",
      enrolledAt: "2026-01-02T03:04:05.000Z", participationAgreed: true, catalog
    });
  }
  const state = {
    staff: [pastor, mentor, secondMentor], directoryReads: 0, areaReads: 0,
    enrollmentReads: 0, suitabilityReads: 0, assignmentReads: 0, assignmentWrites: 0,
    enrollments: new Map<string, unknown>([["person-1", enrollment("person-1")], ["person-2", enrollment("person-2")]]),
    approvals: new Map<string, unknown>([
      ["mentor-1", [{ mentorStaffId: "mentor-1", status: "approved", evidenceRef: "approval-1" }]],
      ["mentor-2", [{ mentorStaffId: "mentor-2", status: "approved", evidenceRef: "approval-2" }]]
    ])
  };
  const memory = new InMemoryDiscipleshipMentorAssignmentRepository();
  const cohorts = new InMemoryDiscipleshipCohortRepository();
  const repository: DiscipleshipMentorAssignmentRepository = {
    async createIfAbsent(value) { state.assignmentWrites++; return memory.createIfAbsent(value); },
    async get(visitorId, curriculumId) { state.assignmentReads++; return memory.get(visitorId, curriculumId); }
  };
  const dependencies: AssignMentorDependencies = {
    verification: { tenantId: TENANT, audience: AUDIENCE, requiredPermissions: { scopes: ["staff.access"] }, allowedClientApplicationIds: [CLIENT] },
    authorization: {
      resolveSigningKey: signingKeyResolver,
      readStaffDirectory: async () => { state.directoryReads++; return state.staff; },
      readMinistryAreas: async () => { state.areaReads++; return []; }
    },
    enrollments: {
      async get(visitorId) { state.enrollmentReads++; return state.enrollments.get(visitorId) ?? null; }
    },
    repository, catalog,
    readMentorSuitability: async mentorStaffId => { state.suitabilityReads++; return state.approvals.get(mentorStaffId) ?? []; },
    now: () => "2026-01-02T03:04:05.000Z"
  };
  const input = { accessToken, visitorId: "person-1", mentorStaffId: "mentor-1", requestId: "assignment-1" };
  return { state, memory, cohorts, dependencies, input, enrollment };
}

function errorCode(code: string) {
  return (error: unknown) => error instanceof MentorAssignmentError && error.code === code;
}

test("active Pastor assigns an approved canonical mentor without changing enrollment", async () => {
  const value = setup();
  const progressed = { ...value.enrollment("person-1"), week: 2, stageId: value.dependencies.catalog.modules[1].stageId };
  value.state.enrollments.set("person-1", progressed);
  const original = structuredClone(progressed);
  const staffBefore = structuredClone(value.state.staff);
  const verificationBefore = structuredClone(value.dependencies.verification);
  const result = await assignMentor(value.input, value.dependencies);
  assert.equal(result.created, true);
  assert.equal(result.assignment.mentorStaffId, "mentor-1");
  assert.equal(result.assignment.suitabilityEvidenceRef, "approval-1");
  assert.equal(result.assignment.assignedByStaffId, "pastor-1");
  assert.deepEqual(value.state.enrollments.get("person-1"), original);
  assert.deepEqual(value.state.staff, staffBefore);
  assert.deepEqual(value.dependencies.verification, verificationBefore);
  assert.equal(value.state.areaReads, 0);
  assert.equal(progressed.cohortId, null);
  assert.equal(progressed.mentorStaffId, null);
});

test("unverified, inactive, unlinked, leader, staff and administrator actors access no protected data", async () => {
  for (const [role, status, token, linked] of [
    ["Pastor", "active", "invalid", true], ["Pastor", "inactive", accessToken, true],
    ["Ministry Leader", "active", accessToken, true], ["Staff", "active", accessToken, true],
    ["Administrator", "active", accessToken, true], ["Pastor", "active", accessToken, false]
  ] as const) {
    const value = setup();
    value.state.staff[0].roleLabel = role;
    value.state.staff[0].status = status;
    if (!linked) value.state.staff[0].entraObjectId = null;
    let cohortReads = 0;
    Object.defineProperty(value.dependencies, "cohorts", { get() { cohortReads++; return value.cohorts; } });
    await assert.rejects(assignMentor({ ...value.input, accessToken: token }, value.dependencies), errorCode("ACCESS_DENIED"));
    assert.equal(value.state.areaReads + value.state.enrollmentReads + value.state.suitabilityReads +
      value.state.assignmentReads + value.state.assignmentWrites + cohortReads, 0);
    if (role === "Ministry Leader") assert.equal(value.state.directoryReads, 1);
  }
});

test("authorization is freshly resolved for each retry", async () => {
  const value = setup();
  await assignMentor(value.input, value.dependencies);
  const before = { ...value.state };
  value.state.staff[0].status = "inactive";
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("ACCESS_DENIED"));
  assert.equal(value.state.enrollmentReads, before.enrollmentReads);
  assert.equal(value.state.suitabilityReads, before.suitabilityReads);
  assert.equal(value.state.assignmentReads, before.assignmentReads);
  assert.equal(value.state.assignmentWrites, before.assignmentWrites);
});

test("being assigned as a mentor grants no authority to assign mentors", async () => {
  const value = setup();
  value.state.staff[1].entraTenantId = TENANT;
  value.state.staff[1].entraObjectId = MENTOR_OBJECT;
  await assignMentor(value.input, value.dependencies);
  const before = { ...value.state };
  await assert.rejects(assignMentor({ ...value.input, accessToken: mentorAccessToken }, value.dependencies), errorCode("ACCESS_DENIED"));
  assert.equal(value.state.areaReads, 0);
  assert.equal(value.state.enrollmentReads, before.enrollmentReads);
  assert.equal(value.state.suitabilityReads, before.suitabilityReads);
  assert.equal(value.state.assignmentReads, before.assignmentReads);
  assert.equal(value.state.assignmentWrites, before.assignmentWrites);
});

test("missing, inactive, wrong-identity and malformed enrollments cannot be assigned", async () => {
  const value = setup();
  const original = value.enrollment("person-1");
  value.state.enrollments.delete("person-1");
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  const inactive = { ...original };
  Reflect.set(inactive, "status", "inactive");
  value.state.enrollments.set("person-1", inactive);
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  value.state.enrollments.set("person-1", { ...original, visitorId: "person-2" });
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  value.state.enrollments.set("person-1", { ...original, curriculumId: "other-curriculum" });
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  value.state.enrollments.set("person-1", { ...original, curriculumVersion: "2.0.0" });
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("CURRICULUM_MISMATCH"));
  value.state.enrollments.set("person-1", { ...original, week: 2, stageId: "wrong-stage" });
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  assert.equal(value.state.suitabilityReads + value.state.assignmentWrites, 0);
});

test("invalid inputs and unvalidated or mismatched catalogs fail before assignment writes", async () => {
  const value = setup();
  await assert.rejects(assignMentor({ ...value.input, mentorStaffId: "../unsafe" }, value.dependencies), errorCode("INVALID_INPUT"));
  const catalog = value.dependencies.catalog;
  value.dependencies.catalog = structuredClone(catalog);
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("INVALID_CURRICULUM"));
  value.dependencies.catalog = parseCurriculumCatalog({ ...catalog, curriculumId: "other-curriculum" });
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  assert.equal(value.state.suitabilityReads + value.state.assignmentWrites, 0);
});

test("missing, inactive or ambiguous canonical mentors fail before suitability lookup", async () => {
  const value = setup();
  const mentor = value.state.staff[1];
  value.state.staff.splice(1, 1);
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("MENTOR_UNAVAILABLE"));
  value.state.staff.push({ ...mentor, status: "inactive" });
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("MENTOR_UNAVAILABLE"));
  value.state.staff.push(mentor);
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("MENTOR_UNAVAILABLE"));
  assert.equal(value.state.suitabilityReads + value.state.assignmentWrites, 0);
});

test("active staff without one matching explicit suitability approval are denied", async () => {
  const value = setup();
  for (const records of [
    [], [{ mentorStaffId: "mentor-1", status: "rejected", evidenceRef: "approval-1" }],
    [{ mentorStaffId: "mentor-2", status: "approved", evidenceRef: "approval-1" }],
    [{ mentorStaffId: "mentor-1", status: "approved", evidenceRef: "" }],
    [{ mentorStaffId: "mentor-1", status: "approved", evidenceRef: "approval-1" },
      { mentorStaffId: "mentor-1", status: "approved", evidenceRef: "approval-2" }]
  ]) {
    value.state.approvals.set("mentor-1", records);
    await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("MENTOR_UNSUITABLE"));
  }
  value.state.approvals.set("mentor-1", null);
  value.dependencies.readMentorSuitability = async () => null;
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  assert.equal(value.state.assignmentWrites, 0);
});

test("concurrent competing mentor assignments create only one active relationship", async () => {
  const value = setup();
  const attempts = await Promise.allSettled([
    assignMentor(value.input, value.dependencies),
    assignMentor({ ...value.input, mentorStaffId: "mentor-2", requestId: "assignment-2" }, value.dependencies)
  ]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  const rejected = attempts.find(result => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected" && errorCode("DUPLICATE_ASSIGNMENT")(rejected.reason));
});

test("matching retries preserve the original relationship and changed retries conflict", async () => {
  const value = setup();
  const results = await Promise.all(Array.from({ length: 8 }, () => assignMentor(value.input, value.dependencies)));
  assert.equal(results.filter(result => result.created).length, 1);
  const prior = results[0].assignment;
  value.dependencies.now = () => "2026-02-02T03:04:05.000Z";
  const retry = await assignMentor(value.input, value.dependencies);
  assert.equal(retry.created, false);
  assert.equal(Object.isFrozen(retry.assignment), true);
  assert.deepEqual(retry.assignment, prior);
  await assert.rejects(assignMentor({ ...value.input, requestId: "other-request" }, value.dependencies), errorCode("DUPLICATE_ASSIGNMENT"));
  await assert.rejects(assignMentor({ ...value.input, mentorStaffId: "mentor-2" }, value.dependencies), errorCode("RETRY_CONFLICT"));
  value.state.approvals.set("mentor-1", [{ mentorStaffId: "mentor-1", status: "approved", evidenceRef: "changed-approval" }]);
  assert.deepEqual((await assignMentor(value.input, value.dependencies)).assignment, prior);
  value.state.staff[0].staffId = "pastor-2";
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("RETRY_CONFLICT"));
  value.state.staff[0].staffId = "pastor-1";
  value.state.approvals.set("mentor-1", []);
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("MENTOR_UNSUITABLE"));
});

test("one mentor supports participants with and without cohorts without changing membership", async () => {
  const value = setup();
  const membership = {
    visitorId: "person-1", curriculumId: value.dependencies.catalog.curriculumId,
    curriculumVersion: value.dependencies.catalog.version, cohortId: "cohort-1",
    requestId: "cohort-request-1", assignedByStaffId: "pastor-1",
    assignedAt: "2026-01-02T03:04:05.000Z", status: "active" as const
  };
  await value.cohorts.createMembershipIfAbsent(membership);
  const beforeEnrollment = structuredClone([...value.state.enrollments.entries()]);
  const beforeMembership = await value.cohorts.getMembership("person-1", membership.curriculumId);
  assert.equal(await value.cohorts.getMembership("person-2", membership.curriculumId), null);
  const first = await assignMentor(value.input, value.dependencies);
  const second = await assignMentor({ ...value.input, visitorId: "person-2", requestId: "assignment-2" }, value.dependencies);
  assert.equal(first.assignment.mentorStaffId, second.assignment.mentorStaffId);
  assert.notEqual(first.assignment.visitorId, second.assignment.visitorId);
  assert.deepEqual(await value.cohorts.getMembership("person-1", membership.curriculumId), beforeMembership);
  assert.equal(await value.cohorts.getMembership("person-2", membership.curriculumId), null);
  assert.deepEqual([...value.state.enrollments.entries()], beforeEnrollment);
});

test("assignment uniqueness remains keyed by enrollment across curriculum versions", async () => {
  const value = setup();
  await assignMentor(value.input, value.dependencies);
  value.dependencies.catalog = syntheticCatalog("2.0.0");
  value.state.enrollments.set("person-1", { ...value.enrollment("person-1"), curriculumVersion: "2.0.0" });
  await assert.rejects(assignMentor({ ...value.input, requestId: "assignment-2" }, value.dependencies), errorCode("DUPLICATE_ASSIGNMENT"));
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("RETRY_CONFLICT"));
});

test("ambiguous writes require validated matching readback or return unavailable", async () => {
  const value = setup();
  const base = value.dependencies.repository;
  value.dependencies.repository = {
    ...base,
    async createIfAbsent(record) { await value.memory.createIfAbsent(record); throw new Error("fictional failure"); }
  };
  assert.equal((await assignMentor(value.input, value.dependencies)).created, false);
  value.state.approvals.set("mentor-1", [{ mentorStaffId: "mentor-1", status: "approved", evidenceRef: "changed-approval" }]);
  value.dependencies.repository = {
    ...base, async createIfAbsent() { throw new Error("fictional failure"); }
  };
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.state.approvals.set("mentor-1", [{ mentorStaffId: "mentor-1", status: "approved", evidenceRef: "approval-1" }]);
  value.dependencies.repository = {
    async createIfAbsent() { throw new Error("fictional failure"); },
    async get() { return null; }
  };
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.repository = {
    async createIfAbsent() { return "exists"; },
    async get() { return { visitorId: "wrong" }; }
  };
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.repository = {
    async createIfAbsent() { return "exists"; },
    async get() { throw new Error("fictional failure"); }
  };
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  const existing = await value.memory.get(value.input.visitorId, value.dependencies.catalog.curriculumId);
  value.dependencies.repository = {
    async createIfAbsent() { return "exists"; },
    async get() { return { ...existing, authorizationPermitted: true }; }
  };
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
});

test("unavailable dependencies and invalid clock do not write assignments", async () => {
  const value = setup();
  value.dependencies.enrollments = { async get() { throw new Error("fictional failure"); } };
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.enrollments = { async get() { return value.enrollment("person-1"); } };
  value.dependencies.readMentorSuitability = async () => { throw new Error("fictional failure"); };
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.readMentorSuitability = async () => value.state.approvals.get("mentor-1");
  value.dependencies.now = () => "invalid";
  await assert.rejects(assignMentor(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  assert.equal(value.state.assignmentWrites, 0);
});

test("assignment snapshots verified enrollment identity before asynchronous suitability lookup", async () => {
  const value = setup();
  const mutable = { ...value.enrollment("person-1") };
  value.state.enrollments.set("person-1", mutable);
  value.dependencies.readMentorSuitability = async () => {
    Reflect.set(mutable, "visitorId", "person-2");
    return value.state.approvals.get("mentor-1");
  };
  const result = await assignMentor(value.input, value.dependencies);
  assert.equal(result.assignment.visitorId, "person-1");
  assert.equal(await value.memory.get("person-2", value.dependencies.catalog.curriculumId), null);
});
