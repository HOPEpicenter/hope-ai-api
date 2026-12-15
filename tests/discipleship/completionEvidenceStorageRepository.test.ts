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
import { verifyModuleCompletion, correctModuleCompletion, type CorrectModuleCompletionRequest, type VerifyModuleCompletionDependencies, type VerifyModuleCompletionRequest } from "../../src/services/discipleship/verifyModuleCompletion";
import { completionRef, type ModuleIdentity } from "../../src/domain/discipleship/completionEvidence";
import { fixture } from "../curriculum/syntheticCreationPathway";
import { createTrustedDiscipleshipProviders } from "../../src/services/discipleship/createTrustedDiscipleshipProviders";
import { createDiscipleshipComposition } from "../../src/services/discipleship/createDiscipleshipComposition";
import { createDisconnectedDiscipleshipRuntime } from "../../src/services/discipleship/createDisconnectedDiscipleshipRuntime";
import { createDiscipleshipPassportHttpHandler, type DiscipleshipPassportHttpContext } from "../../src/functions/_shared/discipleshipPassportHttp";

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
      readVerified: writer.readVerified.bind(writer),
      readHistory: async (v: typeof identity) => { protectedReads++; return writer.readHistory(v); },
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
    assert.deepEqual(await progress.getForDecision(id, curriculum), { enrollment, revision: 1 });
    console.log("[PASS] Restart readback, matching retry, request and module uniqueness, shared revision and no stage change");

    step("CONCURRENT_AND_AMBIGUOUS_WRITES");
    // Both contenders are forced to reach the transaction before either writes.
    const race = () => {
      let arrivals = 0;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const wrap = (table: TableClient): CompletionEvidenceTable => ({
        listEntities: table.listEntities.bind(table),
        getEntity: table.getEntity.bind(table), createEntity: table.createEntity.bind(table),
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
      getEntity: client.getEntity.bind(client), createEntity: client.createEntity.bind(client),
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
    const approval: StageAdvancementRequest = { accessToken, ...identity, requestId: "explicit-stage-approval", expectedRevision: 5,
      expectedStageId: catalog.stages[0].stageId, proposedStageId: catalog.stages[1].stageId, outcome: "APPROVE" };
    await assert.rejects(decideStageAdvancement(approval, decisionDeps), /EVIDENCE_INSUFFICIENT/);
    const firstStage = catalog.modules.filter(m => m.stageId === catalog.stages[0].stageId);
    assert.ok(firstStage.some(m => m.week === 4));
    const priorVerified = await reader.readVerified(identity);
    let completedTotal = priorVerified.length + firstStage.filter(m => !priorVerified.some(v => v.week === m.week)).length;
    for (const m of firstStage) {
      if (!(await reader.readVerified(identity)).some(v => v.week === m.week)) await verifyModuleCompletion(request(m.week), deps);
    }
    assert.deepEqual(await progress.getForDecision(id, curriculum), { enrollment, revision: completedTotal });
    assert.equal((await passport()).totals.COMPLETED, completedTotal);
    await assert.rejects(decideStageAdvancement(approval, decisionDeps), /STALE_REVISION/);
    // Force a real transaction interleaving after the stage decision has read
    // its head and evaluated evidence. A new completion changes the ETag and
    // must roll back the entire stale stage approval, including its receipt.
    const delayed = new StageAdvancementStorageRepository({
      getEntity: independent.getEntity.bind(independent), createEntity: independent.createEntity.bind(independent),
      submitTransaction: async (actions, options) => {
        await verifyModuleCompletion(request(52), deps);
        return independent.submitTransaction(actions, options);
      }
    }, catalog);
    const raceApproval = { ...approval, requestId: "stale-after-evidence-change", expectedRevision: completedTotal };
    await assert.rejects(decideStageAdvancement(raceApproval, { ...decisionDeps, enrollments: delayed }), /STALE_REVISION/);
    assert.equal(await progress.getDecision(id, curriculum, raceApproval.requestId), null);
    completedTotal++;
    assert.deepEqual(await progress.getForDecision(id, curriculum), { enrollment, revision: completedTotal });
    step("CORRECTION_WINS_APPROVAL_RACE");
    let revision = completedTotal;
    const currentRevision = async () => { const h = await progress.getForDecision(id,curriculum); assert.ok(h); return h.revision; };
    const correctionDeps = { ...common, repository: writer };
    const withdrawal = (week:number, evidenceRef:string, requestId:string, expectedRevision:number): CorrectModuleCompletionRequest => ({
      ...identity, moduleId: catalog.modules[week-1].moduleId, week, accessToken, action:"withdraw", requestId,
      targetEvidenceRef:evidenceRef, replacementEvidenceRef:null, reason:"verification_error", expectedRevision
    });
    const originalFour = (await reader.readVerified(identity)).find(v=>v.week===4)!;
    assert.ok(originalFour);
    const withdrawFour=withdrawal(4,originalFour.evidenceRef,"withdraw-four",revision);
    for(const actor of [{...pastor,roleLabel:"Staff"},{...pastor,status:"inactive" as const},{...pastor,entraObjectId:null}]) {
      let called=false;
      await assert.rejects(correctModuleCompletion(withdrawFour,{...correctionDeps,authorization:{...common.authorization,readStaffDirectory:async()=>[actor]},repository:{correct:async v=>{called=true;return writer.correct(v);}}}),/ACCESS_DENIED/);
      assert.equal(called,false);
    }
    const withdrawThenApprove=new StageAdvancementStorageRepository({getEntity:independent.getEntity.bind(independent),createEntity:independent.createEntity.bind(independent),
      submitTransaction:async (actions,options)=>{ const w=await correctModuleCompletion(withdrawFour,correctionDeps);assert.equal(w.created,true);return independent.submitTransaction(actions,options); }},catalog);
    const staleApproval={...approval,requestId:"stale-after-withdrawal",expectedRevision:revision};
    await assert.rejects(decideStageAdvancement(staleApproval,{...decisionDeps,enrollments:withdrawThenApprove}),/STALE_REVISION/);
    assert.equal(await progress.getDecision(id,curriculum,staleApproval.requestId),null);
    assert.equal(await currentRevision(),++revision);
    assert.equal((await passport()).totals.COMPLETED,completedTotal-1);
    assert.deepEqual((await reader.readHistory(identity)).pendingReviewRefs,[]);
    assert.deepEqual(await verifyModuleCompletion(request(4),deps),{created:false,completion:originalFour});
    const replacementRequest=(week:number,name:string):VerifyModuleCompletionRequest=>({...request(week,name),supportingEvidenceRef:name+"-source"});
    const reverify=async (week:number,name:string)=>{const r=replacementRequest(week,name); evidence.set(r.supportingEvidenceRef,{...evidence.get(`learning-${week}`)!,sourceRef:r.supportingEvidenceRef}); return verifyModuleCompletion(r,deps);};
    const replacementFour=await reverify(4,"replace-four");
    assert.notEqual(replacementFour.completion.evidenceRef,originalFour.evidenceRef);
    assert.equal(await currentRevision(),++revision);
    assert.equal((await passport()).totals.COMPLETED,completedTotal);
    assert.deepEqual((await correctModuleCompletion(withdrawFour,correctionDeps)).correction,(await reader.readHistory(identity)).corrections.find(c=>c.requestId===withdrawFour.requestId));
    console.log("[PASS] Correction commits before approval; real ETag rollback; original and replacement identities preserved");

    step("APPROVAL_WINS_CORRECTION_RACE");
    const freshApproval = { ...approval, expectedRevision: revision };
    const withdrawOne=withdrawal(1,first.completion.evidenceRef,"withdraw-one",revision);
    const approveThenWithdraw=new DiscipleshipCompletionEvidenceStorageRepository({listEntities:client.listEntities.bind(client),getEntity:client.getEntity.bind(client),createEntity:client.createEntity.bind(client),
      submitTransaction:async(actions,options)=>{const d=await decideStageAdvancement(freshApproval,decisionDeps);assert.equal(d.created,true);return client.submitTransaction(actions,options);}},catalog);
    await assert.rejects(correctModuleCompletion(withdrawOne,{...correctionDeps,repository:approveThenWithdraw}),/STALE_REVISION/);
    const decision=await decideStageAdvancement(freshApproval,decisionDeps);
    assert.equal(decision.created,false);
    const originalApprovalRevision=++revision;
    assert.equal(await currentRevision(),revision);
    assert.ok(!(await reader.readHistory(identity)).corrections.some(c=>c.requestId===withdrawOne.requestId));
    assert.deepEqual(await progress.getDecision(id,curriculum,approval.requestId),{decision:decision.decision,revisionAfter:originalApprovalRevision});
    const after = await passport();
    assert.equal(after.recordedEnrollmentWeek, catalog.stages[1].firstWeek);
    assert.equal(after.recordedEnrollmentStageId, catalog.stages[1].stageId);
    assert.equal(after.totals.COMPLETED, completedTotal);
    assert.deepEqual(await enrollmentReader.get(id, curriculum), { ...enrollment, week: catalog.stages[1].firstWeek, stageId: catalog.stages[1].stageId });
    assert.deepEqual(await cohortReader.getMembership(id, curriculum), membership);
    assert.deepEqual(await mentorReader.get(id, curriculum), assignment);
    assert.deepEqual((await reader.readVerified(identity)).find(v => v.week === 1), first.completion);
    console.log("[PASS] Real Passport and explicit pastoral advancement consume durable evidence; relationships and history preserved");

    step("HISTORICAL_REVIEW_AND_REPLACEMENT");
    const retryWithdrawal={...withdrawOne,expectedRevision:revision};
    let correctionAttempts=0;
    const lostCorrection=new DiscipleshipCompletionEvidenceStorageRepository({listEntities:client.listEntities.bind(client),getEntity:client.getEntity.bind(client),createEntity:client.createEntity.bind(client),
      submitTransaction:async(actions,options)=>{correctionAttempts++;await client.submitTransaction(actions,options);throw new Error("SYNTHETIC_LOST_CORRECTION_ACK");}},catalog);
    const withdrawn=await correctModuleCompletion(retryWithdrawal,{...correctionDeps,repository:lostCorrection});
    assert.equal(withdrawn.created,false);assert.equal(correctionAttempts,1);assert.equal(await currentRevision(),++revision);
    assert.deepEqual(withdrawn.correction.affectedDecisionIds,[approval.requestId]);
    assert.deepEqual((await reader.readHistory(identity)).pendingReviewRefs,[first.completion.evidenceRef]);
    assert.equal((await passport()).totals.COMPLETED,completedTotal-1);
    assert.equal((await passport()).recordedEnrollmentStageId,catalog.stages[1].stageId);
    assert.deepEqual(await verifyModuleCompletion(initial,deps),{created:false,completion:first.completion});
    await assert.rejects(correctModuleCompletion({...retryWithdrawal,reason:"incorrect_module"},correctionDeps),/RETRY_CONFLICT/);
    await assert.rejects(correctModuleCompletion({...retryWithdrawal,requestId:"duplicate-withdrawal",expectedRevision:revision},correctionDeps),/CORRECTION_CONFLICT/);
    const resolveReview=(ref:string):CorrectModuleCompletionRequest=>({...retryWithdrawal,action:"resolve",requestId:"resolve-one",expectedRevision:revision,replacementEvidenceRef:ref,reason:"replacement_reviewed"});
    await assert.rejects(correctModuleCompletion(resolveReview("missing-replacement"),correctionDeps),/REVIEW_REQUIRES_VERIFIED_REPLACEMENT/);
    await assert.rejects(verifyModuleCompletion({...initial,requestId:"reuse-withdrawn-source"},deps),/COMPLETION_CONFLICT/);
    const replacementOne=await reverify(1,"replace-one");
    assert.notEqual(replacementOne.completion.evidenceRef,first.completion.evidenceRef);assert.equal(await currentRevision(),++revision);
    assert.deepEqual((await reader.readHistory(identity)).pendingReviewRefs,[first.completion.evidenceRef]);
    const secondStage=catalog.modules.filter(m=>m.stageId===catalog.stages[1].stageId);
    for(const m of secondStage) if(!(await reader.readVerified(identity)).some(v=>v.week===m.week)){await verifyModuleCompletion(request(m.week),deps);completedTotal++;revision++;}
    const secondApproval:StageAdvancementRequest={...approval,requestId:"second-stage-approval",expectedRevision:revision,expectedStageId:catalog.stages[1].stageId,proposedStageId:catalog.stages[2].stageId};
    await assert.rejects(decideStageAdvancement(secondApproval,decisionDeps),/PASTORAL_REVIEW_REQUIRED/);
    assert.equal(await progress.getDecision(id,curriculum,secondApproval.requestId),null);
    const resolutionIntent=resolveReview(replacementOne.completion.evidenceRef);
    const resolution=await correctModuleCompletion(resolutionIntent,correctionDeps);
    assert.equal(resolution.created,true);assert.equal(await currentRevision(),++revision);
    assert.deepEqual((await reader.readHistory(identity)).pendingReviewRefs,[]);
    assert.deepEqual(await correctModuleCompletion(resolutionIntent,correctionDeps),{created:false,correction:resolution.correction});
    const laterApproval=await decideStageAdvancement({...secondApproval,expectedRevision:revision},decisionDeps);
    assert.equal(laterApproval.created,true);assert.equal(await currentRevision(),++revision);
    assert.deepEqual(await progress.getDecision(id,curriculum,approval.requestId),{decision:decision.decision,revisionAfter:originalApprovalRevision});
    assert.deepEqual(await cohortReader.getMembership(id,curriculum),membership);assert.deepEqual(await mentorReader.get(id,curriculum),assignment);
    assert.deepEqual((await reader.readHistory(identity)).records.find(v=>v.evidenceRef===first.completion.evidenceRef),first.completion);
    // A later withdrawal of the replacement must reopen pastoral review rather
    // than pretending the historical approval used the replacement directly.
    const repeat=await correctModuleCompletion(withdrawal(1,replacementOne.completion.evidenceRef,"withdraw-replacement",revision),correctionDeps);
    assert.deepEqual(repeat.correction.affectedDecisionIds,[approval.requestId]);assert.equal(await currentRevision(),++revision);completedTotal--;
    assert.deepEqual((await reader.readHistory(identity)).pendingReviewRefs,[replacementOne.completion.evidenceRef]);
    console.log("[PASS] Approval commits first; stale correction rolls back; lost acknowledgement; explicit review gate and historical replacement lineage preserved");
    const lastModule=(await reader.readVerified(identity)).find(v=>v.week===52)!;
    assert.ok(lastModule);
    const concurrentCorrection=race();
    const correctionRace=await Promise.allSettled([
      correctModuleCompletion(withdrawal(52,lastModule.evidenceRef,"competing-withdraw-a",revision),{...correctionDeps,repository:concurrentCorrection.a}),
      correctModuleCompletion(withdrawal(52,lastModule.evidenceRef,"competing-withdraw-b",revision),{...correctionDeps,repository:concurrentCorrection.b})]);
    assert.equal(concurrentCorrection.count(),2);
    assert.equal(correctionRace.filter(x=>x.status==="fulfilled").length,1);
    assert.equal(await currentRevision(),++revision);completedTotal--;
    assert.equal((await reader.readHistory(identity)).corrections.filter(c=>c.targetEvidenceRef===lastModule.evidenceRef).length,1);
    console.log("[PASS] Concurrent competing withdrawals commit once");

    step("DISCONNECTED_COMPOSED_MINISTRY_WORKFLOW");
    const composedId = "synthetic-composed-person";
    const composedIdentity = { ...identity, visitorId: composedId };
    let actor = pastor, tableCalls = 0, visitorCalls = 0, learningCalls = 0, failEvidenceRead = false;
    const composedTable = new Proxy(makeClient(), { get(target, property) {
      const member = Reflect.get(target, property, target);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        if (["createEntity", "getEntity", "listEntities", "submitTransaction"].includes(String(property))) tableCalls++;
        if (failEvidenceRead && property === "listEntities") throw new Error("SYNTHETIC_READ_FAILURE");
        return Reflect.apply(member, target, args);
      };
    } });
    const composedConfig = { ...common, table: composedTable,
      authorization: { ...common.authorization, readStaffDirectory: async () => [actor, leader, mentor] },
      visitors: { async getById(visitorId: string) { visitorCalls++; return visitorId === composedId ? { visitorId, name: "Fictional", createdAt: "", updatedAt: "" } : null; } },
      readMentorSuitability: mentorDeps.readMentorSuitability,
      readSupportingEvidence: async (_identity: ModuleIdentity, ref: string) => {
        learningCalls++;
        const match = /^composed-learning-(\d+)(?:-replacement)?$/.exec(ref);
        if (!match) return undefined;
        const m = catalog.modules[Number(match[1])-1];
        return m ? { ...composedIdentity, moduleId: m.moduleId, week: m.week, kind: "module_learning_evidence", sourceRef: ref, recordedAt: timestamp } : undefined;
      }
    };
    const composed = createDiscipleshipComposition(composedConfig);
    assert.throws(() => createDiscipleshipComposition({ ...composedConfig, catalog: structuredClone(catalog) }));
    assert.throws(() => createDiscipleshipComposition({ ...composedConfig, table: {} as CompletionEvidenceTable }), /DISCIPLESHIP_COMPOSITION_INVALID/);
    assert.equal(tableCalls + visitorCalls + learningCalls, 0);
    const enrollInput = { accessToken, visitorId: composedId, requestId: "composed-enroll", participationAgreed: true };
    const stateInput = { accessToken, visitorId: composedId };
    const composedRequest = (week: number, replacement = false): VerifyModuleCompletionRequest => ({ ...composedIdentity, accessToken,
      moduleId: catalog.modules[week-1].moduleId, week, requestId: `composed-verify-${week}${replacement ? "-replacement" : ""}`,
      supportingEvidenceRef: `composed-learning-${week}${replacement ? "-replacement" : ""}`, attestation: "reviewed_module_completion" });
    for (const denied of [{ ...pastor, status: "inactive" as const }, { ...pastor, roleLabel: "Staff" }, { ...pastor, entraObjectId: null }]) {
      actor = denied;
      await assert.rejects(composed.enroll(enrollInput), /ACCESS_DENIED/);
      await assert.rejects(composed.readPastoralState(stateInput), /ACCESS_DENIED/);
      await assert.rejects(composed.verifyCompletion(composedRequest(1)), /ACCESS_DENIED/);
      assert.equal(tableCalls + visitorCalls + learningCalls, 0);
    }
    actor = pastor;
    assert.equal((await composed.enroll(enrollInput)).created, true);
    assert.equal((await composed.enroll(enrollInput)).created, false);
    const composedCohort = await composed.createCohort({ ...cohortInput, cohortId: "composed-cohort", requestId: "composed-cohort-create" });
    assert.equal(composedCohort.created, true);
    assert.equal((await composed.assignCohort({ ...memberInput, visitorId: composedId, cohortId: composedCohort.cohort.cohortId, requestId: "composed-membership" })).created, true);
    assert.equal((await composed.assignMentor({ ...mentorInput, visitorId: composedId, requestId: "composed-mentor" })).created, true);
    const state = () => composed.readPastoralState(stateInput);
    let current = await state();
    assert.equal(current.enrollmentRevision, 0);
    assert.equal(current.pastoralReviewRequired, false);
    assert.equal(current.passport.cohortId, "composed-cohort");
    assert.equal(current.passport.mentorStaffId, mentor.staffId);
    assert.equal(current.passport.totals.COMPLETED, 0);
    assert.deepEqual(Object.keys(current).sort(), ["enrollmentRevision", "passport", "pastoralReviewRequired"]);
    await assert.rejects(composed.verifyCompletion({ ...composedRequest(1), curriculumVersion: "99.0.0" }));
    await assert.rejects(composed.verifyCompletion({ ...composedRequest(1), supportingEvidenceRef: "attendance-only" }), /SUPPORTING_EVIDENCE_UNAVAILABLE/);
    const firstStageModules = catalog.modules.filter(m => m.stageId === catalog.stages[0].stageId);
    const firstComposed = await composed.verifyCompletion(composedRequest(1));
    assert.equal(firstComposed.created, true);
    for (const m of firstStageModules.slice(1)) assert.equal((await composed.verifyCompletion(composedRequest(m.week))).created, true);
    current = await state();
    assert.equal(current.enrollmentRevision, firstStageModules.length);
    assert.equal(current.passport.recordedEnrollmentStageId, catalog.stages[0].stageId);
    assert.deepEqual(await composed.readPassport(stateInput), current.passport);
    const advanceInput: StageAdvancementRequest = { ...approval, ...composedIdentity, requestId: "composed-approval", expectedRevision: current.enrollmentRevision };
    const advanced = await composed.decideAdvancement(advanceInput);
    assert.equal(advanced.created, true);
    current = await state();
    assert.equal(current.passport.recordedEnrollmentStageId, catalog.stages[1].stageId);
    const correction: CorrectModuleCompletionRequest = { ...withdrawal(1, firstComposed.completion.evidenceRef, "composed-withdraw", current.enrollmentRevision), ...composedIdentity };
    const withdrawnComposed = await composed.correctCompletion(correction);
    assert.equal(withdrawnComposed.created, true);
    assert.deepEqual(withdrawnComposed.correction.affectedDecisionIds, [advanceInput.requestId]);
    current = await state();
    assert.equal(current.pastoralReviewRequired, true);
    assert.equal(current.passport.totals.COMPLETED, firstStageModules.length - 1);
    assert.equal(current.passport.recordedEnrollmentStageId, catalog.stages[1].stageId);
    assert.deepEqual(await composed.decideAdvancement(advanceInput), { created: false, decision: advanced.decision });
    const replacementComposed = await composed.verifyCompletion(composedRequest(1, true));
    assert.notEqual(replacementComposed.completion.evidenceRef, firstComposed.completion.evidenceRef);
    for (const m of catalog.modules.filter(m => m.stageId === catalog.stages[1].stageId)) await composed.verifyCompletion(composedRequest(m.week));
    current = await state();
    assert.equal(current.pastoralReviewRequired, true);
    const nextApproval: StageAdvancementRequest = { ...advanceInput, requestId: "composed-next-approval", expectedRevision: current.enrollmentRevision,
      expectedStageId: catalog.stages[1].stageId, proposedStageId: catalog.stages[2].stageId };
    await assert.rejects(composed.decideAdvancement(nextApproval), /PASTORAL_REVIEW_REQUIRED/);
    const resolutionComposed = await composed.correctCompletion({ ...correction, action: "resolve", requestId: "composed-resolution",
      expectedRevision: current.enrollmentRevision, reason: "replacement_reviewed", replacementEvidenceRef: replacementComposed.completion.evidenceRef });
    assert.equal(resolutionComposed.created, true);
    current = await state();
    assert.equal(current.pastoralReviewRequired, false);
    assert.equal((await composed.decideAdvancement({ ...nextApproval, expectedRevision: current.enrollmentRevision })).created, true);
    current = await state();
    assert.equal(current.passport.recordedEnrollmentStageId, catalog.stages[2].stageId);
    assert.equal(current.passport.cohortId, "composed-cohort");
    assert.equal(current.passport.mentorStaffId, mentor.staffId);
    assert.deepEqual(await composed.verifyCompletion(composedRequest(1)), { created: false, completion: firstComposed.completion });
    assert.deepEqual(await composed.correctCompletion(correction), { created: false, correction: withdrawnComposed.correction });
    const restarted = createDiscipleshipComposition({ ...composedConfig, table: makeClient() });
    assert.deepEqual(await restarted.readPastoralState(stateInput), current);
    failEvidenceRead = true;
    await assert.rejects(state(), /PASTORAL_STATE_UNAVAILABLE/);
    failEvidenceRead = false;
    assert.deepEqual(await state(), current);
    console.log("[PASS] One composed backend, canonical enrollment through advancement, correction, replacement, review resolution and restart; fresh Pastor authorization and unavailable state fail closed");
    console.log("DISCIPLESHIP_COMPOSITION_AZURITE=PASS");

    step("DISCONNECTED_DURABLE_PROVIDERS");
    const providerId="synthetic-provider-person", providerId2="synthetic-provider-person-2";
    const providerId3="synthetic-provider-person-3", providerId4="synthetic-provider-person-4", providerId5="synthetic-provider-person-5", providerId6="synthetic-provider-person-6", providerId7="synthetic-provider-person-7";
    const providerVisitors=[providerId,providerId2,providerId3,providerId4,providerId5,providerId6,providerId7];
    const providerIdentity={...identity,visitorId:providerId};
    let catalogBytes:Uint8Array=bytes;
    let catalogReads=0, catalogUnavailable=false;
    let loseApprovalAck=true, loseLearningAck=true;
    let beforeProviderCommit:(()=>Promise<void>)|undefined;
    let beforeMentorCommit:(()=>Promise<void>)|undefined;
    let beforeMentorGuard:(()=>Promise<void>)|undefined;
    let failMentorWrite=false;
    let failMentorRelease=false, loseMentorAssignmentAck=false, loseMentorReleaseAck=false, failGuardDelete=false;
    let beforeMentorDecision:(()=>Promise<void>)|undefined;
    const providerTable=new Proxy(makeClient(),{get(target,property){
      const member=Reflect.get(target,property,target);
      if(typeof member!=="function")return member;
      if(property==="createEntity")return async (entity:{partitionKey:string;rowKey:string}&Record<string,unknown>)=>{
        const result=await target.createEntity(entity);
        if(entity.recordType==="learning-review"&&loseLearningAck){loseLearningAck=false;throw new Error("SYNTHETIC_LOST_ACK");}
        return result;
      };
      if(property==="deleteEntity")return async (...args:Parameters<TableClient["deleteEntity"]>)=>{
        if(args[1]==="guard") {
          assert.ok(typeof args[2]?.etag==="string"&&args[2].etag&&args[2].etag!=="*");
          if(failGuardDelete)throw new Error("SYNTHETIC_INTERRUPTED_GUARD_DELETE");
        }
        return target.deleteEntity(...args);
      };
      if(property==="submitTransaction")return async (actions:Parameters<TableClient["submitTransaction"]>[0])=>{
        const list=[...actions];
        if(list.some(a=>a[0]==="create"&&(a[1] as {recordType?:unknown}).recordType==="module-completion")&&beforeProviderCommit){const fn=beforeProviderCommit;beforeProviderCommit=undefined;await fn();}
        const contains=(kind:string)=>list.some(a=>a[0]==="create"&&(a[1] as {recordType?:unknown}).recordType===kind);
        if(contains("mentor-provider-guard")&&beforeMentorGuard){const fn=beforeMentorGuard;beforeMentorGuard=undefined;await fn();}
        if(contains("mentor-assignment")&&failMentorWrite)throw new Error("SYNTHETIC_UNCERTAIN_WRITE");
        if(contains("mentor-assignment")&&beforeMentorCommit){const fn=beforeMentorCommit;beforeMentorCommit=undefined;await fn();}
        if(contains("mentor-suitability-decision")&&beforeMentorDecision){const fn=beforeMentorDecision;beforeMentorDecision=undefined;await fn();}
        if(contains("mentor-provider-terminal")&&failMentorRelease)throw new Error("SYNTHETIC_UNCERTAIN_RELEASE");
        const result=await target.submitTransaction(list);
        if(contains("mentor-suitability-decision")&&loseApprovalAck){loseApprovalAck=false;throw new Error("SYNTHETIC_LOST_ACK");}
        if(contains("mentor-assignment")&&loseMentorAssignmentAck){loseMentorAssignmentAck=false;throw new Error("SYNTHETIC_LOST_ASSIGNMENT_ACK");}
        if(contains("mentor-provider-terminal")&&loseMentorReleaseAck){loseMentorReleaseAck=false;throw new Error("SYNTHETIC_LOST_RELEASE_ACK");}
        return result;
      };
      return member.bind(target);
    }});
    const alternateMentor={...mentor,staffId:"synthetic-alternate-mentor"};
    const uncertainMentor={...mentor,staffId:"synthetic-uncertain-mentor"};
    const decisionMentor={...mentor,staffId:"synthetic-decision-mentor"};
    const legacyMentor={...mentor,staffId:"synthetic-legacy-mentor"};
    const providerConfig={...common,table:providerTable,readCatalogBytes:async()=>{catalogReads++;if(catalogUnavailable)throw new Error("SYNTHETIC_SOURCE_UNAVAILABLE");return catalogBytes;},
      trustedSha256:createHash("sha256").update(bytes).digest("hex"),ownerStaffIds:[pastor.staffId],
      authorization:{...common.authorization,readStaffDirectory:async()=>[actor,leader,mentor,alternateMentor,uncertainMentor,decisionMentor,legacyMentor]},
      visitors:{async getById(visitorId:string){return providerVisitors.includes(visitorId)?{visitorId,name:"Fictional",createdAt:"",updatedAt:""}:null;}}};
    const providers=await createTrustedDiscipleshipProviders(providerConfig);
    const activationRequest={accessToken,requestId:"provider-activate",decision:"approved_for_operational_use" as const,curriculumId:catalog.curriculumId,curriculumVersion:catalog.version,sourceSha256:providerConfig.trustedSha256};
    const runtimeConfig={feature:"true",readFeature:"true",writeFeature:"true",providers};
    const runtime=createDisconnectedDiscipleshipRuntime(runtimeConfig);
    const passportInput={accessToken,visitorId:providerId};
    const enrollmentInput={accessToken,visitorId:providerId,requestId:`enroll-${providerId}`,participationAgreed:true};
    const readRecoveryInput={accessToken,mentorStaffId:mentor.staffId};
    const approveInput={...readRecoveryInput,requestId:"runtime-gated-approval",basis:"pastor_reviewed_suitability" as const};
    const httpRead=async(boundary:typeof runtime=runtime,feature:unknown="true",token=accessToken)=>{
      const context:DiscipleshipPassportHttpContext={};
      await createDiscipleshipPassportHttpHandler({feature,runtime:boundary})(context,{method:"GET",headers:{authorization:`Bearer ${token}`},params:{visitorId:providerId}});
      assert.ok(context.res);return context.res;
    };
    step("DISCONNECTED_RUNTIME_GATES");
    const readsBeforeGates=catalogReads;
    for(const disabled of [createDisconnectedDiscipleshipRuntime(),createDisconnectedDiscipleshipRuntime({providers}),
      createDisconnectedDiscipleshipRuntime({...runtimeConfig,feature:"false"}),
      createDisconnectedDiscipleshipRuntime({...runtimeConfig,readFeature:undefined,writeFeature:undefined})]) {
      await assert.rejects(disabled.readPassport(passportInput),/DISABLED/);
      await assert.rejects(disabled.enroll(enrollmentInput),/DISABLED/);
      await assert.rejects(disabled.inspectMentorRecovery(readRecoveryInput),/DISABLED/);
      await assert.rejects(disabled.approveMentor(approveInput),/DISABLED/);
      assert.equal((await httpRead(disabled)).status,404);
    }
    const readOnly=createDisconnectedDiscipleshipRuntime({...runtimeConfig,writeFeature:"false"});
    const writeOnly=createDisconnectedDiscipleshipRuntime({...runtimeConfig,readFeature:"false"});
    await assert.rejects(readOnly.enroll(enrollmentInput),/DISABLED/);
    await assert.rejects(writeOnly.readPassport(passportInput),/DISABLED/);
    for(const malformed of [createDisconnectedDiscipleshipRuntime({...runtimeConfig,feature:true}),
      createDisconnectedDiscipleshipRuntime({...runtimeConfig,writeFeature:"yes"}),
      createDisconnectedDiscipleshipRuntime({...runtimeConfig,readFeature:null}),
      createDisconnectedDiscipleshipRuntime({...runtimeConfig,providers:undefined})]) {
      await assert.rejects(malformed.readPassport(passportInput),/UNAVAILABLE/);
      await assert.rejects(malformed.enroll(enrollmentInput),/UNAVAILABLE/);
      assert.equal((await httpRead(malformed)).status,503);
    }
    assert.equal((await httpRead(runtime,"false")).status,404);
    assert.equal(catalogReads,readsBeforeGates);
    await assert.rejects(runtime.readPassport(passportInput),/ACTIVATION_REQUIRED/);
    await assert.rejects(runtime.enroll(enrollmentInput),/ACTIVATION_REQUIRED/);
    await assert.rejects(runtime.approveMentor(approveInput),/ACTIVATION_REQUIRED/);
    assert.equal((await httpRead()).status,503);
    assert.equal(await enrollmentReader.get(providerId,curriculum),null);
    assert.equal("approveCurriculum" in runtime,false);
    assert.equal("compose" in runtime,false);
    await assert.rejects(providers.compose(accessToken),/ACTIVATION_REQUIRED/);
    console.log("[PASS] Default-off read and write controls, invalid configuration and missing activation deny operations without enrollment writes");
    const nonOwner=await createTrustedDiscipleshipProviders({...providerConfig,ownerStaffIds:[leader.staffId]});
    await assert.rejects(nonOwner.approveCurriculum(activationRequest),/ACCESS_DENIED/);
    actor={...pastor,status:"inactive"};await assert.rejects(providers.approveCurriculum(activationRequest),/ACCESS_DENIED/);actor=pastor;
    await assert.rejects(providers.approveCurriculum({...activationRequest,sourceSha256:"0".repeat(64)}),/ACTIVATION_INVALID/);
    await assert.rejects(providers.approveCurriculum({...activationRequest,decision:"editorial_approved" as typeof activationRequest.decision}),/ACTIVATION_INVALID/);
    assert.equal((await providers.approveCurriculum(activationRequest)).created,true);
    assert.equal((await providers.approveCurriculum(activationRequest)).created,false);
    await assert.rejects(providers.approveCurriculum({...activationRequest,requestId:"other-activation"}),/PROVIDER_WRITE_UNCONFIRMED/);
    catalogBytes=Buffer.from("changed");await assert.rejects(providers.compose(accessToken));catalogBytes=bytes;
    const durable=runtime;
    for(const visitorId of providerVisitors)await durable.enroll({accessToken,visitorId,requestId:`enroll-${visitorId}`,participationAgreed:true});
    const runtimeCohort=await durable.createCohort({...cohortInput,cohortId:"runtime-cohort",requestId:"runtime-cohort-create"});
    assert.equal(runtimeCohort.created,true);
    assert.equal((await durable.assignCohort({...memberInput,visitorId:providerId,cohortId:runtimeCohort.cohort.cohortId,requestId:"runtime-membership"})).created,true);
    const providerState=()=>durable.readPastoralState({accessToken,visitorId:providerId});
    assert.equal((await providerState()).passport.cohortId,"runtime-cohort");
    const review=(week:number,requestId:string)=>({...providerIdentity,moduleId:catalog.modules[week-1].moduleId,week,accessToken,requestId,basis:"pastor_observed_learning" as const,observation:"Fictional participant demonstrated the module's central truth."});
    const verificationFor=(r:ReturnType<typeof review>,ref:string,requestId:string):VerifyModuleCompletionRequest=>({...providerIdentity,moduleId:r.moduleId,week:r.week,accessToken,requestId,supportingEvidenceRef:ref,attestation:"reviewed_module_completion"});
    const review1=review(1,"learning-review-one");
    await assert.rejects(runtime.recordLearningReview({...review1,basis:"attendance" as typeof review1.basis}));
    await assert.rejects(runtime.recordLearningReview({...review1,reviewer:pastor.staffId} as typeof review1));
    actor={...pastor,roleLabel:"Staff"};await assert.rejects(runtime.recordLearningReview(review1),/ACCESS_DENIED/);actor=pastor;
    await assert.rejects(durable.verifyCompletion(verificationFor(review1,"caller-invented-source","bad-verification")),/SUPPORTING_EVIDENCE_UNAVAILABLE/);
    const saved1=await runtime.recordLearningReview(review1);assert.equal(saved1.created,false); // recovered lost acknowledgement
    assert.deepEqual(await runtime.recordLearningReview(review1),{created:false,sourceRef:saved1.sourceRef});
    await assert.rejects(runtime.recordLearningReview({...review1,observation:"A different fictional observation."}),/PROVIDER_WRITE_UNCONFIRMED/);
    await assert.rejects(runtime.recordLearningReview({...review(2,review1.requestId)}),/PROVIDER_WRITE_UNCONFIRMED/);
    const withdrawRequest={...providerIdentity,moduleId:review1.moduleId,week:1,accessToken,sourceRef:saved1.sourceRef,requestId:"withdraw-unused-one",expectedRevision:0};
    beforeProviderCommit=async()=>{assert.equal((await runtime.withdrawUnusedLearningReview(withdrawRequest)).created,true);};
    await assert.rejects(durable.verifyCompletion(verificationFor(review1,saved1.sourceRef,"racing-verification")));
    assert.equal((await providerState()).enrollmentRevision,1);
    assert.equal((await providerState()).passport.totals.COMPLETED,0);
    assert.equal((await runtime.withdrawUnusedLearningReview(withdrawRequest)).created,false);
    await assert.rejects(durable.verifyCompletion(verificationFor(review1,saved1.sourceRef,"withdrawn-verification")),/SUPPORTING_EVIDENCE_UNAVAILABLE/);
    const review2=review(1,"learning-review-two"),saved2=await runtime.recordLearningReview(review2);
    const verified2=await durable.verifyCompletion(verificationFor(review2,saved2.sourceRef,"provider-verified"));assert.equal(verified2.created,true);
    await assert.rejects(runtime.withdrawUnusedLearningReview({...withdrawRequest,sourceRef:saved2.sourceRef,requestId:"withdraw-used",expectedRevision:2}),/USE_EXISTING_COMPLETION_CORRECTION/);
    const providerCorrection={...withdrawal(1,verified2.completion.evidenceRef,"provider-correction",2),...providerIdentity};
    assert.equal((await durable.correctCompletion(providerCorrection)).created,true);
    await assert.rejects(durable.verifyCompletion(verificationFor(review2,saved2.sourceRef,"reuse-used-source")));
    const replacementReview=review(1,"provider-replacement"),replacementSource=await runtime.recordLearningReview(replacementReview);
    assert.equal((await durable.verifyCompletion(verificationFor(replacementReview,replacementSource.sourceRef,"provider-replacement-verification"))).created,true);
    for(const m of firstStageModules.slice(1)){const r=review(m.week,`provider-learning-${m.week}`),s=await runtime.recordLearningReview(r);assert.equal((await durable.verifyCompletion(verificationFor(r,s.sourceRef,`provider-verify-${m.week}`))).created,true);}
    const beforeAdvance=await providerState();assert.equal(beforeAdvance.passport.totals.COMPLETED,firstStageModules.length);
    const providerAdvance={...advanceInput,...providerIdentity,requestId:"provider-stage-approval",expectedRevision:beforeAdvance.enrollmentRevision};
    assert.equal((await durable.decideAdvancement(providerAdvance)).created,true);
    const approvalInput={accessToken,mentorStaffId:mentor.staffId,requestId:"provider-mentor-approval",basis:"pastor_reviewed_suitability" as const};
    await assert.rejects(durable.assignMentor({...mentorInput,visitorId:providerId,requestId:"before-approval"}),/MENTOR_UNSUITABLE/);
    const suitability=await runtime.approveMentor(approvalInput);assert.equal(suitability.created,false); // matching lost acknowledgement
    assert.deepEqual(await runtime.approveMentor(approvalInput),suitability);
    await assert.rejects(runtime.approveMentor({...approvalInput,requestId:"conflicting-approval"}),/RETRY_CONFLICT/);
    const mentorWithdraw={accessToken,mentorStaffId:mentor.staffId,evidenceRef:suitability.record.evidenceRef,requestId:"provider-mentor-withdraw"};
    beforeMentorCommit=async()=>{await assert.rejects(runtime.withdrawMentor(mentorWithdraw),/MENTOR_PROVIDER_BUSY/);};
    const durableAssignment=await durable.assignMentor({...mentorInput,visitorId:providerId,requestId:"provider-mentor-assign"});assert.equal(durableAssignment.created,true);
    assert.equal((await runtime.withdrawMentor(mentorWithdraw)).created,true);
    assert.equal((await runtime.withdrawMentor(mentorWithdraw)).created,false);
    await assert.rejects(durable.assignMentor({...mentorInput,visitorId:providerId2,requestId:"after-withdrawal"}),/MENTOR_UNSUITABLE/);
    assert.deepEqual(await mentors.get(providerId,curriculum),durableAssignment.assignment);
    const restartedProviders=await createTrustedDiscipleshipProviders({...providerConfig,table:makeClient()});
    const restartedRuntime=createDisconnectedDiscipleshipRuntime({...runtimeConfig,providers:restartedProviders});
    // Withdrawal wins after initial suitability read but before write guard.
    const alt=await runtime.approveMentor({...approvalInput,mentorStaffId:alternateMentor.staffId,requestId:"alternate-approval"});
    beforeMentorGuard=async()=>{assert.equal((await restartedRuntime.withdrawMentor({...mentorWithdraw,mentorStaffId:alternateMentor.staffId,evidenceRef:alt.record.evidenceRef,requestId:"alternate-withdrawal"})).created,true);};
    await assert.rejects(durable.assignMentor({...mentorInput,visitorId:providerId2,mentorStaffId:alternateMentor.staffId,requestId:"withdrawal-wins"}));
    assert.equal(await mentors.get(providerId2,curriculum),null);
    // Unknown write outcome must retain the guard across process restart.
    const uncertain=await runtime.approveMentor({...approvalInput,mentorStaffId:uncertainMentor.staffId,requestId:"uncertain-approval"});
    failMentorWrite=true;
    await assert.rejects(durable.assignMentor({...mentorInput,visitorId:providerId2,mentorStaffId:uncertainMentor.staffId,requestId:"uncertain-assignment"}));
    failMentorWrite=false;
    await assert.rejects(restartedRuntime.withdrawMentor({...mentorWithdraw,mentorStaffId:uncertainMentor.staffId,evidenceRef:uncertain.record.evidenceRef,requestId:"uncertain-withdrawal"}),/MENTOR_PROVIDER_BUSY/);
    assert.equal(await mentors.get(providerId2,curriculum),null);
    step("DURABLE_MENTOR_OPERATION_RECOVERY");
    const inspect=async(mentorStaffId:string)=>{
      const result=await restartedRuntime.inspectMentorRecovery({accessToken,mentorStaffId});assert.ok(result);return result;
    };
    const recoveryRequest=(mentorStaffId:string,operationId:string,requestId:string)=>({accessToken,mentorStaffId,operationId,requestId});
    const blocked=await inspect(uncertainMentor.staffId);
    const recovery=recoveryRequest(uncertainMentor.staffId,blocked.operationId,"cancel-uncertain");
    actor={...pastor,roleLabel:"Staff"};await assert.rejects(restartedRuntime.recoverMentorOperation(recovery),/ACCESS_DENIED/);actor=pastor;
    const uncertainKey=key("mentor-suitability",[uncertainMentor.staffId]);
    const startKey=`start-${blocked.operationId}`;
    const originalStart=await client.getEntity(uncertainKey,startKey);
    await client.deleteEntity(uncertainKey,startKey); // synthetic corruption only
    await assert.rejects(restartedRuntime.recoverMentorOperation(recovery),/PROVIDER_CORRUPT/);
    assert.equal((await client.getEntity(uncertainKey,"guard")).token,blocked.operationId);
    await client.createEntity({partitionKey:uncertainKey,rowKey:startKey,schemaVersion:1,recordType:"mentor-provider-start",recordJson:originalStart.recordJson as string});
    // Commit cancellation, lose the opportunity to release the guard, then restart.
    failMentorRelease=true;
    await assert.rejects(runtime.recoverMentorOperation(recovery),/MENTOR_GUARD_RELEASE_UNCONFIRMED/);
    failMentorRelease=false;
    assert.equal((await inspect(uncertainMentor.staffId)).operationId,blocked.operationId);
    const recoveredMentor=await Promise.all([restartedRuntime.recoverMentorOperation(recovery),runtime.recoverMentorOperation(recovery)]);
    assert.deepEqual(recoveredMentor[0].terminal,recoveredMentor[1].terminal);
    assert.equal(recoveredMentor.filter(r=>r.created).length,1);
    assert.equal(recoveredMentor[0].terminal.outcome,"cancelled");
    assert.equal(await restartedRuntime.inspectMentorRecovery({accessToken,mentorStaffId:uncertainMentor.staffId}),null);
    assert.equal(await mentors.get(providerId2,curriculum),null);
    assert.deepEqual((await restartedRuntime.recoverMentorOperation(recovery)).terminal,recoveredMentor[0].terminal);

    // The terminal transaction can commit before the conditional delete. A
    // restart must finish that exact guard release, never recreate the outcome.
    failMentorWrite=true;
    await assert.rejects(durable.assignMentor({...mentorInput,visitorId:providerId2,mentorStaffId:uncertainMentor.staffId,requestId:"delete-interrupted-assignment"}));
    failMentorWrite=false;
    const interruptedGuard=await inspect(uncertainMentor.staffId);
    const interruptedRecovery=recoveryRequest(uncertainMentor.staffId,interruptedGuard.operationId,"delete-interrupted-recovery");
    failGuardDelete=true;
    await assert.rejects(runtime.recoverMentorOperation(interruptedRecovery),/MENTOR_GUARD_RELEASE_UNCONFIRMED/);
    failGuardDelete=false;
    const fencedGuard=await client.getEntity(uncertainKey,"guard");
    assert.equal(fencedGuard.terminalOperationId,interruptedGuard.operationId);
    const terminalRow=await client.getEntity(uncertainKey,`terminal-${interruptedGuard.operationId}`);
    const resumedRelease=await restartedRuntime.recoverMentorOperation(interruptedRecovery);
    assert.equal(resumedRelease.created,false);
    assert.deepEqual(resumedRelease.terminal,JSON.parse(terminalRow.recordJson as string));
    assert.equal(await restartedRuntime.inspectMentorRecovery({accessToken,mentorStaffId:uncertainMentor.staffId}),null);
    assert.equal(await mentors.get(providerId2,curriculum),null);
    console.log("[PASS] Interrupted exact-ETag guard delete resumes from immutable terminal receipt");

    // A delayed assignment transaction loses to recovery. Leave a newer guard
    // behind before the stale worker resumes; it must not release that guard.
    let delayedOperation="", newerOperation="";
    beforeMentorCommit=async()=>{
      const guard=await inspect(uncertainMentor.staffId);delayedOperation=guard.operationId;
      const result=await restartedRuntime.recoverMentorOperation(recoveryRequest(uncertainMentor.staffId,guard.operationId,"cancel-delayed"));
      assert.equal(result.terminal.outcome,"cancelled");
      failMentorWrite=true;
      await assert.rejects(durable.assignMentor({...mentorInput,visitorId:providerId3,mentorStaffId:uncertainMentor.staffId,requestId:"newer-guard"}));
      failMentorWrite=false;
      newerOperation=(await inspect(uncertainMentor.staffId)).operationId;
      assert.notEqual(newerOperation,delayedOperation);
    };
    await assert.rejects(durable.assignMentor({...mentorInput,visitorId:providerId2,mentorStaffId:uncertainMentor.staffId,requestId:"delayed-assignment"}));
    assert.equal(await mentors.get(providerId2,curriculum),null);
    assert.equal((await inspect(uncertainMentor.staffId)).operationId,newerOperation);
    assert.equal((await restartedRuntime.recoverMentorOperation(recoveryRequest(uncertainMentor.staffId,newerOperation,"cancel-newer"))).terminal.outcome,"cancelled");
    assert.equal(await mentors.get(providerId3,curriculum),null);

    // Assignment wins, acknowledgement is lost, guard release is interrupted.
    loseMentorAssignmentAck=true;failMentorRelease=true;
    const committed=await durable.assignMentor({...mentorInput,visitorId:providerId4,mentorStaffId:uncertainMentor.staffId,requestId:"committed-before-recovery"});
    failMentorRelease=false;
    const committedGuard=await inspect(uncertainMentor.staffId);
    const committedRecovery=recoveryRequest(uncertainMentor.staffId,committedGuard.operationId,"recover-committed");
    const committedPk=key("mentor-assignment",[providerId4,curriculum]), committedRow=`operation-${committedGuard.operationId}`;
    const originalOutcome=await client.getEntity(committedPk,committedRow);
    assert.equal((await client.getEntity(committedPk,"record")).operationId,committedGuard.operationId);
    await client.deleteEntity(committedPk,committedRow); // synthetic corruption only
    await assert.rejects(restartedRuntime.recoverMentorOperation(committedRecovery),/MENTOR_OPERATION_CORRUPT/);
    assert.equal((await inspect(uncertainMentor.staffId)).operationId,committedGuard.operationId);
    await client.createEntity({partitionKey:committedPk,rowKey:committedRow,schemaVersion:1,recordType:"mentor-assignment-operation",recordJson:originalOutcome.recordJson as string});
    loseMentorReleaseAck=true;
    const committedResult=await runtime.recoverMentorOperation(committedRecovery);
    assert.equal(committedResult.created,false); // terminal transaction committed; acknowledgement lost
    assert.equal(committedResult.terminal.outcome,"committed");
    assert.deepEqual(await mentors.get(providerId4,curriculum),committed.assignment);
    assert.deepEqual((await restartedRuntime.recoverMentorOperation(committedRecovery)).terminal,committedResult.terminal);
    assert.equal(await restartedRuntime.inspectMentorRecovery({accessToken,mentorStaffId:uncertainMentor.staffId}),null);

    // Same-partition suitability decision is cancelled before its delayed write.
    const decisionApproval={...approvalInput,mentorStaffId:decisionMentor.staffId,requestId:"decision-cancelled"};
    beforeMentorDecision=async()=>{
      const g=await inspect(decisionMentor.staffId);
      assert.equal((await restartedRuntime.recoverMentorOperation(recoveryRequest(decisionMentor.staffId,g.operationId,"cancel-approval"))).terminal.outcome,"cancelled");
    };
    await assert.rejects(runtime.approveMentor(decisionApproval),/MENTOR_DECISION_CANCELLED/);
    const newDecision=await runtime.approveMentor({...decisionApproval,requestId:"decision-approved"});
    assert.equal(newDecision.created,true);
    const decisionWithdraw={...mentorWithdraw,mentorStaffId:decisionMentor.staffId,evidenceRef:newDecision.record.evidenceRef,requestId:"decision-withdraw-cancelled"};
    beforeMentorDecision=async()=>{
      const g=await inspect(decisionMentor.staffId);
      assert.equal((await restartedRuntime.recoverMentorOperation(recoveryRequest(decisionMentor.staffId,g.operationId,"cancel-withdrawal"))).terminal.outcome,"cancelled");
    };
    await assert.rejects(runtime.withdrawMentor(decisionWithdraw),/MENTOR_DECISION_CANCELLED/);
    assert.equal((await durable.assignMentor({...mentorInput,visitorId:providerId5,mentorStaffId:decisionMentor.staffId,requestId:"approval-survives-cancelled-withdrawal"})).created,true);
    assert.equal((await runtime.withdrawMentor({...decisionWithdraw,requestId:"decision-withdraw-complete"})).created,true);

    step("EXPLICIT_MENTOR_REAPPROVAL");
    const reapproval={...approvalInput,requestId:"mentor-reapproval",previousEvidenceRef:suitability.record.evidenceRef};
    actor={...pastor,roleLabel:"Staff"};await assert.rejects(restartedRuntime.reapproveMentor(reapproval),/ACCESS_DENIED/);actor=pastor;
    await assert.rejects(restartedRuntime.reapproveMentor({...reapproval,previousEvidenceRef:"wrong-reference"}),/MENTOR_REAPPROVAL_INVALID/);
    const reapproved=await restartedRuntime.reapproveMentor(reapproval);assert.equal(reapproved.created,true);
    assert.notEqual(reapproved.record.evidenceRef,suitability.record.evidenceRef);
    assert.deepEqual((await restartedRuntime.reapproveMentor(reapproval)).record,reapproved.record);
    assert.deepEqual((await restartedRuntime.approveMentor(approvalInput)).record,suitability.record);
    assert.deepEqual((await restartedRuntime.withdrawMentor(mentorWithdraw)).record.evidenceRef,suitability.record.evidenceRef);
    const reassigned=await durable.assignMentor({...mentorInput,visitorId:providerId6,requestId:"new-approval-assignment"});
    assert.equal(reassigned.assignment.suitabilityEvidenceRef,reapproved.record.evidenceRef);
    assert.deepEqual(await mentors.get(providerId,curriculum),durableAssignment.assignment);
    await assert.rejects(restartedRuntime.reapproveMentor({...reapproval,requestId:"unnecessary-reapproval"}),/MENTOR_REAPPROVAL_INVALID/);

    // Phase 42C approval/withdrawal rows remain readable as immutable baseline;
    // a legacy guard lacks a fencing receipt and cannot be expired or removed.
    const legacyMentorKey=key("mentor-suitability",[legacyMentor.staffId]);
    const legacyApproval={...suitability.record,mentorStaffId:legacyMentor.staffId,requestId:"legacy-approval",evidenceRef:key("suitability",[legacyMentor.staffId,"legacy-approval"])};
    await client.createEntity({partitionKey:legacyMentorKey,rowKey:"approval",schemaVersion:1,recordType:"mentor-suitability-approval",recordJson:JSON.stringify(legacyApproval)});
    const legacyAssignment=await durable.assignMentor({...mentorInput,visitorId:providerId7,mentorStaffId:legacyMentor.staffId,requestId:"legacy-approval-assignment"});
    assert.equal(legacyAssignment.assignment.suitabilityEvidenceRef,legacyApproval.evidenceRef);
    await client.createEntity({partitionKey:legacyMentorKey,rowKey:"guard",schemaVersion:1,recordType:"mentor-provider-guard",token:"legacy-token",intentJson:JSON.stringify({operation:"assign",requestId:"legacy-unknown",visitorId:providerId7,curriculumId:curriculum}),recordedAt:timestamp});
    await assert.rejects(restartedRuntime.inspectMentorRecovery({accessToken,mentorStaffId:legacyMentor.staffId}),/MENTOR_LEGACY_GUARD_REQUIRES_RECONCILIATION/);
    await assert.rejects(restartedRuntime.recoverMentorOperation(recoveryRequest(legacyMentor.staffId,"legacy-token","unsafe-legacy-cancel")),/MENTOR_LEGACY_GUARD_REQUIRES_RECONCILIATION/);
    assert.equal((await client.getEntity(legacyMentorKey,"guard")).token,"legacy-token");
    assert.equal((await client.getEntity(legacyMentorKey,"approval")).recordJson,JSON.stringify(legacyApproval));
    console.log("[PASS] Assignment/cancellation race orderings, lost acknowledgements, concurrent recovery, stale guard fencing, explicit reapproval and legacy preservation");
    console.log("MENTOR_PROVIDER_RECOVERY_AZURITE=PASS");
    console.log("MENTOR_REAPPROVAL_AZURITE=PASS");
    const restartedDurable=restartedRuntime;
    assert.deepEqual(await restartedDurable.readPastoralState({accessToken,visitorId:providerId}),await providerState());
    assert.equal((await providerState()).passport.mentorStaffId,mentor.staffId);
    assert.equal((await providerState()).passport.recordedEnrollmentStageId,catalog.stages[1].stageId);
    assert.ok(!JSON.stringify(await providerState()).includes(review1.observation));
    console.log("[PASS] Durable owner approval, learning review and invalidation race, existing correction, replacement, advancement, mentor withdrawal race and restart");
    console.log("DISCIPLESHIP_TRUSTED_PROVIDERS_AZURITE=PASS");

    step("DISCONNECTED_RUNTIME_FRESHNESS_AND_HTTP");
    const stateBeforeRuntimeChecks=await providerState();
    const response=await httpRead();
    assert.equal(response.status,200);
    assert.equal(response.headers["cache-control"],"no-store");
    assert.deepEqual(response.body,{ok:true,passport:stateBeforeRuntimeChecks.passport});
    assert.doesNotMatch(JSON.stringify(response.body),/"evidenceRef"|"sourceReferences"|"observation"|"suitabilityEvidenceRef"|"verifiedByStaffId"/);
    assert.equal(JSON.stringify(response.body).includes(accessToken),false);
    assert.deepEqual(await readOnly.readPassport(passportInput),stateBeforeRuntimeChecks.passport);
    assert.equal((await writeOnly.enroll(enrollmentInput)).created,false);
    const beforeDenied=catalogReads;
    actor={...pastor,status:"inactive"};
    assert.equal((await httpRead()).status,403);
    await assert.rejects(runtime.enroll(enrollmentInput),/ACCESS_DENIED/);
    assert.equal(catalogReads,beforeDenied);
    actor=pastor;
    catalogBytes=Buffer.from("changed after established runtime");
    assert.equal((await httpRead()).status,503);
    await assert.rejects(runtime.enroll(enrollmentInput));
    await assert.rejects(runtime.inspectMentorRecovery(readRecoveryInput));
    catalogBytes=bytes;catalogUnavailable=true;
    assert.equal((await httpRead()).status,503);
    await assert.rejects(runtime.enroll(enrollmentInput));
    catalogUnavailable=false;
    const activationPk=key("curriculum-activation",[catalog.curriculumId,catalog.version]);
    const activationEntity=await client.getEntity(activationPk,"approval");
    await client.deleteEntity(activationPk,"approval"); // synthetic fixture only
    await assert.rejects(runtime.readPassport(passportInput),/ACTIVATION_REQUIRED/);
    await assert.rejects(runtime.enroll(enrollmentInput),/ACTIVATION_REQUIRED/);
    await assert.rejects(runtime.inspectMentorRecovery(readRecoveryInput),/ACTIVATION_REQUIRED/);
    assert.equal((await httpRead()).status,503);
    await client.createEntity({partitionKey:activationPk,rowKey:"approval",schemaVersion:1,recordType:"curriculum-activation",recordJson:activationEntity.recordJson as string});
    assert.deepEqual(await restartedRuntime.readPastoralState(passportInput),stateBeforeRuntimeChecks);
    assert.deepEqual(await providerState(),stateBeforeRuntimeChecks);
    console.log("[PASS] Fresh activation on retained runtime; changed or unavailable bytes and inactive actor deny access; HTTP returns minimal Passport; history preserved");
    console.log("DISCONNECTED_DISCIPLESHIP_RUNTIME_AZURITE=PASS");

    step("INCOMPLETE_AND_UNAVAILABLE_READS");
    // Corrupt only the temporary synthetic table. A missing receipt must not
    // silently make the corresponding learning activity outstanding.
    const pk = key("enrollment", [id, curriculum]);
    const correctionReceipt = await client.getEntity(pk,"completion-request-resolve-one");
    await client.deleteEntity(pk,"completion-request-resolve-one");
    await assert.rejects(reader.readCompletionEvidence(identity),/COMPLETION_READ_UNAVAILABLE/);
    await client.createEntity({partitionKey:pk,rowKey:"completion-request-resolve-one",schemaVersion:1,recordType:"correction-request",recordJson:correctionReceipt.recordJson as string});
    const headBeforeCorruption=await client.getEntity(pk,"enrollment");
    await client.updateEntity({partitionKey:pk,rowKey:"enrollment",pendingReviewRefsJson:"[]"},"Merge");
    await assert.rejects(reader.readCompletionEvidence(identity),/COMPLETION_READ_UNAVAILABLE/);
    await client.updateEntity({partitionKey:pk,rowKey:"enrollment",pendingReviewRefsJson:headBeforeCorruption.pendingReviewRefsJson as string},"Merge");
    assert.deepEqual((await reader.readHistory(identity)).pendingReviewRefs,[replacementOne.completion.evidenceRef]);
    console.log("[PASS] Missing correction receipts and inconsistent review gate fail closed");
    const legacyKey = key("completion", [id, curriculum, catalog.version]);
    await client.createEntity({ partitionKey: legacyKey, rowKey: "module-1", schemaVersion: 1,
      recordType: "module-completion", recordJson: JSON.stringify(first.completion) });
    await assert.rejects(reader.readCompletionEvidence(identity), /COMPLETION_READ_UNAVAILABLE/);
    await assert.rejects(writer.createIfAbsent(first.completion), /COMPLETION_READ_UNAVAILABLE/);
    assert.equal((await client.getEntity(legacyKey, "module-1")).recordJson, JSON.stringify(first.completion));
    await client.deleteEntity(legacyKey, "module-1"); // isolated synthetic fixture only
    console.log("[PASS] Incompatible previous layout fails closed without changing old records");
    await client.deleteEntity(pk, "completion-request-verify-1");
    await assert.rejects(reader.readCompletionEvidence(identity), /COMPLETION_READ_UNAVAILABLE/);
    const unavailable = await passport();
    assert.equal(unavailable.totals.UNAVAILABLE, catalog.modules.length);
    const later: StageAdvancementRequest = { ...approval, requestId: "blocked-later", expectedRevision: revision,
      expectedStageId: catalog.stages[2].stageId, proposedStageId: catalog.stages[3].stageId };
    await assert.rejects(decideStageAdvancement(later, decisionDeps), /EVIDENCE_UNAVAILABLE/);
    assert.equal(await progress.getDecision(id, curriculum, later.requestId), null);
    assert.deepEqual(await progress.getDecision(id, curriculum, approval.requestId), { decision: decision.decision, revisionAfter: originalApprovalRevision });
    // Restore synthetic test fixture then corrupt the provenance; no production repair path.
    const entity = await client.getEntity(pk, "completion-module-1");
    await client.createEntity({ partitionKey: pk, rowKey: "completion-request-verify-1", recordType: "completion-request", schemaVersion: 1, recordJson: entity.recordJson, revisionAfter: entity.revisionAfter as number });
    assert.equal((await reader.readVerified(identity)).length, completedTotal);
    await client.updateEntity({ partitionKey: pk, rowKey: "completion-module-1", recordJson: "{}" }, "Merge");
    await assert.rejects(reader.readCompletionEvidence(identity), /COMPLETION_READ_UNAVAILABLE/);
    const absentTable = TableClient.fromConnectionString(connection, `Absent${randomUUID().replace(/-/g, "")}`, { allowInsecureConnection: true });
    await assert.rejects(new DiscipleshipCompletionEvidenceStorageRepository(absentTable, catalog).readCompletionEvidence(identity), /COMPLETION_READ_UNAVAILABLE/);
    console.log("[PASS] Missing receipt, corrupt record and unavailable table fail closed; historical decision retained");
    console.log("DURABLE_EVIDENCE_CORRECTION_AZURITE=PASS");
    console.log("SHARED_ENROLLMENT_EVIDENCE_REVISION_AZURITE=PASS");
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
