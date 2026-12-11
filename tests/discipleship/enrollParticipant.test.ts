import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import type { ParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import { createStageDecision } from "../../src/domain/discipleship/stageAdvancement";
import { InMemoryParticipantEnrollmentRepository, type ParticipantEnrollmentRepository } from "../../src/repositories/participantEnrollmentRepository";
import { enrollParticipant, EnrollmentError, type EnrollParticipantDependencies, type EnrollmentErrorCode } from "../../src/services/discipleship/enrollParticipant";
import { syntheticCatalog } from "./participantEnrollment.test";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLIENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUDIENCE = "api://synthetic-enrollment";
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
  const staff: CanonicalStaffIdentity = {
    staffId: "pastor-1", displayName: "Fictional", roleLabel: "Pastor", status: "active",
    createdAt: null, updatedAt: null, lastEventId: null, entraTenantId: TENANT,
    entraObjectId: OBJECT, email: null, phone: null, ministryAreaId: null
  };
  const state = { staff, personReads: 0, repositoryWrites: 0, repositoryReads: 0 };
  const memory = new InMemoryParticipantEnrollmentRepository();
  const repository: ParticipantEnrollmentRepository = {
    async createIfAbsent(record) { state.repositoryWrites++; return memory.createIfAbsent(record); },
    async get(visitorId, curriculumId) { state.repositoryReads++; return memory.get(visitorId, curriculumId); }
  };
  const dependencies: EnrollParticipantDependencies = {
    verification: { tenantId: TENANT, audience: AUDIENCE, requiredPermissions: { scopes: ["staff.access"] }, allowedClientApplicationIds: [CLIENT] },
    authorization: {
      resolveSigningKey: signingKeyResolver, readStaffDirectory: async () => [state.staff],
      readMinistryAreas: async () => []
    },
    visitors: {
      async getById(visitorId) {
        state.personReads++;
        return { visitorId, name: "Fictional", createdAt: "", updatedAt: "" };
      }
    },
    repository, catalog: syntheticCatalog(), now: () => "2026-01-02T03:04:05.000Z"
  };
  const input = { accessToken, visitorId: "person-1", requestId: "request-1", participationAgreed: true };
  return { state, memory, dependencies, input };
}

function errorCode(code: EnrollmentErrorCode) {
  return (error: unknown) => error instanceof EnrollmentError && error.code === code;
}

test("verified active Pastor enrolls canonical person with explicit agreement", async () => {
  const { dependencies, input, state } = setup();
  const result = await enrollParticipant(input, dependencies);
  assert.equal(result.created, true);
  assert.deepEqual(result.enrollment, {
    visitorId: "person-1", curriculumId: dependencies.catalog.curriculumId,
    curriculumVersion: dependencies.catalog.version, requestId: "request-1",
    initialStageId: dependencies.catalog.stages[0].stageId,
    stageId: dependencies.catalog.stages[0].stageId, week: 1, status: "active",
    enrolledByStaffId: "pastor-1", enrolledAt: "2026-01-02T03:04:05.000Z",
    participationAgreed: true, cohortId: null, mentorStaffId: null
  });
  assert.equal(state.personReads, 1);
  assert.equal(state.repositoryWrites, 1);
});

test("rejects unverified, inactive, leader, staff and administrator actors before person or repository access", async () => {
  for (const [role, status, token] of [
    ["Pastor", "active", "invalid"],
    ["Pastor", "inactive", accessToken],
    ["Ministry Leader", "active", accessToken],
    ["Staff", "active", accessToken],
    ["Administrator", "active", accessToken]
  ] as const) {
    const value = setup();
    value.state.staff.roleLabel = role;
    value.state.staff.status = status;
    await assert.rejects(enrollParticipant({ ...value.input, accessToken: token }, value.dependencies), errorCode("ACCESS_DENIED"));
    assert.equal(value.state.personReads, 0);
    assert.equal(value.state.repositoryWrites + value.state.repositoryReads, 0);
  }
  const unlinked = setup();
  unlinked.state.staff.entraObjectId = null;
  await assert.rejects(enrollParticipant(unlinked.input, unlinked.dependencies), errorCode("ACCESS_DENIED"));
  assert.equal(unlinked.state.personReads + unlinked.state.repositoryWrites + unlinked.state.repositoryReads, 0);
});

test("rejects missing agreement, missing person and invalid catalog without writing", async () => {
  const value = setup();
  await assert.rejects(enrollParticipant({ ...value.input, participationAgreed: false }, value.dependencies), errorCode("INVALID_INPUT"));
  assert.equal(value.state.personReads, 0);
  value.dependencies.visitors = { getById: async () => null };
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("PERSON_NOT_FOUND"));
  value.dependencies.visitors = { getById: async visitorId => ({ visitorId, name: "Fictional", createdAt: "", updatedAt: "" }) };
  value.dependencies.catalog = structuredClone(value.dependencies.catalog);
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("INVALID_CURRICULUM"));
  assert.equal(value.state.repositoryWrites, 0);
});

test("atomic concurrent requests create once; matching retry preserves existing progress", async () => {
  const value = setup();
  const results = await Promise.all(Array.from({ length: 10 }, () => enrollParticipant(value.input, value.dependencies)));
  assert.equal(results.filter(result => result.created).length, 1);
  assert.equal(results.filter(result => !result.created).length, 9);
  const original = results[0].enrollment;
  const progressed: ParticipantEnrollment = { ...original, week: 2, stageId: original.initialStageId };
  value.dependencies.repository = { createIfAbsent: async () => "exists", get: async () => progressed };
  const retry = await enrollParticipant(value.input, value.dependencies);
  assert.equal(retry.created, false);
  assert.equal(retry.enrollment.week, 2);
});

test("enrollment creation retry preserves a committed stage and week transition", async () => {
  const value = setup();
  const original = await enrollParticipant(value.input, value.dependencies);
  const catalog = value.dependencies.catalog;
  const decision = createStageDecision({
    catalog, enrollment: original.enrollment, requestId: "decision-1", expectedRevision: 0,
    outcome: "APPROVE", actorStaffId: "pastor-1", decidedAt: "2026-01-02T03:04:05.000Z",
    proposedStageId: catalog.stages[1].stageId,
    evidence: catalog.modules.map(module => ({ state: "COMPLETED", evidenceRef: `evidence-${module.week}` }))
  });
  assert.equal(await value.memory.recordDecision(decision), "recorded");
  const retry = await enrollParticipant(value.input, value.dependencies);
  assert.equal(retry.created, false);
  assert.equal(retry.enrollment.stageId, catalog.stages[1].stageId);
  assert.equal(retry.enrollment.week, catalog.stages[1].firstWeek);
  assert.equal(retry.enrollment.requestId, original.enrollment.requestId);
  assert.equal(retry.enrollment.participationAgreed, true);
});

test("different requests are duplicates across versions and changed matching retries conflict", async () => {
  const value = setup();
  await enrollParticipant(value.input, value.dependencies);
  value.dependencies.catalog = syntheticCatalog("2.0.0");
  await assert.rejects(enrollParticipant({ ...value.input, requestId: "request-2" }, value.dependencies), errorCode("DUPLICATE_ENROLLMENT"));
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("RETRY_CONFLICT"));
});

test("concurrent different requests cannot both enroll the same person", async () => {
  const value = setup();
  const attempts = await Promise.allSettled([
    enrollParticipant(value.input, value.dependencies),
    enrollParticipant({ ...value.input, requestId: "request-2" }, value.dependencies)
  ]);
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  const rejected = attempts.find(result => result.status === "rejected");
  assert.ok(rejected && rejected.status === "rejected" && errorCode("DUPLICATE_ENROLLMENT")(rejected.reason));
});

test("ambiguous writes require validated matching readback; failures remain unavailable", async () => {
  const value = setup();
  value.dependencies.repository = {
    async createIfAbsent(record) { await value.memory.createIfAbsent(record); throw new Error("fictional storage error"); },
    get: (visitorId, curriculumId) => value.memory.get(visitorId, curriculumId)
  };
  assert.equal((await enrollParticipant(value.input, value.dependencies)).created, false);
  value.dependencies.repository = {
    async createIfAbsent() { throw new Error("fictional storage error"); },
    async get() { return null; }
  };
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.repository = {
    async createIfAbsent() { return "exists"; },
    async get() { throw new Error("fictional storage error"); }
  };
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.repository = {
    async createIfAbsent() { return "exists"; },
    async get() { return { visitorId: "wrong" }; }
  };
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("UNAVAILABLE"));
});

test("rejects inconsistent readback and unavailable visitor or clock without writing", async () => {
  const value = setup();
  const created = await enrollParticipant(value.input, value.dependencies);
  value.dependencies.repository = {
    async createIfAbsent() { return "exists"; },
    async get() { return { ...created.enrollment, week: 2, stageId: "wrong-stage" }; }
  };
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.visitors = { async getById() { throw new Error("fictional failure"); } };
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("UNAVAILABLE"));
  value.dependencies.visitors = { async getById(visitorId) { return { visitorId, name: "", createdAt: "", updatedAt: "" }; } };
  value.dependencies.now = () => "invalid";
  await assert.rejects(enrollParticipant(value.input, value.dependencies), errorCode("UNAVAILABLE"));
});
