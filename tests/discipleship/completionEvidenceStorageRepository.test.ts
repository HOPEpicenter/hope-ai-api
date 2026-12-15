import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { TableClient } from "@azure/data-tables";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { adaptCreationPathwayCatalog } from "../../src/domain/curriculum/creationPathwayCatalogAdapter";
import { createParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { ParticipantEnrollmentStorageRepository, StageAdvancementStorageRepository } from "../../src/repositories/participantEnrollmentStorageRepository";
import { DiscipleshipCohortStorageRepository } from "../../src/repositories/discipleshipCohortStorageRepository";
import { DiscipleshipMentorAssignmentStorageRepository } from "../../src/repositories/discipleshipMentorAssignmentStorageRepository";
import { createCohort, assignParticipantToCohort, type CohortDependencies } from "../../src/services/discipleship/cohortManagement";
import { assignMentor, type AssignMentorDependencies } from "../../src/services/discipleship/assignMentor";
import { readDigitalDiscipleshipPassport } from "../../src/services/discipleship/readDigitalDiscipleshipPassport";
import { decideStageAdvancement, type DecideStageAdvancementDependencies, type StageAdvancementRequest } from "../../src/services/discipleship/decideStageAdvancement";
import { DiscipleshipCompletionEvidenceStorageRepository, type CompletionEvidenceTable } from "../../src/repositories/discipleshipCompletionEvidenceRepository";
import { verifyModuleCompletion, type VerifyModuleCompletionDependencies, type VerifyModuleCompletionRequest } from "../../src/services/discipleship/verifyModuleCompletion";
import { completionRef, type ModuleIdentity } from "../../src/domain/discipleship/completionEvidence";
import { fixture } from "../curriculum/syntheticCreationPathway";

// Published Azurite development account only. No environment connection strings.
if (process.env.HOPE_ASSIGNMENT_AZURITE_TABLE_PORT !== "11002") throw new Error("LOCAL_AZURITE_REQUIRED");
const connection = [
  "DefaultEndpointsProtocol=http", "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11002/devstoreaccount1"
].join(";");
const tableName = `ModuleEvidence${randomUUID().replace(/-/g, "")}`;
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
    step("TRUSTED_PROVIDER_AND_AUTHORITY");
    const writer = new DiscipleshipCompletionEvidenceStorageRepository(client, catalog);
    const reader = new DiscipleshipCompletionEvidenceStorageRepository(independent, catalog);
    const progress = new StageAdvancementStorageRepository(independent, catalog);
    const identity = { visitorId: id, curriculumId: curriculum, curriculumVersion: catalog.version };
    const request = (week: number, requestId = `verify-${week}`): VerifyModuleCompletionRequest => ({
      ...identity, moduleId: catalog.modules[week - 1].moduleId, week, accessToken, requestId,
      supportingEvidenceRef: `learning-${week}`, attestation: "reviewed_module_completion"
    });
    // Fictional server-owned evidence registry. Neither attendance nor staff
    // task completion is a trusted learning-evidence record.
    const evidence = new Map(catalog.modules.map(m => [`learning-${m.week}`, {
      ...identity, moduleId: m.moduleId, week: m.week, kind: "module_learning_evidence", sourceRef: `learning-${m.week}`, recordedAt: timestamp
    }]));
    let sourceReads = 0, enrollmentReads = 0, protectedReads = 0, writes = 0;
    const countedRepo = {
      readVerified: async (v: typeof identity) => { protectedReads++; return writer.readVerified(v); },
      createIfAbsent: async (v: Parameters<typeof writer.createIfAbsent>[0]) => { writes++; return writer.createIfAbsent(v); },
      readCompletionEvidence: writer.readCompletionEvidence.bind(writer)
    };
    const deps: VerifyModuleCompletionDependencies = { ...common, repository: countedRepo,
      enrollments: { get: async (visitorId, curriculumId) => { enrollmentReads++; return enrollmentReader.get(visitorId, curriculumId); } },
      readSupportingEvidence: async (_identity: ModuleIdentity, ref: string) => { sourceReads++; return evidence.get(ref); }
    };
    const initial = request(1);
    assert.deepEqual(await reader.readCompletionEvidence(identity), { complete: true, records: [] });
    for (const actor of [{ ...pastor, roleLabel: "Staff" }, { ...pastor, status: "inactive" as const }, { ...pastor, entraObjectId: null }]) {
      await assert.rejects(verifyModuleCompletion(initial, { ...deps, authorization: { ...deps.authorization, readStaffDirectory: async () => [actor] } }), /ACCESS_DENIED/);
    }
    await assert.rejects(verifyModuleCompletion({ ...initial, accessToken: "not-a-token" }, deps), /ACCESS_DENIED/);
    assert.deepEqual([sourceReads, enrollmentReads, protectedReads, writes], [0, 0, 0, 0]);
    for (const invalid of [{ ...initial, verifiedByStaffId: "forged" }, { ...initial, verifiedAt: timestamp }, { ...initial, status: "verified" }]) {
      await assert.rejects(verifyModuleCompletion(invalid, deps), /INVALID_INPUT/);
    }
    await assert.rejects(verifyModuleCompletion({ ...initial, moduleId: "wrong-module" }, deps));
    await assert.rejects(verifyModuleCompletion({ ...initial, curriculumVersion: "9.9.9" }, deps));
    await assert.rejects(verifyModuleCompletion({ ...initial, visitorId: "missing-person" }, deps), /ENROLLMENT_UNAVAILABLE/);
    for (const kind of ["attendance", "lesson_participation", "staff_task_completed"]) {
      await assert.rejects(verifyModuleCompletion(initial, { ...deps, readSupportingEvidence: async () => ({ ...evidence.get("learning-1"), kind }) }), /SUPPORTING_EVIDENCE_UNAVAILABLE/);
    }
    await assert.rejects(verifyModuleCompletion(initial, { ...deps, readSupportingEvidence: async () => ({ ...evidence.get("learning-1"), visitorId: "other-person" }) }), /SUPPORTING_EVIDENCE_UNAVAILABLE/);
    await assert.rejects(verifyModuleCompletion(initial, { ...deps, readSupportingEvidence: async () => null }), /SUPPORTING_EVIDENCE_UNAVAILABLE/);
    assert.equal(writes, 0);
    console.log("[PASS] Fresh Pastor authority, active enrollment, exact curriculum identity and actual bound source required");

    step("DURABILITY_AND_RETRY");
    const first = await verifyModuleCompletion(initial, deps);
    assert.equal(first.created, true);
    assert.equal(first.completion.verifiedByStaffId, pastor.staffId);
    assert.equal(first.completion.verifiedAt, timestamp);
    assert.equal(first.completion.supportingEvidence.sourceRef, "learning-1");
    const beforeRetry = sourceReads;
    const retry = await verifyModuleCompletion(initial, { ...deps, repository: reader });
    assert.deepEqual(retry, { created: false, completion: first.completion });
    assert.equal(sourceReads, beforeRetry);
    await assert.rejects(verifyModuleCompletion({ ...initial, requestId: "different-request" }, deps), /COMPLETION_CONFLICT/);
    await assert.rejects(verifyModuleCompletion(request(2, initial.requestId), deps), /RETRY_CONFLICT/);
    assert.deepEqual(await progress.getForDecision(id, curriculum), { enrollment, revision: 0 });
    console.log("[PASS] Restart readback, matching retry, request and module uniqueness, no progress write");

    step("CONCURRENT_AND_AMBIGUOUS_WRITES");
    // Both contenders are forced to reach the transaction before either writes.
    const race = () => {
      let arrivals = 0;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const wrap = (table: TableClient): CompletionEvidenceTable => ({
        listEntities: table.listEntities.bind(table),
        submitTransaction: async (actions, options) => {
          if (++arrivals === 2) release();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try { await Promise.race([gate, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("RACE_TIMEOUT")), 5000); })]);
            return await table.submitTransaction(actions, options);
          } finally { if (timer) clearTimeout(timer); }
        }
      });
      return { a: new DiscipleshipCompletionEvidenceStorageRepository(wrap(client), catalog), b: new DiscipleshipCompletionEvidenceStorageRepository(wrap(independent), catalog), count: () => arrivals };
    };
    const same = race();
    const identical = await Promise.all([verifyModuleCompletion(request(2), { ...deps, repository: same.a }), verifyModuleCompletion(request(2), { ...deps, repository: same.b })]);
    assert.equal(same.count(), 2);
    assert.equal(identical.filter(v => v.created).length, 1);
    assert.deepEqual(identical[0].completion, identical[1].completion);
    const compete = race();
    const conflict = await Promise.allSettled([verifyModuleCompletion(request(3, "competing-a"), { ...deps, repository: compete.a }), verifyModuleCompletion(request(3, "competing-b"), { ...deps, repository: compete.b })]);
    assert.equal(compete.count(), 2);
    assert.equal(conflict.filter(v => v.status === "fulfilled").length, 1);
    assert.equal(conflict.filter(v => v.status === "rejected").length, 1);
    const reuse = race();
    const reused = await Promise.allSettled([verifyModuleCompletion(request(5, "shared-request"), { ...deps, repository: reuse.a }), verifyModuleCompletion(request(6, "shared-request"), { ...deps, repository: reuse.b })]);
    assert.equal(reuse.count(), 2);
    assert.equal(reused.filter(v => v.status === "fulfilled").length, 1);
    assert.equal(reused.filter(v => v.status === "rejected").length, 1);
    // A lost acknowledgement must not cause a second transaction.
    let attempts = 0;
    const lost = new DiscipleshipCompletionEvidenceStorageRepository({ listEntities: client.listEntities.bind(client),
      submitTransaction: async (actions, options) => { attempts++; await client.submitTransaction(actions, options); throw new Error("SYNTHETIC_LOST_ACK"); }
    }, catalog);
    const recovered = await verifyModuleCompletion(request(7), { ...deps, repository: lost });
    assert.equal(recovered.created, false);
    assert.equal(attempts, 1);
    assert.deepEqual((await reader.readVerified(identity)).find(v => v.week === 7), recovered.completion);
    assert.equal((await reader.readVerified(identity)).length, 5);
    const sourceConflict = { ...first.completion, moduleId: catalog.modules[7].moduleId, week: 8,
      evidenceRef: completionRef({ ...identity, moduleId: catalog.modules[7].moduleId, week: 8 }), requestId: "source-reuse-attempt",
      supportingEvidence: { ...first.completion.supportingEvidence, moduleId: catalog.modules[7].moduleId, week: 8 } };
    assert.equal(await writer.createIfAbsent(sourceConflict), "uncertain");
    assert.equal((await reader.readVerified(identity)).length, 5);
    console.log("[PASS] Concurrent matching and competing writes, request reuse rollback and lost acknowledgement recovery");

    step("INTEGRATED_PASSPORT_AND_ADVANCEMENT");
    const readCompletionEvidence = reader.readCompletionEvidence.bind(reader);
    const passportDeps = { ...common, enrollments: enrollmentReader, cohorts: cohortReader, mentors: mentorReader, readCompletionEvidence };
    const passport = () => readDigitalDiscipleshipPassport({ accessToken, visitorId: id }, passportDeps);
    const before = await passport();
    assert.equal(before.totals.COMPLETED, 5);
    assert.equal(before.recordedEnrollmentWeek, 1);
    assert.equal(before.cohortId, cohort.cohortId);
    assert.equal(before.mentorStaffId, mentor.staffId);
    const decisionDeps: DecideStageAdvancementDependencies = { ...common, enrollments: progress, readCompletionEvidence };
    const approval: StageAdvancementRequest = { accessToken, ...identity, requestId: "explicit-stage-approval", expectedRevision: 0,
      expectedStageId: catalog.stages[0].stageId, proposedStageId: catalog.stages[1].stageId, outcome: "APPROVE" };
    await assert.rejects(decideStageAdvancement(approval, decisionDeps), /EVIDENCE_INSUFFICIENT/);
    const firstStage = catalog.modules.filter(m => m.stageId === catalog.stages[0].stageId);
    assert.ok(firstStage.some(m => m.week === 4));
    const priorVerified = await reader.readVerified(identity);
    const completedTotal = priorVerified.length + firstStage.filter(m => !priorVerified.some(v => v.week === m.week)).length;
    for (const m of firstStage) {
      if (!(await reader.readVerified(identity)).some(v => v.week === m.week)) await verifyModuleCompletion(request(m.week), deps);
    }
    assert.deepEqual(await progress.getForDecision(id, curriculum), { enrollment, revision: 0 });
    assert.equal((await passport()).totals.COMPLETED, completedTotal);
    const decision = await decideStageAdvancement(approval, decisionDeps);
    assert.equal(decision.created, true);
    assert.deepEqual(await progress.getDecision(id, curriculum, approval.requestId), { decision: decision.decision, revisionAfter: 1 });
    const after = await passport();
    assert.equal(after.recordedEnrollmentWeek, catalog.stages[1].firstWeek);
    assert.equal(after.recordedEnrollmentStageId, catalog.stages[1].stageId);
    assert.equal(after.totals.COMPLETED, completedTotal);
    assert.deepEqual(await enrollmentReader.get(id, curriculum), { ...enrollment, week: catalog.stages[1].firstWeek, stageId: catalog.stages[1].stageId });
    assert.deepEqual(await cohortReader.getMembership(id, curriculum), membership);
    assert.deepEqual(await mentorReader.get(id, curriculum), assignment);
    assert.deepEqual((await reader.readVerified(identity)).find(v => v.week === 1), first.completion);
    console.log("[PASS] Real Passport and explicit pastoral advancement consume durable evidence; relationships and history preserved");

    step("INCOMPLETE_AND_UNAVAILABLE_READS");
    // Corrupt only the temporary synthetic table. A missing receipt must not
    // silently make the corresponding learning activity outstanding.
    const pk = key("completion", [id, curriculum, catalog.version]);
    await client.deleteEntity(pk, "request-verify-1");
    await assert.rejects(reader.readCompletionEvidence(identity), /COMPLETION_READ_UNAVAILABLE/);
    const unavailable = await passport();
    assert.equal(unavailable.totals.UNAVAILABLE, catalog.modules.length);
    const later: StageAdvancementRequest = { ...approval, requestId: "blocked-later", expectedRevision: 1,
      expectedStageId: catalog.stages[1].stageId, proposedStageId: catalog.stages[2].stageId };
    await assert.rejects(decideStageAdvancement(later, decisionDeps), /EVIDENCE_UNAVAILABLE/);
    assert.equal(await progress.getDecision(id, curriculum, later.requestId), null);
    assert.deepEqual(await progress.getDecision(id, curriculum, approval.requestId), { decision: decision.decision, revisionAfter: 1 });
    // Restore synthetic test fixture then corrupt the provenance; no production repair path.
    const entity = await client.getEntity(pk, "module-1");
    await client.createEntity({ partitionKey: pk, rowKey: "request-verify-1", recordType: "completion-request", schemaVersion: 1, recordJson: entity.recordJson });
    assert.equal((await reader.readVerified(identity)).length, completedTotal);
    await client.updateEntity({ partitionKey: pk, rowKey: "module-1", recordJson: "{}" }, "Merge");
    await assert.rejects(reader.readCompletionEvidence(identity), /COMPLETION_READ_UNAVAILABLE/);
    const absentTable = TableClient.fromConnectionString(connection, `Absent${randomUUID().replace(/-/g, "")}`, { allowInsecureConnection: true });
    await assert.rejects(new DiscipleshipCompletionEvidenceStorageRepository(absentTable, catalog).readCompletionEvidence(identity), /COMPLETION_READ_UNAVAILABLE/);
    console.log("[PASS] Missing receipt, corrupt record and unavailable table fail closed; historical decision retained");
    console.log("DURABLE_COMPLETION_EVIDENCE_AZURITE=PASS");
  } finally { if (tableCreated) await client.deleteTable(); }
}
main().catch(error => {
  const e = error && typeof error === "object" ? error as { name?: unknown; message?: unknown; statusCode?: unknown; details?: { errorCode?: unknown }; stack?: unknown } : {};
  const safe = (v: unknown) => typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(v) ? v : undefined;
  console.error("COMPLETION_EVIDENCE_DIAGNOSTIC=" + JSON.stringify({ phase, name: safe(e.name), message: safe(e.message), status: typeof e.statusCode === "number" ? e.statusCode : undefined,
    serviceCode: safe(e.details?.errorCode), location: typeof e.stack === "string" ? e.stack.match(/(?:completionEvidenceStorageRepository\.test|discipleshipCompletionEvidenceRepository|verifyModuleCompletion|completionEvidence)\.ts:\d+:\d+/)?.[0] : undefined }));
  console.error("DURABLE_COMPLETION_EVIDENCE_AZURITE=FAIL"); process.exitCode = 1;
});
