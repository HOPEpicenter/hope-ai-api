import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { InMemoryDiscipleshipCohortRepository } from "../../src/repositories/discipleshipCohortRepository";
import { InMemoryDiscipleshipMentorAssignmentRepository } from "../../src/repositories/discipleshipMentorAssignmentRepository";
import {
  InMemoryParticipantEnrollmentRepository, type StageAdvancementEnrollmentRepository
} from "../../src/repositories/participantEnrollmentRepository";
import {
  decideStageAdvancement, StageAdvancementError,
  type DecideStageAdvancementDependencies, type StageAdvancementRequest
} from "../../src/services/discipleship/decideStageAdvancement";
import { readDigitalDiscipleshipPassport } from "../../src/services/discipleship/readDigitalDiscipleshipPassport";
import { passportFixture } from "./digitalDiscipleshipPassport.test";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLIENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUDIENCE = "api://synthetic-stage-advancement";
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

async function setup(finalStage = false) {
  const fixture = passportFixture();
  const lastStage = fixture.catalog.stages[fixture.catalog.stages.length - 1];
  const enrollment = finalStage
    ? { ...fixture.enrollment, stageId: lastStage.stageId, week: lastStage.firstWeek }
    : fixture.enrollment;
  const memory = new InMemoryParticipantEnrollmentRepository();
  await memory.createIfAbsent(enrollment);
  const staff: CanonicalStaffIdentity = {
    staffId: "pastor-1", displayName: "Fictional", roleLabel: "Pastor", status: "active",
    createdAt: null, updatedAt: null, lastEventId: null, entraTenantId: TENANT,
    entraObjectId: OBJECT, email: null, phone: null, ministryAreaId: null
  };
  const state: {
    staff: CanonicalStaffIdentity; snapshot: unknown; areaReads: number; repositoryReads: number;
    repositoryWrites: number; evidenceReads: number; evidenceIdentity: unknown;
  } = {
    staff, snapshot: { complete: true, records: fixture.catalog.modules.map(module => fixture.record(module.week)) },
    areaReads: 0, repositoryReads: 0, repositoryWrites: 0, evidenceReads: 0, evidenceIdentity: null
  };
  const repository: StageAdvancementEnrollmentRepository = {
    async createIfAbsent(value) { state.repositoryWrites++; return memory.createIfAbsent(value); },
    async get(visitorId, curriculumId) { state.repositoryReads++; return memory.get(visitorId, curriculumId); },
    async getForDecision(visitorId, curriculumId) {
      state.repositoryReads++; return memory.getForDecision(visitorId, curriculumId);
    },
    async getDecision(visitorId, curriculumId, requestId) {
      state.repositoryReads++; return memory.getDecision(visitorId, curriculumId, requestId);
    },
    async recordDecision(decision) { state.repositoryWrites++; return memory.recordDecision(decision); }
  };
  const dependencies: DecideStageAdvancementDependencies = {
    verification: {
      tenantId: TENANT, audience: AUDIENCE, requiredPermissions: { scopes: ["staff.access"] },
      allowedClientApplicationIds: [CLIENT]
    },
    authorization: {
      resolveSigningKey: signingKeyResolver, readStaffDirectory: async () => [state.staff],
      readMinistryAreas: async () => { state.areaReads++; return []; }
    },
    enrollments: repository, catalog: fixture.catalog,
    readCompletionEvidence: async identity => {
      state.evidenceReads++; state.evidenceIdentity = identity; return state.snapshot;
    },
    now: () => "2026-01-02T03:04:05.000Z"
  };
  const input: StageAdvancementRequest = {
    accessToken, visitorId: "person-1", curriculumId: fixture.catalog.curriculumId,
    curriculumVersion: fixture.catalog.version, requestId: "decision-1", expectedRevision: 0,
    expectedStageId: enrollment.stageId, proposedStageId: fixture.catalog.stages[1].stageId, outcome: "APPROVE"
  };
  return { fixture, state, memory, repository, dependencies, input, enrollment };
}

function errorCode(code: string) {
  return (error: unknown) => error instanceof StageAdvancementError && error.code === code;
}

function delayEvidence(read: () => Promise<unknown>) {
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { arrived = resolve; });
  return {
    release, waiting,
    readCompletionEvidence: async () => { arrived(); await gate; return read(); }
  };
}

test("Pastor approval atomically advances enrollment and preserves authoritative relationships and Passport", async () => {
  const value = await setup();
  const cohorts = new InMemoryDiscipleshipCohortRepository();
  const mentors = new InMemoryDiscipleshipMentorAssignmentRepository();
  const identity = {
    visitorId: value.input.visitorId, curriculumId: value.input.curriculumId,
    curriculumVersion: value.input.curriculumVersion
  };
  const membership = {
    ...identity, cohortId: "cohort-1", requestId: "cohort-request",
    assignedByStaffId: "pastor-1", assignedAt: "2026-01-02T03:04:05.000Z", status: "active" as const
  };
  const mentor = {
    ...identity, mentorStaffId: "mentor-1", suitabilityEvidenceRef: "suitability-1", requestId: "mentor-request",
    assignedByStaffId: "pastor-1", assignedAt: "2026-01-02T03:04:05.000Z", status: "active" as const
  };
  await cohorts.createMembershipIfAbsent(membership);
  await mentors.createIfAbsent(mentor);
  const result = await decideStageAdvancement(value.input, value.dependencies);
  assert.equal(result.created, true);
  assert.equal(result.decision.actorStaffId, "pastor-1");
  assert.equal(result.decision.evidence.length, value.fixture.catalog.stages[0].lastWeek);
  assert.deepEqual(value.state.evidenceIdentity, identity);
  const updated = await value.memory.get(value.input.visitorId, value.input.curriculumId);
  assert.deepEqual(updated, {
    ...value.enrollment, stageId: value.fixture.catalog.stages[1].stageId,
    week: value.fixture.catalog.stages[1].firstWeek
  });
  assert.deepEqual(await cohorts.getMembership(identity.visitorId, identity.curriculumId), membership);
  assert.deepEqual(await mentors.get(identity.visitorId, identity.curriculumId), mentor);
  const passport = await readDigitalDiscipleshipPassport(
    { accessToken, visitorId: identity.visitorId },
    { ...value.dependencies, cohorts, mentors, enrollments: value.memory }
  );
  assert.equal(passport.recordedEnrollmentStageId, updated?.stageId);
  assert.equal(passport.recordedEnrollmentWeek, updated?.week);
  assert.equal(passport.cohortId, membership.cohortId);
  assert.equal(passport.mentorStaffId, mentor.mentorStaffId);
  assert.doesNotMatch(JSON.stringify(passport), /evidence-1|suitability-1|Fictional/);
});

test("defer and further review preserve progress, increment revisions and keep decision history", async () => {
  const value = await setup();
  const defer = { ...value.input, outcome: "DEFER" as const };
  const deferred = await decideStageAdvancement(defer, value.dependencies);
  assert.equal(deferred.decision.outcome, "DEFER");
  value.state.snapshot = { complete: false, records: [] };
  const review = { ...value.input, requestId: "decision-2", expectedRevision: 1, outcome: "FURTHER_REVIEW" as const };
  const reviewed = await decideStageAdvancement(review, value.dependencies);
  assert.equal(reviewed.decision.evidence[0].state, "UNVERIFIED");
  assert.deepEqual(await value.memory.get(value.input.visitorId, value.input.curriculumId), value.enrollment);
  value.state.snapshot = { complete: true, records: value.fixture.catalog.modules.map(module => value.fixture.record(module.week)) };
  const approved = await decideStageAdvancement({ ...value.input, requestId: "decision-3", expectedRevision: 2 }, value.dependencies);
  assert.equal(approved.decision.outcome, "APPROVE");
  const retry = await decideStageAdvancement(defer, value.dependencies);
  assert.equal(retry.created, false);
  assert.deepEqual(retry.decision, deferred.decision);
  assert.ok(await value.memory.getDecision(value.input.visitorId, value.input.curriculumId, "decision-2"));
});

test("untrusted, inactive, mentor and cohort leader actors cause zero protected reads", async () => {
  for (const [role, status, token, linked] of [
    ["Pastor", "active", "invalid", true], ["Pastor", "inactive", accessToken, true],
    ["Pastor", "active", accessToken, false], ["Ministry Leader", "active", accessToken, true],
    ["Staff", "active", accessToken, true], ["Administrator", "active", accessToken, true]
  ] as const) {
    const value = await setup();
    value.state.staff.roleLabel = role;
    value.state.staff.status = status;
    if (!linked) value.state.staff.entraObjectId = null;
    if (role === "Staff") value.state.staff.staffId = "mentor-1";
    if (role === "Ministry Leader") value.state.staff.staffId = "leader-1";
    await assert.rejects(decideStageAdvancement({ ...value.input, accessToken: token }, value.dependencies), errorCode("ACCESS_DENIED"));
    assert.equal(value.state.areaReads + value.state.repositoryReads + value.state.repositoryWrites + value.state.evidenceReads, 0);
  }
});

test("actual mentor and cohort leader assignments do not grant decision authority", async () => {
  const value = await setup();
  const cohorts = new InMemoryDiscipleshipCohortRepository();
  const mentors = new InMemoryDiscipleshipMentorAssignmentRepository();
  const identity = {
    visitorId: value.input.visitorId, curriculumId: value.input.curriculumId,
    curriculumVersion: value.input.curriculumVersion
  };
  await cohorts.createCohortIfAbsent({
    cohortId: "cohort-1", curriculumId: identity.curriculumId, curriculumVersion: identity.curriculumVersion,
    name: "Fictional cohort", startDate: "2026-01-02", schedule: { dayOfWeek: 1, localTime: "10:00", timeZone: "UTC" },
    status: "active", leaderStaffId: "leader-1", requestId: "cohort-create", createdByStaffId: "pastor-1",
    createdAt: "2026-01-02T03:04:05.000Z"
  });
  const membership = {
    ...identity, cohortId: "cohort-1", requestId: "cohort-request",
    assignedByStaffId: "pastor-1", assignedAt: "2026-01-02T03:04:05.000Z", status: "active" as const
  };
  const mentor = {
    ...identity, mentorStaffId: "mentor-1", suitabilityEvidenceRef: "suitability-1", requestId: "mentor-request",
    assignedByStaffId: "pastor-1", assignedAt: "2026-01-02T03:04:05.000Z", status: "active" as const
  };
  await cohorts.createMembershipIfAbsent(membership);
  await mentors.createIfAbsent(mentor);
  for (const [staffId, roleLabel] of [["mentor-1", "Staff"], ["leader-1", "Ministry Leader"]] as const) {
    value.state.staff.staffId = staffId;
    value.state.staff.roleLabel = roleLabel;
    await assert.rejects(decideStageAdvancement(value.input, value.dependencies), errorCode("ACCESS_DENIED"));
  }
  assert.equal(value.state.areaReads + value.state.repositoryReads + value.state.repositoryWrites + value.state.evidenceReads, 0);
  assert.deepEqual(await cohorts.getMembership(identity.visitorId, identity.curriculumId), membership);
  assert.deepEqual(await mentors.get(identity.visitorId, identity.curriculumId), mentor);
});

test("authorization is fresh even for an otherwise valid retry", async () => {
  const value = await setup();
  await decideStageAdvancement(value.input, value.dependencies);
  const reads = value.state.repositoryReads;
  value.state.staff.status = "inactive";
  await assert.rejects(decideStageAdvancement(value.input, value.dependencies), errorCode("ACCESS_DENIED"));
  assert.equal(value.state.repositoryReads, reads);
  assert.equal(value.state.areaReads, 0);
});

test("approval fails closed on missing, incomplete, duplicate, conflicting and cross-bound evidence", async () => {
  const value = await setup();
  const records = value.fixture.catalog.modules.map(module => value.fixture.record(module.week));
  for (const snapshot of [
    { complete: true, records: records.slice(1) },
    { complete: true, records: records.filter(record => record.week !== value.fixture.catalog.stages[0].lastWeek) },
    { complete: false, records }, { complete: true, records: null },
    { complete: true, records: [...records, records[0]] },
    { complete: true, records: [...records, { ...records[0], evidenceRef: "conflict" }] },
    { complete: true, records: records.map((record, i) => i === 0 ? { ...record, visitorId: "other" } : record) },
    { complete: true, records: records.map((record, i) => i === 0 ? { ...record, curriculumVersion: "2.0.0" } : record) },
    { complete: true, records: [...records, { ...records[0], week: 53, moduleId: undefined }] }
  ]) {
    value.state.snapshot = snapshot;
    await assert.rejects(decideStageAdvancement(value.input, value.dependencies), errorCode("EVIDENCE_INSUFFICIENT"));
    assert.deepEqual(await value.memory.get(value.input.visitorId, value.input.curriculumId), value.enrollment);
  }
  assert.equal(value.state.repositoryWrites, 0);
});

test("approval requires the complete current stage, not completion of later stages", async () => {
  const value = await setup();
  value.state.snapshot = {
    complete: true,
    records: value.fixture.catalog.modules.filter(module => module.stageId === value.enrollment.stageId)
      .map(module => value.fixture.record(module.week))
  };
  const result = await decideStageAdvancement(value.input, value.dependencies);
  assert.equal(result.decision.outcome, "APPROVE");
  assert.equal(result.decision.evidence.length, value.fixture.catalog.stages[0].lastWeek);
});

test("unavailable evidence cannot approve but can be recorded for further review", async () => {
  const value = await setup();
  value.dependencies.readCompletionEvidence = async () => { throw new Error("synthetic source failure"); };
  await assert.rejects(decideStageAdvancement(value.input, value.dependencies), errorCode("EVIDENCE_UNAVAILABLE"));
  const review = await decideStageAdvancement({ ...value.input, outcome: "FURTHER_REVIEW" }, value.dependencies);
  assert.ok(review.decision.evidence.every(item => item.state === "UNAVAILABLE" && item.evidenceRef === null));
  assert.deepEqual(await value.memory.get(value.input.visitorId, value.input.curriculumId), value.enrollment);
});

test("mismatched identities and versions, invalid catalogs, and inactive enrollment fail before evidence", async () => {
  const value = await setup();
  await assert.rejects(decideStageAdvancement({ ...value.input, curriculumVersion: "2.0.0" }, value.dependencies), errorCode("CURRICULUM_MISMATCH"));
  value.dependencies.catalog = structuredClone(value.fixture.catalog);
  await assert.rejects(decideStageAdvancement(value.input, value.dependencies), errorCode("INVALID_CURRICULUM"));
  value.dependencies.catalog = value.fixture.catalog;
  for (const enrollment of [
    { ...value.enrollment, visitorId: "other" }, { ...value.enrollment, curriculumVersion: "2.0.0" },
    { ...value.enrollment, status: "inactive" }, { ...value.enrollment, stageId: "wrong" }
  ]) {
    value.repository.getForDecision = async () => ({ enrollment, revision: 0 });
    await assert.rejects(decideStageAdvancement(value.input, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  }
  assert.equal(value.state.evidenceReads, 0);
});

test("backward, skipped and final-stage transitions fail before evidence", async () => {
  const value = await setup();
  for (const proposedStageId of [value.fixture.catalog.stages[0].stageId, value.fixture.catalog.stages[2].stageId]) {
    await assert.rejects(decideStageAdvancement({ ...value.input, proposedStageId }, value.dependencies), errorCode("INVALID_TRANSITION"));
  }
  const last = await setup(true);
  await assert.rejects(decideStageAdvancement(last.input, last.dependencies), errorCode("INVALID_TRANSITION"));
  assert.equal(value.state.evidenceReads + last.state.evidenceReads, 0);
});

test("concurrent identical requests record once and return the original decision", async () => {
  const value = await setup();
  const results = await Promise.all(Array.from({ length: 10 }, () => decideStageAdvancement(value.input, value.dependencies)));
  assert.equal(results.filter(result => result.created).length, 1);
  for (const result of results) assert.deepEqual(result.decision, results[0].decision);
  assert.equal((await value.memory.getForDecision(value.input.visitorId, value.input.curriculumId) as { revision: number }).revision, 1);
});

for (const condition of ["incomplete", "unavailable"] as const) {
  test(`matching concurrent retry returns the approval after ${condition} evidence`, async () => {
    const value = await setup();
    const delayed = delayEvidence(async () => {
      if (condition === "unavailable") throw new Error("synthetic evidence failure");
      return { complete: false, records: [] };
    });
    const pending = decideStageAdvancement(value.input, { ...value.dependencies, ...delayed });
    await delayed.waiting;
    let original;
    try {
      original = await decideStageAdvancement(value.input, value.dependencies);
    } finally {
      delayed.release();
    }
    const retry = await pending;
    assert.equal(original.created, true);
    assert.equal(retry.created, false);
    assert.deepEqual(retry.decision, original.decision);
    assert.deepEqual(await value.memory.getForDecision(value.input.visitorId, value.input.curriculumId), {
      enrollment: {
        ...value.enrollment, stageId: value.fixture.catalog.stages[1].stageId,
        week: value.fixture.catalog.stages[1].firstWeek
      },
      revision: 1
    });
    assert.deepEqual(await value.memory.getDecision(value.input.visitorId, value.input.curriculumId, value.input.requestId), {
      decision: original.decision, revisionAfter: 1
    });
    assert.equal(value.state.repositoryWrites, 1);
  });
}

test("conflicting actor cannot reuse an approval request after delayed insufficient evidence", async () => {
  const value = await setup();
  const delayed = delayEvidence(async () => ({ complete: false, records: [] }));
  const pending = decideStageAdvancement(value.input, {
    ...value.dependencies, ...delayed,
    authorization: {
      ...value.dependencies.authorization,
      readStaffDirectory: async () => [{ ...value.state.staff, staffId: "pastor-2" }]
    }
  });
  await delayed.waiting;
  let original;
  try {
    original = await decideStageAdvancement(value.input, value.dependencies);
  } finally {
    delayed.release();
  }
  await assert.rejects(pending, errorCode("RETRY_CONFLICT"));
  assert.equal(value.state.repositoryWrites, 1);
  assert.deepEqual(await value.memory.getDecision(value.input.visitorId, value.input.curriculumId, value.input.requestId), {
    decision: original.decision, revisionAfter: 1
  });
});

test("unreadable decision history fails closed after evidence failure", async () => {
  for (const condition of ["incomplete", "unavailable"] as const) {
    const value = await setup();
    value.dependencies.readCompletionEvidence = async () => {
      value.repository.getDecision = async () => { throw new Error("synthetic history failure"); };
      if (condition === "unavailable") throw new Error("synthetic evidence failure");
      return { complete: false, records: [] };
    };
    await assert.rejects(decideStageAdvancement(value.input, value.dependencies), errorCode("UNAVAILABLE"));
    assert.equal(value.state.repositoryWrites, 0);
    assert.deepEqual(await value.memory.get(value.input.visitorId, value.input.curriculumId), value.enrollment);
  }
});

test("historical approval retry preserves subsequent advancement and both decisions", async () => {
  const value = await setup();
  const first = await decideStageAdvancement(value.input, value.dependencies);
  const secondInput = {
    ...value.input, requestId: "decision-2", expectedRevision: 1,
    expectedStageId: value.fixture.catalog.stages[1].stageId,
    proposedStageId: value.fixture.catalog.stages[2].stageId
  };
  const second = await decideStageAdvancement(secondInput, value.dependencies);
  value.dependencies.readCompletionEvidence = async () => { throw new Error("retry must not read evidence"); };
  const retry = await decideStageAdvancement(value.input, value.dependencies);
  assert.equal(retry.created, false);
  assert.deepEqual(retry.decision, first.decision);
  assert.deepEqual(await value.memory.getForDecision(value.input.visitorId, value.input.curriculumId), {
    enrollment: {
      ...value.enrollment, stageId: value.fixture.catalog.stages[2].stageId,
      week: value.fixture.catalog.stages[2].firstWeek
    },
    revision: 2
  });
  assert.deepEqual(await value.memory.getDecision(value.input.visitorId, value.input.curriculumId, value.input.requestId), {
    decision: first.decision, revisionAfter: 1
  });
  assert.deepEqual(await value.memory.getDecision(value.input.visitorId, value.input.curriculumId, secondInput.requestId), {
    decision: second.decision, revisionAfter: 2
  });
  assert.equal(value.state.repositoryWrites, 2);
});

test("concurrent distinct decisions cannot both commit at one revision", async () => {
  const value = await setup();
  const results = await Promise.allSettled([
    decideStageAdvancement(value.input, value.dependencies),
    decideStageAdvancement({ ...value.input, requestId: "decision-2", outcome: "DEFER" }, value.dependencies)
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const failure = results.find(result => result.status === "rejected");
  assert.ok(failure && failure.status === "rejected" && errorCode("STALE_REVISION")(failure.reason));
});

test("stale revisions protect non-advancement decisions too", async () => {
  const value = await setup();
  await decideStageAdvancement({ ...value.input, outcome: "DEFER" }, value.dependencies);
  await assert.rejects(
    decideStageAdvancement({ ...value.input, requestId: "decision-2", outcome: "FURTHER_REVIEW" }, value.dependencies),
    errorCode("STALE_REVISION")
  );
  assert.deepEqual(await value.memory.get(value.input.visitorId, value.input.curriculumId), value.enrollment);
});

test("a decision based on an older snapshot cannot commit after another decision", async () => {
  const value = await setup();
  let release!: () => void;
  let arrived!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { arrived = resolve; });
  const original = value.dependencies.readCompletionEvidence;
  value.dependencies.readCompletionEvidence = async identity => {
    const snapshot = await original(identity);
    arrived();
    await gate;
    return snapshot;
  };
  const pending = decideStageAdvancement(value.input, value.dependencies);
  await waiting;
  try {
    await decideStageAdvancement(
      { ...value.input, requestId: "decision-2", outcome: "DEFER" },
      { ...value.dependencies, readCompletionEvidence: original }
    );
  } finally {
    release();
  }
  await assert.rejects(pending, errorCode("STALE_REVISION"));
  assert.deepEqual(await value.memory.get(value.input.visitorId, value.input.curriculumId), value.enrollment);
});

test("reusing a request with changed intent or actor fails without changing history", async () => {
  const value = await setup();
  const original = await decideStageAdvancement(value.input, value.dependencies);
  for (const changed of [
    { outcome: "DEFER" as const }, { expectedRevision: 1 },
    { expectedStageId: value.fixture.catalog.stages[1].stageId }, { proposedStageId: value.fixture.catalog.stages[2].stageId }
  ]) {
    await assert.rejects(decideStageAdvancement({ ...value.input, ...changed }, value.dependencies), errorCode("RETRY_CONFLICT"));
  }
  value.state.staff.staffId = "pastor-2";
  await assert.rejects(decideStageAdvancement(value.input, value.dependencies), errorCode("RETRY_CONFLICT"));
  const receipt = await value.memory.getDecision(value.input.visitorId, value.input.curriculumId, value.input.requestId);
  assert.deepEqual((receipt as { decision: unknown }).decision, original.decision);
});

test("ambiguous writes require the original decision and consistent enrollment readback", async () => {
  const value = await setup();
  value.repository.recordDecision = async decision => {
    await value.memory.recordDecision(decision);
    throw new Error("synthetic ambiguous commit");
  };
  const result = await decideStageAdvancement(value.input, value.dependencies);
  assert.equal(result.created, false);
  assert.equal(result.decision.outcome, "APPROVE");
  const missing = await setup();
  missing.repository.recordDecision = async () => { throw new Error("synthetic failure before commit"); };
  await assert.rejects(decideStageAdvancement(missing.input, missing.dependencies), errorCode("UNAVAILABLE"));
  const inconsistent = await setup();
  inconsistent.repository.recordDecision = async decision => {
    await inconsistent.memory.recordDecision(decision);
    inconsistent.repository.getForDecision = async () => ({ enrollment: inconsistent.enrollment, revision: 1 });
    return "uncertain";
  };
  await assert.rejects(decideStageAdvancement(inconsistent.input, inconsistent.dependencies), errorCode("UNAVAILABLE"));
  const altered = await setup();
  altered.repository.recordDecision = async decision => {
    await altered.memory.recordDecision(decision);
    altered.repository.getDecision = async () => ({
      decision: {
        ...decision, evidence: decision.evidence.map((item, index) =>
          index === 0 ? { ...item, evidenceRef: "different-evidence" } : item)
      },
      revisionAfter: 1
    });
    return "uncertain";
  };
  await assert.rejects(decideStageAdvancement(altered.input, altered.dependencies), errorCode("UNAVAILABLE"));
});

test("request and evidence are snapshotted before asynchronous commit", async () => {
  const value = await setup();
  const originalRecord = value.repository.recordDecision;
  value.repository.recordDecision = async decision => {
    value.input.proposedStageId = value.fixture.catalog.stages[2].stageId;
    value.state.snapshot = null;
    return originalRecord(decision);
  };
  const result = await decideStageAdvancement(value.input, value.dependencies);
  assert.equal(result.decision.proposedStageId, value.fixture.catalog.stages[1].stageId);
  assert.equal(result.decision.evidence[0].evidenceRef, "evidence-1");
});
