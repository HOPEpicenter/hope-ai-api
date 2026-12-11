import assert from "node:assert/strict";
import { before, test } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { InMemoryDiscipleshipCohortRepository } from "../../src/repositories/discipleshipCohortRepository";
import {
  readDigitalDiscipleshipPassport, DigitalDiscipleshipPassportError,
  type ReadDigitalDiscipleshipPassportDependencies
} from "../../src/services/discipleship/readDigitalDiscipleshipPassport";
import { passportFixture } from "./digitalDiscipleshipPassport.test";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLIENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUDIENCE = "api://synthetic-passport";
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
  const fixture = passportFixture();
  const pastor: CanonicalStaffIdentity = {
    staffId: "pastor-1", displayName: "Fictional", roleLabel: "Pastor", status: "active",
    createdAt: null, updatedAt: null, lastEventId: null, entraTenantId: TENANT,
    entraObjectId: OBJECT, email: null, phone: null, ministryAreaId: null
  };
  const membership = {
    visitorId: fixture.enrollment.visitorId, curriculumId: fixture.enrollment.curriculumId,
    curriculumVersion: fixture.enrollment.curriculumVersion, cohortId: "cohort-1",
    requestId: "cohort-request", assignedByStaffId: "pastor-1",
    assignedAt: "2026-01-02T03:04:05.000Z", status: "active"
  };
  const mentor = {
    visitorId: fixture.enrollment.visitorId, curriculumId: fixture.enrollment.curriculumId,
    curriculumVersion: fixture.enrollment.curriculumVersion, mentorStaffId: "mentor-1",
    suitabilityEvidenceRef: "suitability-1", requestId: "mentor-request", assignedByStaffId: "pastor-1",
    assignedAt: "2026-01-02T03:04:05.000Z", status: "active"
  };
  const state: {
    staff: CanonicalStaffIdentity[]; enrollment: unknown; membership: unknown; mentor: unknown; snapshot: unknown;
    directoryReads: number; areaReads: number; enrollmentReads: number; cohortReads: number;
    mentorReads: number; evidenceReads: number; evidenceIdentity: unknown;
    enrollmentIdentity: unknown; cohortIdentity: unknown; mentorIdentity: unknown;
  } = {
    staff: [pastor], enrollment: fixture.enrollment, membership, mentor,
    snapshot: { complete: true, records: [fixture.record(1)] },
    directoryReads: 0, areaReads: 0, enrollmentReads: 0, cohortReads: 0,
    mentorReads: 0, evidenceReads: 0, evidenceIdentity: null,
    enrollmentIdentity: null, cohortIdentity: null, mentorIdentity: null
  };
  const dependencies: ReadDigitalDiscipleshipPassportDependencies = {
    verification: {
      tenantId: TENANT, audience: AUDIENCE, requiredPermissions: { scopes: ["staff.access"] },
      allowedClientApplicationIds: [CLIENT]
    },
    authorization: {
      resolveSigningKey: signingKeyResolver,
      readStaffDirectory: async () => { state.directoryReads++; return state.staff; },
      readMinistryAreas: async () => { state.areaReads++; return []; }
    },
    enrollments: {
      async get(visitorId, curriculumId) {
        state.enrollmentReads++; state.enrollmentIdentity = [visitorId, curriculumId]; return state.enrollment;
      }
    },
    cohorts: {
      async getMembership(visitorId, curriculumId) {
        state.cohortReads++; state.cohortIdentity = [visitorId, curriculumId]; return state.membership;
      }
    },
    mentors: {
      async get(visitorId, curriculumId) {
        state.mentorReads++; state.mentorIdentity = [visitorId, curriculumId]; return state.mentor;
      }
    },
    catalog: fixture.catalog,
    readCompletionEvidence: async identity => {
      state.evidenceReads++;
      state.evidenceIdentity = identity;
      return state.snapshot;
    }
  };
  return { fixture, state, dependencies, input: { accessToken, visitorId: "person-1" }, membership, mentor };
}

function errorCode(code: string) {
  return (error: unknown) => error instanceof DigitalDiscipleshipPassportError && error.code === code;
}

test("active Pastor reads a minimal passport without changing any source records", async () => {
  const value = setup();
  const before = structuredClone({
    enrollment: value.state.enrollment, membership: value.state.membership,
    mentor: value.state.mentor, snapshot: value.state.snapshot, staff: value.state.staff,
    verification: value.dependencies.verification
  });
  const passport = await readDigitalDiscipleshipPassport(value.input, value.dependencies);
  assert.equal(passport.cohortId, "cohort-1");
  assert.equal(passport.mentorStaffId, "mentor-1");
  assert.equal(passport.recordedEnrollmentStageId, value.fixture.enrollment.stageId);
  assert.equal(passport.recordedEnrollmentWeek, value.fixture.enrollment.week);
  assert.deepEqual(passport.totals, { COMPLETED: 1, OUTSTANDING: 51, UNVERIFIED: 0, UNAVAILABLE: 0 });
  assert.deepEqual(value.state.evidenceIdentity, {
    visitorId: "person-1", curriculumId: value.fixture.catalog.curriculumId, curriculumVersion: value.fixture.catalog.version
  });
  const identity = ["person-1", value.fixture.catalog.curriculumId];
  assert.deepEqual(value.state.enrollmentIdentity, identity);
  assert.deepEqual(value.state.cohortIdentity, identity);
  assert.deepEqual(value.state.mentorIdentity, identity);
  assert.deepEqual({
    enrollment: value.state.enrollment, membership: value.state.membership,
    mentor: value.state.mentor, snapshot: value.state.snapshot, staff: value.state.staff,
    verification: value.dependencies.verification
  }, before);
  assert.equal(value.state.areaReads, 0);
  assert.doesNotMatch(JSON.stringify(passport), /Fictional|suitability-1|evidence-1|pastor-1/);
});

test("untrusted, inactive, unlinked, leader, mentor and other actors perform zero protected reads", async () => {
  for (const [role, status, token, linked] of [
    ["Pastor", "active", "invalid", true], ["Pastor", "inactive", accessToken, true],
    ["Pastor", "active", accessToken, false], ["Ministry Leader", "active", accessToken, true],
    ["Staff", "active", accessToken, true], ["Administrator", "active", accessToken, true]
  ] as const) {
    const value = setup();
    value.state.staff[0].roleLabel = role;
    value.state.staff[0].status = status;
    if (!linked) value.state.staff[0].entraObjectId = null;
    if (role === "Staff") value.state.staff[0].staffId = "mentor-1";
    await assert.rejects(readDigitalDiscipleshipPassport({ ...value.input, accessToken: token }, value.dependencies), errorCode("ACCESS_DENIED"));
    assert.equal(value.state.areaReads + value.state.enrollmentReads + value.state.cohortReads +
      value.state.mentorReads + value.state.evidenceReads, 0);
  }
});

test("authorization is rechecked on every read", async () => {
  const value = setup();
  await readDigitalDiscipleshipPassport(value.input, value.dependencies);
  const reads = [value.state.enrollmentReads, value.state.cohortReads, value.state.mentorReads, value.state.evidenceReads];
  value.state.staff[0].status = "inactive";
  await assert.rejects(readDigitalDiscipleshipPassport(value.input, value.dependencies), errorCode("ACCESS_DENIED"));
  assert.deepEqual([value.state.enrollmentReads, value.state.cohortReads, value.state.mentorReads, value.state.evidenceReads], reads);
  assert.equal(value.state.directoryReads, 2);
});

test("an assigned cohort leader cannot read a passport", async () => {
  const value = setup();
  const cohorts = new InMemoryDiscipleshipCohortRepository();
  await cohorts.createCohortIfAbsent({
    cohortId: "cohort-1", curriculumId: value.fixture.catalog.curriculumId,
    curriculumVersion: value.fixture.catalog.version, name: "Fictional cohort", startDate: "2026-01-02",
    schedule: { dayOfWeek: 1, localTime: "10:00", timeZone: "UTC" }, status: "active",
    leaderStaffId: "leader-1", requestId: "cohort-create", createdByStaffId: "pastor-1",
    createdAt: "2026-01-02T03:04:05.000Z"
  });
  await cohorts.createMembershipIfAbsent({ ...value.membership, status: "active" });
  const before = await cohorts.getMembership("person-1", value.fixture.catalog.curriculumId);
  value.state.staff[0].staffId = "leader-1";
  value.state.staff[0].roleLabel = "Ministry Leader";
  value.dependencies.cohorts = {
    async getMembership(visitorId, curriculumId) {
      value.state.cohortReads++;
      return cohorts.getMembership(visitorId, curriculumId);
    }
  };
  await assert.rejects(readDigitalDiscipleshipPassport(value.input, value.dependencies), errorCode("ACCESS_DENIED"));
  assert.equal(value.state.areaReads + value.state.enrollmentReads + value.state.cohortReads +
    value.state.mentorReads + value.state.evidenceReads, 0);
  assert.deepEqual(await cohorts.getMembership("person-1", value.fixture.catalog.curriculumId), before);
});

test("cohort and mentor relationships are independently optional", async () => {
  for (const [hasCohort, hasMentor] of [[false, false], [false, true], [true, false], [true, true]]) {
    const value = setup();
    value.state.membership = hasCohort ? value.membership : null;
    value.state.mentor = hasMentor ? value.mentor : null;
    const passport = await readDigitalDiscipleshipPassport(value.input, value.dependencies);
    assert.equal(passport.cohortId, hasCohort ? "cohort-1" : null);
    assert.equal(passport.mentorStaffId, hasMentor ? "mentor-1" : null);
  }
});

test("completed modules do not advance an existing enrollment or alter relationships", async () => {
  const value = setup();
  const enrollment = {
    ...value.fixture.enrollment, week: 23, stageId: value.fixture.catalog.modules[22].stageId
  };
  value.state.enrollment = enrollment;
  value.state.snapshot = {
    complete: true, records: value.fixture.catalog.modules.map(module => value.fixture.record(module.week))
  };
  const before = structuredClone({ enrollment, membership: value.state.membership, mentor: value.state.mentor });
  const passport = await readDigitalDiscipleshipPassport(value.input, value.dependencies);
  assert.equal(passport.totals.COMPLETED, 52);
  assert.equal(passport.recordedEnrollmentWeek, 23);
  assert.equal(passport.recordedEnrollmentStageId, enrollment.stageId);
  assert.deepEqual({ enrollment: value.state.enrollment, membership: value.state.membership, mentor: value.state.mentor }, before);
});

test("missing, inactive, malformed or mismatched enrollment fails before other reads", async () => {
  const value = setup();
  for (const enrollment of [
    null, { ...value.fixture.enrollment, status: "inactive" },
    { ...value.fixture.enrollment, visitorId: "other" },
    { ...value.fixture.enrollment, curriculumId: "other" },
    { ...value.fixture.enrollment, initialStageId: "other" },
    { ...value.fixture.enrollment, stageId: "other" }, { ...value.fixture.enrollment, week: 53 }
  ]) {
    value.state.enrollment = enrollment;
    await assert.rejects(readDigitalDiscipleshipPassport(value.input, value.dependencies), errorCode("ENROLLMENT_UNAVAILABLE"));
  }
  assert.equal(value.state.cohortReads + value.state.mentorReads + value.state.evidenceReads, 0);
});

test("enrollment version mismatch and unvalidated catalogs are rejected", async () => {
  const value = setup();
  value.state.enrollment = { ...value.fixture.enrollment, curriculumVersion: "2.0.0" };
  await assert.rejects(readDigitalDiscipleshipPassport(value.input, value.dependencies), errorCode("CURRICULUM_MISMATCH"));
  value.state.enrollment = value.fixture.enrollment;
  value.dependencies.catalog = structuredClone(value.fixture.catalog);
  await assert.rejects(readDigitalDiscipleshipPassport(value.input, value.dependencies), errorCode("INVALID_CURRICULUM"));
  assert.equal(value.state.cohortReads + value.state.mentorReads + value.state.evidenceReads, 0);
});

test("invalid or cross-enrollment relationships fail instead of appearing absent", async () => {
  for (const field of ["visitorId", "curriculumId", "curriculumVersion"] as const) {
    for (const relationship of ["membership", "mentor"] as const) {
      const value = setup();
      value.state[relationship] = { ...value[relationship], [field]: field === "curriculumVersion" ? "2.0.0" : "other" };
      await assert.rejects(readDigitalDiscipleshipPassport(value.input, value.dependencies), errorCode("RELATIONSHIP_UNAVAILABLE"));
      assert.equal(value.state.evidenceReads, 0);
    }
  }
  const value = setup();
  value.state.membership = undefined;
  await assert.rejects(readDigitalDiscipleshipPassport(value.input, value.dependencies), errorCode("RELATIONSHIP_UNAVAILABLE"));
});

test("repository failures are explicit and evidence failures produce unavailable states", async () => {
  for (const source of ["enrollments", "cohorts", "mentors"] as const) {
    const value = setup();
    const fail = async () => { throw new Error("fictional failure"); };
    if (source === "enrollments") value.dependencies.enrollments = { get: fail };
    if (source === "cohorts") value.dependencies.cohorts = { getMembership: fail };
    if (source === "mentors") value.dependencies.mentors = { get: fail };
    await assert.rejects(readDigitalDiscipleshipPassport(value.input, value.dependencies), errorCode("UNAVAILABLE"));
    assert.equal(value.state.evidenceReads, 0);
  }
  const value = setup();
  value.dependencies.readCompletionEvidence = async () => { throw new Error("fictional failure"); };
  const passport = await readDigitalDiscipleshipPassport(value.input, value.dependencies);
  assert.deepEqual(passport.totals, { COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 0, UNAVAILABLE: 52 });
});

test("enrollment is snapshotted before asynchronous relationship and evidence reads", async () => {
  const value = setup();
  const mutable = { ...value.fixture.enrollment };
  value.state.enrollment = mutable;
  value.dependencies.cohorts.getMembership = async () => {
    mutable.week = 52;
    mutable.stageId = value.fixture.catalog.modules[51].stageId;
    return value.membership;
  };
  const passport = await readDigitalDiscipleshipPassport(value.input, value.dependencies);
  assert.equal(passport.recordedEnrollmentWeek, 1);
  assert.equal(passport.recordedEnrollmentStageId, value.fixture.enrollment.stageId);
});

test("the requested visitor identity is snapshotted before the enrollment read", async () => {
  const value = setup();
  value.dependencies.enrollments.get = async () => {
    value.input.visitorId = "other";
    return value.fixture.enrollment;
  };
  const passport = await readDigitalDiscipleshipPassport(value.input, value.dependencies);
  assert.equal(passport.visitorId, "person-1");
  assert.deepEqual(value.state.evidenceIdentity, {
    visitorId: "person-1", curriculumId: value.fixture.catalog.curriculumId, curriculumVersion: value.fixture.catalog.version
  });
});
