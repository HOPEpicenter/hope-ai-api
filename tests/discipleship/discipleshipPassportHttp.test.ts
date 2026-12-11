import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { before, test } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import { adaptCreationPathwayCatalog } from "../../src/domain/curriculum/creationPathwayCatalogAdapter";
import { createParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import {
  createDiscipleshipPassportHttpHandler,
  type DiscipleshipPassportHttpContext
} from "../../src/functions/_shared/discipleshipPassportHttp";
import { InMemoryDiscipleshipCohortRepository } from "../../src/repositories/discipleshipCohortRepository";
import type { ReadDigitalDiscipleshipPassportDependencies } from "../../src/services/discipleship/readDigitalDiscipleshipPassport";
import { fixture as syntheticSource } from "../curriculum/syntheticCreationPathway";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLIENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUDIENCE = "api://synthetic-passport-http";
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
    ver: "2.0", tid: TENANT, oid: OBJECT, azp: CLIENT, scp: "staff.access", role: "Pastor"
  }).setProtectedHeader({ alg: "RS256", kid: "fictional-key" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(AUDIENCE).setIssuedAt(now).setExpirationTime(now + 3600).sign(keys.privateKey);
});

function setup() {
  const bytes = Buffer.from(JSON.stringify(syntheticSource()));
  const catalog = adaptCreationPathwayCatalog(bytes, createHash("sha256").update(bytes).digest("hex")).catalog;
  const enrollment = createParticipantEnrollment({
    visitorId: "person-1", requestId: "enrollment-1", enrolledByStaffId: "pastor-1",
    enrolledAt: "2026-01-02T03:04:05.000Z", participationAgreed: true, catalog
  });
  const staff: CanonicalStaffIdentity = {
    staffId: "pastor-1", displayName: "Fictional Pastor", roleLabel: "Pastor", status: "active",
    createdAt: null, updatedAt: null, lastEventId: null, entraTenantId: TENANT,
    entraObjectId: OBJECT, email: null, phone: null, ministryAreaId: null
  };
  const record = {
    visitorId: enrollment.visitorId, curriculumId: enrollment.curriculumId,
    curriculumVersion: enrollment.curriculumVersion, moduleId: catalog.modules[0].moduleId,
    week: 1, status: "verified", evidenceRef: "sensitive-evidence-reference",
    verifiedByStaffId: "pastor-1", verifiedAt: "2026-01-02T03:04:05.000Z"
  };
  const membership = {
    visitorId: enrollment.visitorId, curriculumId: enrollment.curriculumId,
    curriculumVersion: enrollment.curriculumVersion, cohortId: "cohort-1",
    requestId: "cohort-request", assignedByStaffId: "pastor-1",
    assignedAt: "2026-01-02T03:04:05.000Z", status: "active"
  };
  const mentor = {
    visitorId: enrollment.visitorId, curriculumId: enrollment.curriculumId,
    curriculumVersion: enrollment.curriculumVersion, mentorStaffId: "mentor-1",
    suitabilityEvidenceRef: "sensitive-suitability-reference", requestId: "mentor-request",
    assignedByStaffId: "pastor-1", assignedAt: "2026-01-02T03:04:05.000Z", status: "active"
  };
  const state: {
    staff: CanonicalStaffIdentity[]; enrollment: unknown; membership: unknown; mentor: unknown; snapshot: unknown;
    enrollmentIdentity: unknown; evidenceIdentity: unknown;
    directoryReads: number; areaReads: number; enrollmentReads: number; cohortReads: number;
    mentorReads: number; evidenceReads: number;
  } = {
    staff: [staff], enrollment, membership, mentor, snapshot: { complete: true, records: [record] },
    enrollmentIdentity: null, evidenceIdentity: null,
    directoryReads: 0, areaReads: 0, enrollmentReads: 0, cohortReads: 0, mentorReads: 0, evidenceReads: 0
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
      async getMembership() { state.cohortReads++; return state.membership; }
    },
    mentors: {
      async get() { state.mentorReads++; return state.mentor; }
    },
    catalog,
    readCompletionEvidence: async identity => {
      state.evidenceReads++;
      state.evidenceIdentity = identity;
      return state.snapshot;
    }
  };
  const request = {
    method: "GET", headers: { authorization: `Bearer ${accessToken}` },
    params: { visitorId: "person-1" }
  };
  async function send(
    feature: unknown = "true",
    input: Parameters<ReturnType<typeof createDiscipleshipPassportHttpHandler>>[1] = request
  ) {
    const context: DiscipleshipPassportHttpContext = {};
    await createDiscipleshipPassportHttpHandler({ feature, dependencies })(context, input);
    assert.ok(context.res);
    return context.res;
  }
  const protectedReads = () => state.areaReads + state.enrollmentReads + state.cohortReads +
    state.mentorReads + state.evidenceReads;
  return { catalog, enrollment, record, membership, mentor, state, dependencies, request, send, protectedReads };
}

function passportBody(body: unknown) {
  assert.ok(body && typeof body === "object" && "passport" in body);
  const passport = body.passport;
  assert.ok(passport && typeof passport === "object" && "totals" in passport && "stages" in passport);
  return passport;
}

function firstStageModules(body: unknown) {
  const passport = passportBody(body);
  assert.ok(Array.isArray(passport.stages));
  const firstStage: unknown = passport.stages[0];
  assert.ok(firstStage && typeof firstStage === "object" && "modules" in firstStage);
  assert.ok(Array.isArray(firstStage.modules));
  return firstStage.modules;
}

test("missing and disabled configuration returns not found before authentication or protected reads", async () => {
  for (const feature of [undefined, "", "  ", "false", " FALSE "]) {
    const value = setup();
    const context: DiscipleshipPassportHttpContext = {};
    await createDiscipleshipPassportHttpHandler({ feature, dependencies: value.dependencies })(context, value.request);
    assert.equal(context.res?.status, 404);
    assert.deepEqual(context.res?.body, { ok: false, error: "not_found" });
    assert.equal(value.state.directoryReads + value.protectedReads(), 0);
  }
  const context: DiscipleshipPassportHttpContext = {};
  await createDiscipleshipPassportHttpHandler()(context, setup().request);
  assert.equal(context.res?.status, 404);
});

test("malformed feature configuration fails closed without reads", async () => {
  for (const feature of [null, true, false, 1, "1", "yes", "true,false", {}]) {
    const value = setup();
    const response = await value.send(feature);
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { ok: false, error: "unavailable" });
    assert.equal(value.state.directoryReads + value.protectedReads(), 0);
  }
});

test("only GET with an unambiguous bounded bearer token reaches authentication", async () => {
  const value = setup();
  assert.equal((await value.send("true", { ...value.request, method: "POST" })).status, 405);
  for (const headers of [
    { authorization: "" }, { authorization: "Bearer invalid" }, { authorization: `Bearer ${"a".repeat(16401)}.b.c` },
    { authorization: `Bearer ${accessToken}, Bearer ${accessToken}` },
    { authorization: `Bearer ${accessToken}`, Authorization: `Bearer ${accessToken}` }
  ]) {
    assert.equal((await value.send("true", { ...value.request, headers })).status, 401);
  }
  const context: DiscipleshipPassportHttpContext = {};
  await createDiscipleshipPassportHttpHandler({ feature: "true", dependencies: value.dependencies })(
    context, { ...value.request, rawHeaders: ["authorization", `Bearer ${accessToken}`, "Authorization", `Bearer ${accessToken}`] }
  );
  assert.equal(context.res?.status, 401);
  assert.equal(value.state.directoryReads + value.protectedReads(), 0);
});

test("untrusted, inactive and non-Pastor actors cannot cause ministry-area or protected reads", async () => {
  for (const actor of [
    { role: "Pastor", status: "active", token: "a.b.c", staffId: "pastor-1" },
    { role: "Pastor", status: "inactive", token: accessToken, staffId: "pastor-1" },
    { role: "Administrator", status: "active", token: accessToken, staffId: "admin-1" },
    { role: "Ministry Leader", status: "active", token: accessToken, staffId: "leader-1" },
    { role: "Staff", status: "active", token: accessToken, staffId: "mentor-1" }
  ] as const) {
    const value = setup();
    value.state.staff[0].roleLabel = actor.role;
    value.state.staff[0].status = actor.status;
    value.state.staff[0].staffId = actor.staffId;
    const response = await value.send("true", {
      ...value.request, headers: { authorization: `Bearer ${actor.token}`, "x-role": "Pastor" }
    });
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { ok: false, error: "unauthorized" });
    assert.equal(value.protectedReads(), 0);
  }
});

test("assigned cohort leaders and mentors receive no additional access", async () => {
  const value = setup();
  const cohorts = new InMemoryDiscipleshipCohortRepository();
  await cohorts.createCohortIfAbsent({
    cohortId: "cohort-1", curriculumId: value.catalog.curriculumId, curriculumVersion: value.catalog.version,
    name: "Fictional cohort", startDate: "2026-01-02",
    schedule: { dayOfWeek: 1, localTime: "10:00", timeZone: "UTC" }, status: "active",
    leaderStaffId: "leader-1", requestId: "cohort-create", createdByStaffId: "pastor-1",
    createdAt: "2026-01-02T03:04:05.000Z"
  });
  await cohorts.createMembershipIfAbsent({ ...value.membership, status: "active" });
  value.dependencies.cohorts.getMembership = async (visitorId, curriculumId) => {
    value.state.cohortReads++;
    return cohorts.getMembership(visitorId, curriculumId);
  };
  value.state.staff[0].staffId = "leader-1";
  value.state.staff[0].roleLabel = "Ministry Leader";
  assert.equal((await value.send()).status, 403);
  assert.equal(value.protectedReads(), 0);

  value.state.staff[0].staffId = "mentor-1";
  value.state.staff[0].roleLabel = "Staff";
  assert.equal((await value.send()).status, 403);
  assert.equal(value.protectedReads(), 0);
});

test("active Pastor access is freshly verified and exposes only the minimal Passport projection", async () => {
  const value = setup();
  const staffWithPrivateNote = { ...value.state.staff[0], privateNote: "private-pastoral-note" };
  value.state.staff[0] = staffWithPrivateNote;
  value.state.enrollment = { ...value.enrollment, privateNote: "private-pastoral-note", credential: "private-credential" };
  const response = await value.send(" TRUE ");
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  const passport = passportBody(response.body);
  assert.deepEqual(passport.totals, { COMPLETED: 1, OUTSTANDING: 51, UNVERIFIED: 0, UNAVAILABLE: 0 });
  assert.equal(firstStageModules(response.body)[0].evidenceState, "COMPLETED");
  assert.equal(firstStageModules(response.body)[1].evidenceState, "OUTSTANDING");
  assert.ok("visitorId" in passport && "curriculumVersion" in passport);
  assert.equal(passport.visitorId, "person-1");
  assert.equal(passport.curriculumVersion, value.catalog.version);
  assert.deepEqual(value.state.enrollmentIdentity, ["person-1", value.catalog.curriculumId]);
  assert.deepEqual(value.state.evidenceIdentity, {
    visitorId: "person-1", curriculumId: value.catalog.curriculumId, curriculumVersion: value.catalog.version
  });
  assert.equal(value.state.areaReads, 0);
  assert.doesNotMatch(JSON.stringify(response.body), /Fictional|sensitive-evidence-reference|sensitive-suitability-reference|pastor-1|fictional\.zip|private-pastoral-note|private-credential|Bearer/);
  assert.doesNotMatch(JSON.stringify(response.body), /"evidenceRef"|"verifiedByStaffId"|"privateNote"|"credential"|"sourceReferences"|"title"/);
  assert.equal(JSON.stringify(response.body).includes(accessToken), false);
  value.state.staff[0].status = "inactive";
  const reads = value.protectedReads();
  assert.equal((await value.send()).status, 403);
  assert.equal(value.state.directoryReads, 2);
  assert.equal(value.protectedReads(), reads);
});

test("invalid identity and mismatched enrollment identity or version fail before relationship and evidence reads", async () => {
  for (const field of ["visitorId", "curriculumId", "curriculumVersion"] as const) {
    const value = setup();
    value.state.enrollment = { ...value.enrollment, [field]: "other" };
    const response = await value.send();
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { ok: false, error: "unavailable" });
    assert.equal(value.state.cohortReads + value.state.mentorReads + value.state.evidenceReads, 0);
  }
  const value = setup();
  const response = await value.send("true", { ...value.request, params: { visitorId: "" } });
  assert.equal(response.status, 400);
  assert.equal(value.state.directoryReads, 1);
  assert.equal(value.protectedReads(), 0);
});

test("foreign evidence identity or curriculum version remains unverified", async () => {
  for (const field of ["visitorId", "curriculumId", "curriculumVersion"] as const) {
    const value = setup();
    value.state.snapshot = { complete: true, records: [{ ...value.record, [field]: "other" }] };
    const response = await value.send();
    assert.equal(response.status, 200);
    assert.deepEqual(passportBody(response.body).totals, {
      COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 52, UNAVAILABLE: 0
    });
  }
});

test("incomplete evidence is unverified and an unavailable evidence source remains unavailable", async () => {
  const value = setup();
  value.state.snapshot = { complete: false, records: [value.record] };
  const incomplete = await value.send();
  assert.deepEqual(passportBody(incomplete.body).totals, {
    COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 52, UNAVAILABLE: 0
  });
  assert.equal(firstStageModules(incomplete.body)[0].evidenceState, "UNVERIFIED");
  value.dependencies.readCompletionEvidence = async () => { throw new Error("sensitive source failure"); };
  const unavailable = await value.send();
  assert.equal(unavailable.status, 200);
  assert.deepEqual(passportBody(unavailable.body).totals, {
    COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 0, UNAVAILABLE: 52
  });
  assert.equal(firstStageModules(unavailable.body)[0].evidenceState, "UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(unavailable.body), /sensitive source failure/);
});

test("provider failures are reported safely without raw errors", async () => {
  for (const source of ["directory", "enrollments", "cohorts", "mentors"] as const) {
    const value = setup();
    const fail = async () => { throw new Error("sensitive internal failure"); };
    if (source === "directory") value.dependencies.authorization.readStaffDirectory = fail;
    if (source === "enrollments") value.dependencies.enrollments.get = fail;
    if (source === "cohorts") value.dependencies.cohorts.getMembership = fail;
    if (source === "mentors") value.dependencies.mentors.get = fail;
    const response = await value.send();
    assert.equal(response.status, source === "directory" ? 403 : 503);
    assert.doesNotMatch(JSON.stringify(response.body), /sensitive internal failure/);
    assert.equal(value.state.evidenceReads, 0);
  }
});

test("enabled configuration without injected providers fails unavailable", async () => {
  const value = setup();
  const context: DiscipleshipPassportHttpContext = {};
  await createDiscipleshipPassportHttpHandler({ feature: "true" })(context, value.request);
  assert.equal(context.res?.status, 503);
  assert.deepEqual(context.res?.body, { ok: false, error: "unavailable" });
});
