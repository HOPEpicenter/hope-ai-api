import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { TableClient } from "@azure/data-tables";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { adaptCreationPathwayCatalog } from "../../src/domain/curriculum/creationPathwayCatalogAdapter";
import { createParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { ParticipantEnrollmentStorageRepository, StageAdvancementStorageRepository, type StageAdvancementTable } from "../../src/repositories/participantEnrollmentStorageRepository";
import { DiscipleshipCohortStorageRepository } from "../../src/repositories/discipleshipCohortStorageRepository";
import { DiscipleshipMentorAssignmentStorageRepository } from "../../src/repositories/discipleshipMentorAssignmentStorageRepository";
import { createCohort, assignParticipantToCohort, type CohortDependencies } from "../../src/services/discipleship/cohortManagement";
import { assignMentor, type AssignMentorDependencies } from "../../src/services/discipleship/assignMentor";
import { readDigitalDiscipleshipPassport } from "../../src/services/discipleship/readDigitalDiscipleshipPassport";
import { decideStageAdvancement, StageAdvancementError, type DecideStageAdvancementDependencies, type StageAdvancementRequest } from "../../src/services/discipleship/decideStageAdvancement";
import type { PastoralDecisionOutcome } from "../../src/domain/discipleship/stageAdvancement";
import { fixture } from "../curriculum/syntheticCreationPathway";

// Published Azurite development account only. No environment connection strings.
if (process.env.HOPE_ASSIGNMENT_AZURITE_TABLE_PORT !== "11002") throw new Error("LOCAL_AZURITE_REQUIRED");
const connection = [
  "DefaultEndpointsProtocol=http", "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11002/devstoreaccount1"
].join(";");
const tableName = `StageDecisions${randomUUID().replace(/-/g, "")}`;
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
    step("REVISION_ZERO_AND_EVIDENCE");
    const writer = new StageAdvancementStorageRepository(client, catalog);
    const reader = new StageAdvancementStorageRepository(independent, catalog);
    assert.deepEqual(await reader.getForDecision(id, curriculum), { enrollment, revision: 0 });
    assert.equal(await reader.getDecision(id, curriculum, "missing"), null);
    assert.equal(await reader.getForDecision("missing-person", curriculum), null);
    const records = catalog.modules.map(module => ({
      visitorId: id, curriculumId: curriculum, curriculumVersion: catalog.version,
      moduleId: module.moduleId, week: module.week, status: "verified", evidenceRef: `fictional-evidence-${module.week}`,
      verifiedByStaffId: pastor.staffId, verifiedAt: timestamp
    }));
    const complete = async () => ({ complete: true, records });
    const deps: DecideStageAdvancementDependencies = { ...common, enrollments: writer, readCompletionEvidence: complete };
    const readerDeps: DecideStageAdvancementDependencies = { ...deps, enrollments: reader };
    const request = (requestId: string, revision: number, stage: number, outcome: PastoralDecisionOutcome = "APPROVE"): StageAdvancementRequest => ({
      accessToken, visitorId: id, curriculumId: curriculum, curriculumVersion: catalog.version,
      requestId, expectedRevision: revision, expectedStageId: catalog.stages[stage].stageId,
      proposedStageId: catalog.stages[stage + 1].stageId, outcome
    });
    const approve = request("approval-1", 2, 0);
    const incomplete = request("incomplete", 0, 0);
    await assert.rejects(decideStageAdvancement(incomplete, { ...deps, readCompletionEvidence: async () => ({ complete: true, records: [] }) }), /EVIDENCE_INSUFFICIENT/);
    await assert.rejects(decideStageAdvancement(incomplete, { ...deps, readCompletionEvidence: async () => { throw new Error("FICTIONAL_UNAVAILABLE"); } }), /EVIDENCE_UNAVAILABLE/);
    assert.equal(await reader.getDecision(id, curriculum, incomplete.requestId), null);
    assert.deepEqual(await reader.getForDecision(id, curriculum), { enrollment, revision: 0 });
    const defer = request("defer-1", 0, 0, "DEFER");
    const deferred = await decideStageAdvancement(defer, deps);
    assert.equal(deferred.created, true);
    assert.deepEqual(await reader.getDecision(id, curriculum, defer.requestId), { decision: deferred.decision, revisionAfter: 1 });
    const further = request("review-1", 1, 0, "FURTHER_REVIEW");
    const reviewed = await decideStageAdvancement(further, { ...readerDeps, readCompletionEvidence: async () => { throw new Error("FICTIONAL_UNAVAILABLE"); } });
    assert.equal(reviewed.created, true);
    assert.ok(reviewed.decision.evidence.every(item => item.state === "UNAVAILABLE"));
    assert.deepEqual(await reader.getForDecision(id, curriculum), { enrollment, revision: 2 });
    assert.deepEqual(await writer.getDecision(id, curriculum, further.requestId), { decision: reviewed.decision, revisionAfter: 2 });
    console.log("[PASS] Legacy revision zero, evidence gates, defer and further review preserve progress");

    // Two clients must both reach the transaction with the same captured revision.
    // A timeout fails the test instead of hanging if one unexpectedly never arrives.
    const raceClients = () => {
      let count = 0;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const wrap = (table: TableClient): StageAdvancementTable => ({
        createEntity: table.createEntity.bind(table), getEntity: table.getEntity.bind(table),
        submitTransaction: async (actions, options) => {
          count++;
          if (count === 2) release();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([gate, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("RACE_BARRIER_TIMEOUT")), 5000); })]);
            return await table.submitTransaction(actions, options);
          } finally { if (timer) clearTimeout(timer); }
        }
      });
      return { a: new StageAdvancementStorageRepository(wrap(client), catalog),
        b: new StageAdvancementStorageRepository(wrap(independent), catalog), count: () => count };
    };
    step("IDENTICAL_CONCURRENT_APPROVAL");
    const same = raceClients();
    const approvals = await Promise.all([
      decideStageAdvancement(approve, { ...deps, enrollments: same.a }),
      decideStageAdvancement(approve, { ...deps, enrollments: same.b })
    ]);
    assert.equal(same.count(), 2);
    assert.equal(approvals.filter(result => result.created).length, 1);
    assert.deepEqual(approvals[0].decision, approvals[1].decision);
    const stageTwo = { ...enrollment, stageId: catalog.stages[1].stageId, week: catalog.stages[1].firstWeek };
    assert.deepEqual(await reader.getForDecision(id, curriculum), { enrollment: stageTwo, revision: 3 });
    const approvalReceipt = await reader.getDecision(id, curriculum, approve.requestId);
    assert.deepEqual(approvalReceipt, { decision: approvals[0].decision, revisionAfter: 3 });
    const approvalEntity = await client.getEntity(key("enrollment", [id, curriculum]), `decision-${approve.requestId}`);
    assert.deepEqual(await reader.get(id, curriculum), stageTwo);
    assert.equal(await enrollmentRepo.createIfAbsent(enrollment), "exists");
    assert.deepEqual(await enrollmentReader.get(id, curriculum), stageTwo);
    await assert.rejects(decideStageAdvancement({ ...approve, outcome: "DEFER" }, readerDeps), /RETRY_CONFLICT/);
    console.log("[PASS] Simultaneous identical approvals commit once, matching receipt returned; enrollment retry preserves progress");

    step("COMPETING_CONCURRENT_DECISIONS");
    const competing = raceClients();
    const r1 = request("competing-defer", 3, 1, "DEFER"), r2 = request("competing-review", 3, 1, "FURTHER_REVIEW");
    const results = await Promise.allSettled([
      decideStageAdvancement(r1, { ...deps, enrollments: competing.a }),
      decideStageAdvancement(r2, { ...deps, enrollments: competing.b })
    ]);
    assert.equal(competing.count(), 2);
    assert.equal(results.filter(x => x.status === "fulfilled" && x.value.created).length, 1);
    const loser = results.findIndex(x => x.status === "rejected");
    assert.ok(loser >= 0);
    const rejected = results[loser];
    assert.ok(rejected.status === "rejected" && rejected.reason instanceof StageAdvancementError && rejected.reason.code === "STALE_REVISION");
    assert.equal(await reader.getDecision(id, curriculum, [r1, r2][loser].requestId), null);
    assert.ok(await reader.getDecision(id, curriculum, [r1, r2][1 - loser].requestId));
    assert.deepEqual(await reader.getForDecision(id, curriculum), { enrollment: stageTwo, revision: 4 });
    console.log("[PASS] Different competing decisions cannot both commit; losing receipt absent and revision increments once");

    step("LOST_ACKNOWLEDGEMENT");
    let submits = 0;
    const lostAck = new StageAdvancementStorageRepository({
      createEntity: client.createEntity.bind(client), getEntity: client.getEntity.bind(client),
      submitTransaction: async (actions, options) => {
        submits++; await client.submitTransaction(actions, options); throw new Error("SYNTHETIC_LOST_ACK");
      }
    }, catalog);
    const approveTwo = request("approval-2", 4, 1);
    const recovered = await decideStageAdvancement(approveTwo, { ...deps, enrollments: lostAck });
    assert.equal(recovered.created, false);
    assert.equal(submits, 1);
    assert.deepEqual(await reader.getDecision(id, curriculum, approveTwo.requestId), { decision: recovered.decision, revisionAfter: 5 });
    const stageThree = { ...enrollment, stageId: catalog.stages[2].stageId, week: catalog.stages[2].firstWeek };
    assert.deepEqual(await reader.getForDecision(id, curriculum), { enrollment: stageThree, revision: 5 });
    assert.deepEqual(await decideStageAdvancement(approve, readerDeps), { created: false, decision: approvals[0].decision });
    assert.deepEqual(await decideStageAdvancement(defer, readerDeps), { created: false, decision: deferred.decision });
    assert.deepEqual(await client.getEntity(key("enrollment", [id, curriculum]), `decision-${approve.requestId}`), approvalEntity);
    console.log("[PASS] Lost acknowledgement recovered once, older receipts remain unchanged, later progress preserved");

    step("ETAG_ROLLBACK");
    const partition = key("enrollment", [id, curriculum]);
    let attempts = 0;
    const conflict = new StageAdvancementStorageRepository({
      createEntity: client.createEntity.bind(client), getEntity: client.getEntity.bind(client),
      submitTransaction: async (actions, options) => {
        attempts++;
        // Change ETag without changing semantic enrollment or revision; emulator only.
        const before = await client.getEntity(partition, "enrollment");
        await new Promise(resolve => setTimeout(resolve, 30));
        await client.updateEntity({ partitionKey: partition, rowKey: "enrollment", revision: 5 }, "Merge", { etag: before.etag });
        const after = await client.getEntity(partition, "enrollment");
        assert.notEqual(after.etag, before.etag);
        return client.submitTransaction(actions, options);
      }
    }, catalog);
    const rollback = request("etag-conflict", 5, 2);
    await assert.rejects(decideStageAdvancement(rollback, { ...deps, enrollments: conflict }), /STALE_REVISION/);
    assert.equal(attempts, 1);
    assert.equal(await reader.getDecision(id, curriculum, rollback.requestId), null);
    assert.deepEqual(await reader.getForDecision(id, curriculum), { enrollment: stageThree, revision: 5 });
    console.log("[PASS] Real conditional ETag conflict rolls back the receipt create and enrollment update");

    step("PASSPORT_AND_RELATIONSHIPS");
    const passport = await readDigitalDiscipleshipPassport({ accessToken, visitorId: id }, {
      ...common, enrollments: reader, cohorts: cohortReader, mentors: mentorReader, readCompletionEvidence: complete
    });
    assert.equal(passport.recordedEnrollmentStageId, stageThree.stageId);
    assert.equal(passport.recordedEnrollmentWeek, stageThree.week);
    assert.equal(passport.cohortId, cohort.cohortId);
    assert.equal(passport.mentorStaffId, mentor.staffId);
    assert.deepEqual(passport.totals, { COMPLETED: 52, OUTSTANDING: 0, UNVERIFIED: 0, UNAVAILABLE: 0 });
    assert.doesNotMatch(JSON.stringify(passport), /fictional-evidence-|synthetic-approval/);
    assert.deepEqual(await cohortReader.getCohort(cohort.cohortId), cohort);
    assert.deepEqual(await cohortReader.getMembership(id, curriculum), membership);
    assert.deepEqual(await mentorReader.get(id, curriculum), assignment);
    assert.deepEqual(await enrollmentReader.get(id, curriculum), stageThree);
    await assert.rejects(decideStageAdvancement({ ...rollback, accessToken: "invalid" }, deps), /ACCESS_DENIED/);
    console.log("[PASS] Actual Passport reflects committed advancement, agreements and separate relationships unchanged");

    step("MALFORMED_AND_UNAVAILABLE");
    const noStorage = new StageAdvancementStorageRepository({
      createEntity: async () => { throw new Error("UNEXPECTED_WRITE"); },
      getEntity: async () => { throw { statusCode: 404, details: { errorCode: "TableNotFound" } }; },
      submitTransaction: async () => { throw new Error("UNEXPECTED_TRANSACTION"); }
    }, catalog);
    await assert.rejects(noStorage.getDecision(id, curriculum, "missing"), /DECISION_READ_UNAVAILABLE/);
    await assert.rejects(noStorage.getForDecision(id, curriculum), /ENROLLMENT_READ_UNAVAILABLE/);
    await assert.rejects(writer.recordDecision({ ...recovered.decision, evidence: [] }), /INVALID_STAGE_DECISION/);
    // Corrupt only the temporary emulator rows after all successful acceptance checks.
    await client.updateEntity({ partitionKey: partition, rowKey: `decision-${approve.requestId}`, revisionAfter: 999 }, "Merge");
    await assert.rejects(reader.getDecision(id, curriculum, approve.requestId), /INVALID_STORED_DECISION/);
    await assert.rejects(decideStageAdvancement(approve, readerDeps), /UNAVAILABLE/);
    await client.updateEntity({ partitionKey: partition, rowKey: `decision-${approve.requestId}`, revisionAfter: 3, decisionJson: JSON.stringify({ ...approvals[0].decision, visitorId: "wrong-person" }) }, "Merge");
    await assert.rejects(reader.getDecision(id, curriculum, approve.requestId), /INVALID_STORED_DECISION/);
    await client.updateEntity({ partitionKey: partition, rowKey: "enrollment", revision: 4 }, "Merge");
    await assert.rejects(reader.getDecision(id, curriculum, approveTwo.requestId), /INCONSISTENT_DECISION_RECEIPT/);
    console.log("[PASS] Malformed decisions, corrupted receipts, inconsistent heads and unavailable storage fail closed");
    console.log("DURABLE_STAGE_ADVANCEMENT_AZURITE=PASS");
  } finally {
    if (tableCreated) await client.deleteTable();
  }
}
main().catch(error => {
  const e = error && typeof error === "object" ? error as { name?: unknown; message?: unknown; statusCode?: unknown; details?: { errorCode?: unknown }; stack?: unknown } : {};
  const safe = (v: unknown) => typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(v) ? v : undefined;
  console.error("STAGE_DECISION_DIAGNOSTIC=" + JSON.stringify({ phase, name: safe(e.name), message: safe(e.message), status: typeof e.statusCode === "number" ? e.statusCode : undefined,
    serviceCode: safe(e.details?.errorCode), location: typeof e.stack === "string" ? e.stack.match(/(?:stageAdvancementStorageRepository\.test|participantEnrollmentStorageRepository|decideStageAdvancement)\.ts:\d+:\d+/)?.[0] : undefined }));
  console.error("DURABLE_STAGE_ADVANCEMENT_AZURITE=FAIL");
  process.exitCode = 1;
});
