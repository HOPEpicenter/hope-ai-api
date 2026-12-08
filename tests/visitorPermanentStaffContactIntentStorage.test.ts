import { test } from "node:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import type { TableClient } from "@azure/data-tables";
import { createIsolatedVisitorTestTable } from "./permanentVisitorIsolatedTestTable";
import { createPermanentVisitorConsentRepository as repo } from "../src/repositories/permanentVisitorConsentRepository";
type Port = Parameters<typeof repo>[0];
const id="synthetic-visitor", pk=`consent-v1:${id}`;
const init={kind:"new_profile",evidenceId:"initial",initialConsent:true};
const intent={operationId:"staff-intent",actorId:"synthetic-staff",expectedRevision:1,scope:"six_week",commandDigest:"a".repeat(64)};
const no=(revision:number,requestId="withdrawal")=>({kind:"public_request",expectedRevision:revision,requestId,requestedConsent:false});
const yes=(revision:number,requestId="request-grant")=>({kind:"public_request",expectedRevision:revision,requestId,requestedConsent:true});
const decision=(revision:number)=>({kind:"verified_staff_decision",expectedRevision:revision,decisionId:"resolution",pendingRequestId:"withdrawal",actorId:"synthetic-verifier",decision:"granted"});
const contactRow="contact:staff-intent";
async function fixture(run:(c:TableClient,name:string)=>Promise<void>){const name="HopeConsent148f"+randomUUID().replace(/-/g,"");const c=createIsolatedVisitorTestTable(name);await c.createTable();try{await run(c,name);}finally{await c.deleteTable();}}
async function grant(c:TableClient){assert.deepEqual(await repo(c).apply(id,init),{status:"committed",revision:1});}
function port(c:TableClient,submitTransaction:Port["submitTransaction"]):Port{return {getEntity:c.getEntity.bind(c),listEntities:c.listEntities.bind(c),submitTransaction};}
async function rows(c:TableClient){const out:string[]=[];for await(const row of c.listEntities({queryOptions:{filter:`PartitionKey eq '${pk}'`}}))out.push(row.rowKey!);return out.sort();}
const status=(value:string)=>({status:value});
test("granted revision creates atomic immutable intent without changing logical consent",()=>fixture(async c=>{await grant(c);const r=repo(c);const before=await r.read(id);const head=await c.getEntity(pk,"head");assert.deepEqual(await r.recordContactIntent(id,intent),status("recorded"));assert.deepEqual(await r.inspectContactIntent(id,intent),status("current"));assert.deepEqual(await r.read(id),before);const next=await c.getEntity(pk,"head");assert.notEqual(next.etag,head.etag);assert.equal(next.stateJson,head.stateJson);assert.equal(next.lastOperationId,head.lastOperationId);assert.deepEqual(await rows(c),[contactRow,"head","op:initial"]);const evidence=await c.getEntity(pk,contactRow);assert.equal(evidence.consentOperationId,"initial");assert.deepEqual(JSON.parse(String(evidence.intentJson)),intent);}));
test("exact replay across clients never creates another intent or updates head",()=>fixture(async(c,name)=>{await grant(c);await repo(c).recordContactIntent(id,intent);const before=await c.getEntity(pk,contactRow);const head=await c.getEntity(pk,"head");assert.deepEqual(await repo(createIsolatedVisitorTestTable(name)).recordContactIntent(id,intent),status("replayed"));assert.deepEqual(await c.getEntity(pk,contactRow),before);assert.deepEqual(await c.getEntity(pk,"head"),head);}));
test("same operation ID cannot change actor scope digest or revision",()=>fixture(async c=>{await grant(c);await repo(c).recordContactIntent(id,intent);for(const changed of [{actorId:"different"},{scope:"care"},{commandDigest:"b".repeat(64)},{expectedRevision:2}]){assert.deepEqual(await repo(c).recordContactIntent(id,{...intent,...changed}),status("conflict"));assert.deepEqual(await repo(c).inspectContactIntent(id,{...intent,...changed}),status("conflict"));}}));
test("declined and unknown authority cannot record contact intent",()=>fixture(async c=>{const r=repo(c);await r.apply(id,{...init,initialConsent:false});await r.apply("unknown",{kind:"existing_profile",evidenceId:"legacy"});for(const v of [id,"unknown"])assert.deepEqual(await r.recordContactIntent(v,intent),status("blocked"));assert.deepEqual(await rows(c),["head","op:initial"]);}));
test("pending grant or withdrawal blocks contact at exact revision",()=>fixture(async c=>{const r=repo(c);await grant(c);await r.apply(id,no(1));await r.apply("pending",{...init,initialConsent:false});await r.apply("pending",yes(1));for(const v of [id,"pending"])assert.deepEqual(await r.recordContactIntent(v,{...intent,expectedRevision:2}),status("blocked"));assert.ok(!(await rows(c)).includes(contactRow));}));
test("withdrawal invalidates previously recorded intent without deleting evidence",()=>fixture(async c=>{await grant(c);const r=repo(c);await r.recordContactIntent(id,intent);const evidence=await c.getEntity(pk,contactRow);assert.deepEqual(await r.apply(id,no(1)),{status:"committed",revision:2});assert.deepEqual(await r.inspectContactIntent(id,intent),status("stale"));assert.deepEqual(await r.recordContactIntent(id,intent),status("stale"));assert.deepEqual(await c.getEntity(pk,contactRow),evidence);}));
test("later verified grant cannot revive old intent; fresh ID and revision required",()=>fixture(async c=>{await grant(c);const r=repo(c);await r.recordContactIntent(id,intent);await r.apply(id,no(1));assert.deepEqual(await r.apply(id,decision(2)),{status:"committed",revision:3});assert.deepEqual(await r.recordContactIntent(id,intent),status("stale"));assert.deepEqual(await r.recordContactIntent(id,{...intent,expectedRevision:3}),status("conflict"));assert.deepEqual(await r.recordContactIntent(id,{...intent,expectedRevision:3,operationId:"fresh-intent"}),status("recorded"));}));
test("withdrawal winning ETag race rolls back stale intent transaction",()=>fixture(async c=>{await grant(c);const r=repo(c);let calls=0;const racing=repo(port(c,async actions=>{calls++;assert.deepEqual(await r.apply(id,no(1)),{status:"committed",revision:2});return c.submitTransaction(actions);}));assert.deepEqual(await racing.recordContactIntent(id,intent),status("stale"));assert.equal(calls,1);assert.ok(!(await rows(c)).includes(contactRow));}));
test("withdrawal after intent commit but before readback returns stale",()=>fixture(async c=>{await grant(c);const r=repo(c);const racing=repo(port(c,async actions=>{const response=await c.submitTransaction(actions);assert.deepEqual(await r.apply(id,no(1)),{status:"committed",revision:2});return response;}));assert.deepEqual(await racing.recordContactIntent(id,intent),status("stale"));assert.ok((await rows(c)).includes(contactRow));}));
test("two concurrent exact intent attempts converge to one immutable record",()=>fixture(async(c,name)=>{await grant(c);const a=repo(c),b=repo(createIsolatedVisitorTestTable(name));const outcomes=await Promise.all([a.recordContactIntent(id,intent),b.recordContactIntent(id,intent)]);assert.ok(outcomes.some(x=>x.status==="recorded"||x.status==="replayed"));assert.ok(outcomes.every(x=>["recorded","replayed","unavailable"].includes(x.status)));assert.deepEqual(await a.recordContactIntent(id,intent),status("replayed"));assert.equal((await rows(c)).filter(x=>x===contactRow).length,1);}));
test("lost transaction acknowledgement recovers exact current intent",()=>fixture(async c=>{await grant(c);const lost=repo(port(c,async actions=>{await c.submitTransaction(actions);throw Error("synthetic lost acknowledgement");}));assert.deepEqual(await lost.recordContactIntent(id,intent),status("replayed"));assert.deepEqual(await repo(c).inspectContactIntent(id,intent),status("current"));}));
test("corrupted intent evidence fails closed without replacement",()=>fixture(async c=>{await grant(c);const r=repo(c);await r.recordContactIntent(id,intent);await c.updateEntity({partitionKey:pk,rowKey:contactRow,intentJson:"{}"},"Merge");const before=await c.getEntity(pk,contactRow);assert.deepEqual(await r.inspectContactIntent(id,intent),status("unavailable"));assert.deepEqual(await r.recordContactIntent(id,intent),status("unavailable"));assert.deepEqual(await c.getEntity(pk,contactRow),before);}));
test("missing consent anchor or corrupted head cannot validate intent",()=>fixture(async c=>{await grant(c);const r=repo(c);await r.recordContactIntent(id,intent);await c.deleteEntity(pk,"op:initial");assert.deepEqual(await r.inspectContactIntent(id,intent),status("unavailable"));assert.deepEqual(await r.recordContactIntent(id,intent),status("unavailable"));}));
test("missing authority missing table and invalid inputs fail closed",()=>fixture(async c=>{const r=repo(c);assert.deepEqual(await r.recordContactIntent(id,intent),status("unavailable"));for(const invalid of [{...intent,actorId:""},{...intent,scope:"unknown"},{...intent,commandDigest:"bad"},{...intent,expectedRevision:0},{...intent,extra:true}])assert.deepEqual(await r.recordContactIntent(id,invalid),status("invalid"));assert.deepEqual(await r.recordContactIntent("bad/id",intent),status("invalid"));const missing=repo(createIsolatedVisitorTestTable("Missing"+randomUUID().replace(/-/g,"")));assert.deepEqual(await missing.recordContactIntent(id,intent),status("unavailable"));}));
test("intent evidence cannot transfer between visitor partitions",()=>fixture(async c=>{await grant(c);const r=repo(c);await r.recordContactIntent(id,intent);await r.apply("other",init);assert.deepEqual(await r.inspectContactIntent("other",intent),status("not_found"));assert.deepEqual(await r.recordContactIntent("other",intent),status("recorded"));await r.apply(id,no(1));assert.deepEqual(await r.inspectContactIntent("other",intent),status("current"));assert.deepEqual(await r.inspectContactIntent(id,intent),status("stale"));}));

test("atomic pastoral care assignment commits exact historical evidence", () =>
  fixture(async c => {
    const authority = repo(c, true);

    const visitorId = "synthetic-care-visitor";
    const declinedId = "synthetic-care-declined";
    const pendingId = "synthetic-care-pending";
    const racingId = "synthetic-care-racing";
    const recoveryId = "synthetic-care-recovery";
    const areaVisitorId = "synthetic-care-area";

    const command = {
      operationId: "synthetic-care-assignment",
      actorId: "synthetic-authorized-staff",
      assigneeId: "synthetic-care-owner",
      expectedRevision: 1
    };

    for (const target of [
      visitorId, declinedId, pendingId, racingId, recoveryId, areaVisitorId
    ]) {
      assert.equal((await authority.apply(target, {
        kind: "new_profile",
        evidenceId: "synthetic-care-initial",
        initialConsent: target !== declinedId
      })).status, "committed");
    }

    assert.equal((await authority.apply(
      pendingId, no(1)
    )).status, "committed");

    for (const target of [declinedId, pendingId]) {
      const denied = await authority.appendStaffCareAssignment(
        target, {
          ...command,
          expectedRevision: target === pendingId ? 2 : 1
        }
      );

      assert.equal(denied.status, "blocked");

      assert.deepEqual(
        await authority.readCommittedCareAssignment(
          target, command.operationId
        ),
        { status: "not_found" }
      );
    }

    assert.equal((await authority.appendStaffCareAssignment(
      "synthetic-missing-care-visitor", command
    )).status, "unavailable");

    assert.equal((await authority.appendStaffCareAssignment(
      visitorId, {
        ...command,
        actorId: "system:permanent-visitor-registration"
      }
    )).status, "invalid");

    console.log("CARE_ASSIGNMENT_DENIALS_VERIFIED=True");

    const initialConsent = await authority.read(visitorId);

    const assigned = await authority.appendStaffCareAssignment(
      visitorId, command
    );

    assert.equal(assigned.status, "committed");

    if (assigned.status !== "committed") {
      throw Error("Expected committed care assignment");
    }

    assert.equal(assigned.assignment.actorId, command.actorId);
    assert.equal(assigned.assignment.assigneeId, command.assigneeId);

    assert.deepEqual(
      await authority.read(visitorId),
      initialConsent
    );

    const observed = await repo(c, true)
      .readCommittedCareAssignment(
        visitorId, command.operationId
      );

    assert.deepEqual(observed, {
      status: "found",
      assignment: assigned.assignment
    });

    const replay = await authority.appendStaffCareAssignment(
      visitorId, command
    );

    assert.deepEqual(replay, {
      status: "replayed",
      assignment: assigned.assignment
    });

    assert.equal((await authority.appendStaffCareAssignment(
      visitorId, {
        ...command,
        assigneeId: "synthetic-different-owner"
      }
    )).status, "conflict");
    const areaCommand = { ...command, responsibleMinistryAreaId: "synthetic-area" };
    const areaAssignment = await authority.appendStaffCareAssignment(areaVisitorId, areaCommand);
    assert.equal(areaAssignment.status, "committed");
    assert.equal((await authority.appendStaffCareAssignment(areaVisitorId, areaCommand)).status, "replayed");
    assert.equal((await authority.appendStaffCareAssignment(areaVisitorId,
      { ...areaCommand, responsibleMinistryAreaId: "different-area" })).status, "conflict");
    assert.equal((await authority.appendStaffCareAssignment(areaVisitorId, command)).status, "conflict");
    const areaEvidence = await authority.readCommittedCareAssignment(areaVisitorId, command.operationId);
    assert.equal(areaEvidence.status, "found");
    if (areaEvidence.status !== "found") throw Error("Missing area receipt");
    assert.equal(areaEvidence.assignment.responsibleMinistryAreaId, "synthetic-area");
    assert.equal((await authority.appendStaffCareAssignment(visitorId, areaCommand)).status, "conflict");

    console.log("EXACT_CARE_ASSIGNMENT_PERSISTED=True");
    console.log("CARE_ASSIGNMENT_REPLAY_AND_CONFLICT_VERIFIED=True");

    let raced = false;

    const racingRepository = repo(port(c, async actions => {
      assert.equal(raced, false);
      raced = true;

      assert.equal((await authority.apply(
        racingId, no(1)
      )).status, "committed");

      return c.submitTransaction(actions);
    }), true);

    const race = await racingRepository.appendStaffCareAssignment(
      racingId, command
    );

    assert.equal(raced, true);
    assert.equal(race.status, "stale");

    assert.deepEqual(
      await authority.readCommittedCareAssignment(
        racingId, command.operationId
      ),
      { status: "not_found" }
    );

    console.log("CONCURRENT_WITHDRAWAL_BLOCKS_CARE_ASSIGNMENT=True");

    const recoveryRepository = repo(port(c, async actions => {
      await c.submitTransaction(actions);
      throw Error("Synthetic response loss after commit");
    }), true);

    const recovered = await recoveryRepository.appendStaffCareAssignment(
      recoveryId, command
    );

    assert.equal(recovered.status, "replayed");

    assert.equal(
      (await authority.readCommittedCareAssignment(
        recoveryId, command.operationId
      )).status,
      "found"
    );

    console.log("LOST_ASSIGNMENT_RESPONSE_RECOVERED=True");

    assert.equal((await authority.apply(
      visitorId, no(1)
    )).status, "committed");

    const historical = await authority.readCommittedCareAssignment(
      visitorId, command.operationId
    );

    assert.deepEqual(historical, observed);

    const newAssignment = await authority.appendStaffCareAssignment(
      visitorId, {
        ...command,
        operationId: "synthetic-new-assignment",
        expectedRevision: 2
      }
    );

    assert.equal(newAssignment.status, "blocked");

    console.log("HISTORICAL_EVIDENCE_NOT_NEW_PERMISSION=True");
  })
);

test("committed Care assignment synchronizes and preserves newer ownership", async () => {
  const {
    getFormationEventsTableClient,
    getFormationProfilesTableClient,
    getFormationProfileByVisitorId,
    recordCommittedStaffCareAssignment,
    mayExposeCommittedCareAssignment,
    listFormationProfiles
  } = await import("../src/functions/_shared/formation");

  const { GlobalTimelineRepository } =
    await import("../src/repositories/globalTimelineRepository");

  const consentTable =
    createIsolatedVisitorTestTable("VisitorFollowupEvents");

  const care = getFormationEventsTableClient();
  const profiles = getFormationProfilesTableClient();

  for (const client of [consentTable, care, profiles]) {
    const endpoint = new URL(client.url);
    assert.equal(endpoint.hostname, "127.0.0.1");
    assert.equal(
      endpoint.port, process.env.HOPE_VISITOR_133_PORT
    );
  }

  const created: TableClient[] = [];

  try {
    for (const client of [consentTable, care, profiles]) {
      await client.createTable();
      created.push(client);
    }

    const authority = repo(consentTable, true);

    const visitorId = "synthetic-care-projection";
    const recoveryId = "synthetic-care-projection-recovery";
    const releasedId = "synthetic-care-projection-released";
    const legacyId = "synthetic-care-projection-legacy";

    const command = {
      operationId: "synthetic-care-projection-command",
      actorId: "synthetic-authorized-staff",
      assigneeId: "synthetic-care-owner",
      expectedRevision: 1,
      responsibleMinistryAreaId: "synthetic-area"
    };

    async function prepare(target: string, assignmentCommand: object = command) {
      await profiles.createEntity({
        partitionKey: "VISITOR",
        rowKey: target,
        visitorId: target,
        displayName: "Synthetic visitor"
      });

      assert.equal((await authority.apply(target, {
        kind: "new_profile",
        evidenceId: "synthetic-initial-consent",
        initialConsent: true
      })).status, "committed");

      const result = await authority.appendStaffCareAssignment(
        target, assignmentCommand
      );

      if (result.status !== "committed") {
        throw Error("Expected committed assignment");
      }

      return result.assignment;
    }

    async function careEvents(target: string) {
      const events: unknown[] = [];

      for await (const row of care.listEntities({
        queryOptions: {
          filter: `PartitionKey eq '${target}'`
        }
      })) {
        events.push(row);
      }

      return events;
    }

    await prepare(visitorId);

    await assert.rejects(
      recordCommittedStaffCareAssignment(
        visitorId, "synthetic-missing-operation"
      )
    );

    assert.equal((await careEvents(visitorId)).length, 0);

    console.log("MISSING_COMMITTED_EVIDENCE_DENIED=True");

    const first = await recordCommittedStaffCareAssignment(
      visitorId, command.operationId
    );

    assert.equal(first.accepted, true);
    assert.equal(first.profile.assignedTo, command.assigneeId);
    assert.equal(first.profile.responsibleMinistryAreaId, command.responsibleMinistryAreaId);

    const persisted = await getFormationProfileByVisitorId(
      profiles, visitorId
    );

    assert.equal(persisted?.assignedTo, command.assigneeId);
    assert.equal(persisted?.responsibleMinistryAreaId, command.responsibleMinistryAreaId);
    assert.equal((await listFormationProfiles(profiles, { limit: 200 })).items
      .find(profile => profile.visitorId === visitorId)?.responsibleMinistryAreaId, command.responsibleMinistryAreaId);
    const oldFlag = process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
    process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = "true";
    try {
      assert.equal(await mayExposeCommittedCareAssignment(first.profile), true);
      assert.equal(await mayExposeCommittedCareAssignment({ ...first.profile, responsibleMinistryAreaId: "different-area" }), false);
      assert.equal(await mayExposeCommittedCareAssignment({ ...first.profile, responsibleMinistryAreaId: "" }), false);
    } finally {
      if (oldFlag === undefined) delete process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
      else process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = oldFlag;
    }
    assert.equal((await careEvents(visitorId)).length, 1);

    const replay = await recordCommittedStaffCareAssignment(
      visitorId, command.operationId
    );

    assert.equal(replay.accepted, false);
    assert.equal(replay.id, first.id);
    assert.equal((await careEvents(visitorId)).length, 1);
    const { responsibleMinistryAreaId: _area, ...legacyCommand } = command;
    await prepare(legacyId, legacyCommand);
    const legacy = await recordCommittedStaffCareAssignment(legacyId, command.operationId);
    assert.equal(legacy.profile.responsibleMinistryAreaId, "");
    process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = "true";
    try {
      assert.equal(await mayExposeCommittedCareAssignment(legacy.profile), true);
    } finally {
      if (oldFlag === undefined) delete process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
      else process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = oldFlag;
    }

    const timeline = await new GlobalTimelineRepository().read(100);

    assert.equal(timeline.items.filter(
      event => event.eventId === first.id &&
        event.visitorId === visitorId &&
        event.type === "FOLLOWUP_ASSIGNED"
    ).length, 1);

    console.log("CARE_PROFILE_AND_TIMELINE_PERSISTED=True");
    console.log("FORMATION_REPLAY_IDEMPOTENT=True");

    await prepare(recoveryId);

    const prototype = Object.getPrototypeOf(
      profiles
    ) as typeof profiles;

    const originalUpdate = prototype.updateEntity;
    let injected = false;

    prototype.updateEntity = async function (
      this: typeof profiles,
      ...args: Parameters<typeof originalUpdate>
    ) {
      if (!injected &&
          this.url === profiles.url &&
          args[0].partitionKey === "VISITOR" &&
          args[0].rowKey === recoveryId) {
        injected = true;

        const concurrentEdit = {
          partitionKey: "VISITOR",
          rowKey: recoveryId,
          displayName: "Concurrent synthetic edit"
        };

        await originalUpdate.call(
          profiles, concurrentEdit, "Merge"
        );
      }

      return originalUpdate.apply(this, args);
    };

    try {
      await assert.rejects(
        recordCommittedStaffCareAssignment(
          recoveryId, command.operationId
        )
      );

      assert.equal(injected, true);
    } finally {
      prototype.updateEntity = originalUpdate;
    }

    assert.equal((await careEvents(recoveryId)).length, 1);

    const interrupted = await getFormationProfileByVisitorId(
      profiles, recoveryId
    );

    assert.equal(interrupted?.assignedTo ?? null, null);
    assert.equal(
      interrupted?.displayName,
      "Concurrent synthetic edit"
    );

    const recovered = await recordCommittedStaffCareAssignment(
      recoveryId, command.operationId
    );

    assert.equal(recovered.accepted, false);
    assert.equal(recovered.profile.assignedTo, command.assigneeId);
    assert.equal(
      recovered.profile.displayName,
      "Concurrent synthetic edit"
    );

    assert.equal((await careEvents(recoveryId)).length, 1);

    console.log("PROFILE_ETAG_CONFLICT_PROTECTED=True");
    console.log("INTERRUPTED_PROJECTION_RECOVERED=True");
    const supersedingAt = new Date(Date.parse(recovered.occurredAt) + 1000).toISOString();
    await care.createEntity({
      partitionKey: recoveryId, rowKey: `${supersedingAt}__synthetic-new-release`,
      visitorId: recoveryId, type: "FOLLOWUP_UNASSIGNED", occurredAt: supersedingAt,
      recordedAt: supersedingAt, idempotencyKey: "synthetic-new-release",
      channel: "api", summary: "FOLLOWUP_UNASSIGNED", metadata: "{}"
    });
    process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = "true";
    try {
      assert.equal(await mayExposeCommittedCareAssignment(recovered.profile), false);
    } finally {
      if (oldFlag === undefined) delete process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
      else process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = oldFlag;
    }

    const older = await prepare(releasedId);

    const releaseAt = new Date(
      Date.parse(older.occurredAt) + 1000
    ).toISOString();

    // Synthetic pre-existing release fixture.
    // No real Staff or visitor records are used.
    await care.createEntity({
      partitionKey: releasedId,
      rowKey: `${releaseAt}__synthetic-release`,
      visitorId: releasedId,
      type: "FOLLOWUP_UNASSIGNED",
      occurredAt: releaseAt,
      recordedAt: releaseAt,
      idempotencyKey: "synthetic-release",
      channel: "api",
      summary: "FOLLOWUP_UNASSIGNED",
      metadata: JSON.stringify({
        source: {
          system: "hope-dashboard-next",
          actorId: command.actorId
        },
        data: {}
      })
    });

    await profiles.updateEntity({
      partitionKey: "VISITOR",
      rowKey: releasedId,
      lastEventType: "FOLLOWUP_UNASSIGNED",
      lastEventAt: releaseAt,
      lastEventId: "synthetic-release"
    }, "Merge");

    const beforeReleaseRecovery =
      await getFormationProfileByVisitorId(
        profiles, releasedId
      );

    await assert.rejects(
      recordCommittedStaffCareAssignment(
        releasedId, command.operationId
      )
    );

    assert.deepEqual(
      await getFormationProfileByVisitorId(
        profiles, releasedId
      ),
      beforeReleaseRecovery
    );

    assert.equal(
      beforeReleaseRecovery?.assignedTo ?? null,
      null
    );

    console.log("SUPERSEDED_ASSIGNMENT_CANNOT_RESTORE_OWNER=True");

    assert.equal((await authority.apply(
      visitorId, no(1)
    )).status, "committed");
    process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = "true";
    try {
      assert.equal(await mayExposeCommittedCareAssignment(first.profile), false);
    } finally {
      if (oldFlag === undefined) delete process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
      else process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = oldFlag;
    }

    const blocked = await authority.appendStaffCareAssignment(
      visitorId, {
        ...command,
        operationId: "synthetic-post-withdrawal",
        expectedRevision: 2
      }
    );

    assert.equal(blocked.status, "blocked");

    const historicalReplay =
      await recordCommittedStaffCareAssignment(
        visitorId, command.operationId
      );

    assert.equal(historicalReplay.accepted, false);
    assert.equal((await careEvents(visitorId)).length, 1);

    console.log("WITHDRAWAL_BLOCKS_NEW_CARE_WORK=True");
  } finally {
    for (const client of created.reverse()) {
      await client.deleteTable();
    }
  }
});

test("authenticated Care endpoint preserves consent authorization and recovery", async () => {
  const { postCareCandidateAssign } =
    await import("../src/functions/postCareCandidateAssign");

  const {
    requireCareOwnerActor,
    requireCareOwnerAssignee
  } = await import("../src/functions/_shared/careOwnerStaffActor");

  const {
    getFormationEventsTableClient,
    getFormationProfilesTableClient,
    getFormationProfileByVisitorId
  } = await import("../src/functions/_shared/formation");

  const consentTable =
    createIsolatedVisitorTestTable("VisitorFollowupEvents");

  const visitors = createIsolatedVisitorTestTable("Visitors");
  const care = getFormationEventsTableClient();
  const profiles = getFormationProfilesTableClient();

  const created: TableClient[] = [];
  const flag = "FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT";
  const previousFlag = process.env[flag];

  try {
    for (const client of [
      consentTable, visitors, care, profiles
    ]) {
      const endpoint = new URL(client.url);

      assert.equal(endpoint.hostname, "127.0.0.1");
      assert.equal(
        endpoint.port, process.env.HOPE_VISITOR_133_PORT
      );

      await client.createTable();
      created.push(client);
    }

    const authority = repo(consentTable, true);

    const visitorId = "synthetic-endpoint-care";
    const recoveryId = "synthetic-endpoint-recovery";
    const declinedId = "synthetic-endpoint-declined";
    const pendingId = "synthetic-endpoint-pending";

    const actorId = "synthetic-pastor";
    const ownerId = "synthetic-ministry-leader";
    const stamp = "2026-11-24T12:00:00.000Z";

    type Staff = NonNullable<
      Awaited<ReturnType<
        NonNullable<Parameters<typeof requireCareOwnerActor>[1]>
      >>
    >;

    function staff(
      staffId: string,
      roleLabel: string,
      status: Staff["status"] = "active"
    ): Staff {
      return {
        staffId,
        roleLabel,
        status,
        displayName: "Synthetic Staff",
        createdAt: stamp,
        updatedAt: stamp,
        lastEventId: "synthetic-staff-event",
        entraTenantId: null,
        entraObjectId: null,
        email: null,
        phone: null,
        ministryAreaId: null
      };
    }

    const directory = new Map<string, Staff>([
      [actorId, staff(actorId, "Pastor")],
      [ownerId, staff(ownerId, "Ministry Leader")],
      ["synthetic-ordinary-staff",
        staff("synthetic-ordinary-staff", "Care Team")],
      ["synthetic-inactive-pastor",
        staff("synthetic-inactive-pastor", "Pastor", "inactive")]
    ]);

    const readStaff = async (staffId: string) =>
      directory.get(staffId) ?? null;

    for (const target of [
      visitorId, recoveryId, declinedId, pendingId
    ]) {
      await visitors.createEntity({
        partitionKey: "VISITOR",
        rowKey: target,
        name: "Synthetic visitor",
        createdAt: stamp,
        updatedAt: stamp
      });

      await profiles.createEntity({
        partitionKey: "VISITOR",
        rowKey: target,
        visitorId: target,
        displayName: "Synthetic visitor"
      });

      assert.equal((await authority.apply(target, {
        kind: "new_profile",
        evidenceId: "synthetic-initial-consent",
        initialConsent: target !== declinedId
      })).status, "committed");
    }

    assert.equal((await authority.apply(
      pendingId, no(1)
    )).status, "committed");

    const operationId = randomUUID();

    const command = {
      assignedTo: ownerId,
      eventId: operationId,
      expectedConsentRevision: 1
    };

    const apiKey = process.env.HOPE_API_KEY;

    assert.ok(apiKey);

    async function invoke(
      target = visitorId,
      body: Record<string, unknown> = command,
      actor = actorId,
      suppliedKey = apiKey
    ) {
      const context: any = {
        log: {
          warn() {},
          error() {},
          info() {}
        }
      };

      await postCareCandidateAssign(context, {
        method: "POST",
        params: { visitorId: target },
        headers: {
          "x-api-key": suppliedKey,
          "x-hope-staff-actor-id": actor
        },
        body
      }, {
        requireActor: req =>
          requireCareOwnerActor(req, readStaff),
        requireAssignee: assignee =>
          requireCareOwnerAssignee(assignee, readStaff)
      });

      return context.res;
    }

    delete process.env[flag];

    assert.equal((await invoke()).status, 503);

    assert.equal((
      await authority.readCommittedCareAssignment(
        visitorId, operationId
      )
    ).status, "not_found");

    console.log("DEFAULT_OFF_CARE_GATE_VERIFIED=True");

    process.env[flag] = "true";

    assert.equal((await invoke(
      visitorId, command, actorId, "incorrect-synthetic-key"
    )).status, 401);

    for (const deniedActor of [
      "synthetic-ordinary-staff",
      "synthetic-inactive-pastor",
      "synthetic-missing-staff"
    ]) {
      assert.equal((await invoke(
        visitorId, command, deniedActor
      )).status, 403);
    }

    assert.equal((await invoke(visitorId, {
      ...command,
      assignedTo: "synthetic-inactive-pastor"
    })).status, 400);

    assert.equal((await invoke(visitorId, {
      ...command,
      assignedTo: "synthetic-ordinary-staff"
    })).status, 400);

    console.log("PASTORAL_AND_ASSIGNEE_AUTHORIZATION_VERIFIED=True");

    assert.equal((await invoke(visitorId, {
      assignedTo: ownerId,
      expectedConsentRevision: 1
    })).status, 400);

    assert.equal((await invoke(visitorId, {
      ...command,
      expectedConsentRevision: 2
    })).status, 409);

    assert.equal((await invoke(declinedId)).status, 409);

    assert.equal((await invoke(pendingId, {
      ...command,
      expectedConsentRevision: 2
    })).status, 409);

    assert.equal((await invoke(
      "synthetic-nonexistent-visitor"
    )).status, 404);

    assert.equal((
      await authority.readCommittedCareAssignment(
        visitorId, operationId
      )
    ).status, "not_found");

    console.log("INVALID_AND_UNVERIFIED_REQUESTS_DENIED=True");

    const success = await invoke();

    assert.equal(success.status, 200);
    assert.equal(success.body.ok, true);
    assert.equal(success.body.operationId, operationId);

    const committed =
      await authority.readCommittedCareAssignment(
        visitorId, operationId
      );

    assert.equal(committed.status, "found");

    if (committed.status !== "found") {
      throw Error("Missing committed Care assignment");
    }

    assert.equal(committed.assignment.actorId, actorId);
    assert.equal(committed.assignment.assigneeId, ownerId);

    assert.equal((
      await getFormationProfileByVisitorId(
        profiles, visitorId
      )
    )?.assignedTo, ownerId);

    console.log("AUTHENTICATED_ASSIGNMENT_PERSISTED=True");

    const replay = await invoke();

    assert.equal(replay.status, 200);
    assert.equal(replay.body.operationId, operationId);

    assert.deepEqual(
      await authority.readCommittedCareAssignment(
        visitorId, operationId
      ),
      committed
    );

    assert.equal((await invoke(visitorId, {
      ...command,
      assignedTo: actorId
    })).status, 409);

    console.log("ENDPOINT_REPLAY_AND_CONFLICT_VERIFIED=True");

    const recoveryCommand = {
      ...command,
      eventId: randomUUID()
    };

    const prototype = Object.getPrototypeOf(
      profiles
    ) as typeof profiles;

    const originalUpdate = prototype.updateEntity;
    let injected = false;

    prototype.updateEntity = async function (
      this: typeof profiles,
      ...args: Parameters<typeof originalUpdate>
    ) {
      if (!injected &&
          this.url === profiles.url &&
          args[0].partitionKey === "VISITOR" &&
          args[0].rowKey === recoveryId) {
        injected = true;
        throw Error("Synthetic interrupted projection");
      }

      return originalUpdate.apply(this, args);
    };

    try {
      const interrupted = await invoke(
        recoveryId, recoveryCommand
      );

      assert.equal(interrupted.status, 503);
      assert.equal(interrupted.body.ok, false);
      assert.equal(
        interrupted.body.operationId,
        recoveryCommand.eventId
      );
      assert.equal(injected, true);
    } finally {
      prototype.updateEntity = originalUpdate;
    }

    const durable =
      await authority.readCommittedCareAssignment(
        recoveryId, recoveryCommand.eventId
      );

    assert.equal(durable.status, "found");

    const recovered = await invoke(
      recoveryId, recoveryCommand
    );

    assert.equal(recovered.status, 200);

    assert.deepEqual(
      await authority.readCommittedCareAssignment(
        recoveryId, recoveryCommand.eventId
      ),
      durable
    );

    assert.equal((
      await getFormationProfileByVisitorId(
        profiles, recoveryId
      )
    )?.assignedTo, ownerId);

    console.log("ENDPOINT_INCOMPLETE_PROJECTION_RECOVERED=True");

    assert.equal((await authority.apply(
      visitorId, no(1)
    )).status, "committed");

    assert.equal((await invoke()).status, 409);

    assert.equal((await invoke(visitorId, {
      ...command,
      eventId: randomUUID(),
      expectedConsentRevision: 2
    })).status, 409);

    console.log("WITHDRAWN_PERMISSION_BLOCKS_ENDPOINT_WORK=True");
  } finally {
    if (previousFlag === undefined) {
      delete process.env[flag];
    } else {
      process.env[flag] = previousFlag;
    }

    for (const client of created.reverse()) {
      await client.deleteTable();
    }
  }
});

test("Care assignment capability requires pastoral authority and verified consent", async () => {
  const { getVisitorRegistrationHistory } =
    await import("../src/functions/getVisitorRegistrationHistory");

  type AuthorityRead = import(
    "../src/repositories/permanentVisitorConsentRepository"
  ).ConsentAuthorityRead;

  type Staff = import(
    "../src/domain/staff/projectStaffDirectory"
  ).CanonicalStaffIdentity;

  const settings: Record<string, string> = {
    FEATURE_PERMANENT_VISITOR_REGISTRATION_HISTORY: "true",
    FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY: "true",
    FEATURE_PERMANENT_VISITOR_CONSENT_GUARD: "true",
    FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT: "true",
    HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER:
      "2026-11-24T00:00:00.000Z",
    HOPE_API_KEY: "synthetic-history-key"
  };

  const previous = Object.fromEntries(
    Object.keys(settings).map(key => [
      key, process.env[key]
    ])
  );

  Object.assign(process.env, settings);

  const granted: AuthorityRead = {
    status: "ready",
    state: {
      version: 1,
      revision: 3,
      effective: "granted",
      pending: null,
      evidenceId: "synthetic-verified-consent"
    }
  };

  const stamp = "2026-11-24T12:00:00.000Z";
  const visitorId = "synthetic-care-capability";

  try {
    async function invoke(
      roleLabel = "Pastor",
      status: Staff["status"] = "active",
      decision: "granted" | "declined" |
        "pending_verification" | "unavailable" = "granted",
      authority: AuthorityRead = granted,
      key = settings.HOPE_API_KEY
    ) {
      const staff: Staff = {
        staffId: "synthetic-staff",
        displayName: "Synthetic Staff",
        status,
        roleLabel,
        createdAt: stamp,
        updatedAt: stamp,
        lastEventId: "synthetic-staff-event",
        entraTenantId: null,
        entraObjectId: null,
        email: null,
        phone: null,
        ministryAreaId: null
      };

      let authorityReads = 0;
      const context: any = {};

      await getVisitorRegistrationHistory(context, {
        method: "GET",
        params: { id: visitorId },
        headers: {
          "x-api-key": key,
          "x-hope-staff-actor-id": staff.staffId
        }
      }, {
        readStaff: async () => staff,
        readHistory: async () => ({
          status: "ready",
          registrationCount: 0,
          truncated: false,
          items: []
        }),
        readConsent: async () => decision,
        readCareAuthority: async id => {
          assert.equal(id, visitorId);
          authorityReads++;
          return authority;
        }
      });

      return { ...context.res, authorityReads };
    }

    const allowed = await invoke();

    assert.equal(allowed.status, 200);

    assert.deepEqual(allowed.body.careAssignment, {
      workflow: "consent_protected_care_assignment",
      expectedConsentRevision: 3
    });

    assert.equal(allowed.body.currentConsent, "unavailable");

    assert.equal(
      allowed.body.sixWeekEnrollment,
      "consent_protected_staff"
    );

    assert.equal(allowed.authorityReads, 1);

    const leader = await invoke("Ministry Leader");

    assert.deepEqual(
      leader.body.careAssignment,
      allowed.body.careAssignment
    );

    console.log("PASTORAL_CARE_CAPABILITY_VERIFIED=True");
    console.log("GENERAL_CONTACT_HOLD_PRESERVED=True");

    const ordinary = await invoke("Care Team");

    assert.equal(ordinary.status, 200);
    assert.equal(ordinary.body.careAssignment, undefined);
    assert.equal(ordinary.authorityReads, 0);

    const inactive = await invoke("Pastor", "inactive");

    assert.equal(inactive.status, 403);
    assert.equal(inactive.authorityReads, 0);

    const wrongKey = await invoke(
      "Pastor", "active", "granted",
      granted, "incorrect-key"
    );

    assert.equal(wrongKey.status, 401);
    assert.equal(wrongKey.authorityReads, 0);

    console.log("UNAUTHORIZED_CARE_CAPABILITY_DENIED=True");

    for (const decision of [
      "declined", "pending_verification", "unavailable"
    ] as const) {
      const denied = await invoke(
        "Pastor", "active", decision
      );

      assert.equal(denied.body.careAssignment, undefined);
      assert.equal(denied.authorityReads, 0);
    }

    for (const authority of [
      { status: "not_initialized" },
      { status: "unavailable" },
      {
        status: "ready",
        state: {
          ...granted.state,
          revision: 4,
          pending: {
            kind: "withdrawal",
            requestId: "synthetic-withdrawal"
          }
        }
      }
    ] as AuthorityRead[]) {
      const denied = await invoke(
        "Pastor", "active", "granted", authority
      );

      assert.equal(denied.body.careAssignment, undefined);
    }

    console.log("UNVERIFIED_AND_WITHDRAWN_CONSENT_DENIED=True");

    delete process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;

    const disabled = await invoke();

    assert.equal(disabled.body.careAssignment, undefined);
    assert.equal(disabled.authorityReads, 0);

    assert.equal(
      disabled.body.sixWeekEnrollment,
      "consent_protected_staff"
    );

    console.log("DEFAULT_OFF_GATE_AND_SIX_WEEK_COMPATIBILITY_VERIFIED=True");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test("protected Care assignment never falls back to legacy mutation", async () => {
  const { postCareCandidateAssign } =
    await import("../src/functions/postCareCandidateAssign");

  const {
    requireCareOwnerActor,
    requireCareOwnerAssignee
  } = await import("../src/functions/_shared/careOwnerStaffActor");

  type Staff = import(
    "../src/domain/staff/projectStaffDirectory"
  ).CanonicalStaffIdentity;

  const keys = [
    "FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY",
    "FEATURE_PERMANENT_VISITOR_CONSENT_GUARD",
    "FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT",
    "HOPE_API_KEY"
  ];

  const previous = Object.fromEntries(
    keys.map(key => [key, process.env[key]])
  );

  const actorId = "synthetic-pastor";
  const ownerId = "synthetic-ministry-leader";
  const apiKey = "synthetic-fallback-test-key";
  const stamp = "2026-11-24T12:00:00.000Z";

  const pastor: Staff = {
    staffId: actorId,
    roleLabel: "Pastor",
    status: "active",
    displayName: "Synthetic Pastor",
    createdAt: stamp,
    updatedAt: stamp,
    lastEventId: "synthetic-staff-event",
    entraTenantId: null,
    entraObjectId: null,
    email: null,
    phone: null,
    ministryAreaId: null
  };

  const owner: Staff = {
    ...pastor,
    staffId: ownerId,
    roleLabel: "Ministry Leader"
  };

  const readStaff = async (id: string) =>
    id === actorId ? pastor :
    id === ownerId ? owner : null;

  let consentReads = 0;
  let visitorReads = 0;

  const eventId = randomUUID();

  async function invoke(body: Record<string, unknown>) {
    const context: any = {
      log: {
        warn() {},
        error() {},
        info() {}
      }
    };

    await postCareCandidateAssign(context, {
      method: "POST",
      params: { visitorId: "synthetic-fallback-visitor" },
      headers: {
        "x-api-key": apiKey,
        "x-hope-staff-actor-id": actorId
      },
      body
    }, {
      requireActor: req =>
        requireCareOwnerActor(req, readStaff),
      requireAssignee: id =>
        requireCareOwnerAssignee(id, readStaff),
      readRegistrationConsent: async () => {
        consentReads++;
        return "declined";
      },
      getVisitor: async () => {
        visitorReads++;
        throw Error("Unexpected visitor lookup");
      }
    });

    return context.res;
  }

  try {
    process.env.HOPE_API_KEY = apiKey;

    const command = {
      assignedTo: ownerId,
      eventId,
      expectedConsentRevision: 1
    };

    for (const [authority, gate] of [
      ["false", "true"],
      ["true", "false"],
      ["false", "false"]
    ]) {
      process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY =
        authority;

      process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT =
        gate;

      process.env.FEATURE_PERMANENT_VISITOR_CONSENT_GUARD =
        "false";

      const result = await invoke(command);

      assert.equal(result.status, 503);
      assert.equal(result.body.ok, false);

      assert.equal(
        result.body.error,
        "Protected Care assignment unavailable"
      );
    }

    assert.equal(consentReads, 0);
    assert.equal(visitorReads, 0);

    console.log("PROTECTED_ASSIGNMENT_FALLBACK_DENIED=True");

    // Malformed protected commands also cannot fall back.
    const malformed = await invoke({
      assignedTo: ownerId,
      expectedConsentRevision: null
    });

    assert.equal(malformed.status, 503);
    assert.equal(consentReads, 0);
    assert.equal(visitorReads, 0);

    console.log("MALFORMED_PROTECTED_FALLBACK_DENIED=True");

    // A genuine legacy request retains its original
    // consent guard and optional event ID.
    process.env.FEATURE_PERMANENT_VISITOR_CONSENT_GUARD =
      "true";

    const legacy = await invoke({
      assignedTo: ownerId,
      eventId
    });

    assert.equal(legacy.status, 409);
    assert.equal(consentReads, 1);
    assert.equal(visitorReads, 0);

    console.log("EXISTING_LEGACY_CONSENT_GUARD_PRESERVED=True");

    process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY =
      "true";

    process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT =
      "true";

    const missingRevision = await invoke({
      assignedTo: ownerId,
      eventId
    });

    assert.equal(missingRevision.status, 400);
    assert.equal(visitorReads, 0);

    console.log("PROTECTED_MODE_REQUIRES_CONSENT_REVISION=True");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});

test("concurrent Care release prevents stale assignment confirmation", async () => {
  const {
    getFormationEventsTableClient,
    getFormationProfilesTableClient,
    recordCommittedStaffCareAssignment
  } = await import("../src/functions/_shared/formation");

  const consentTable =
    createIsolatedVisitorTestTable("VisitorFollowupEvents");

  const care = getFormationEventsTableClient();
  const profiles = getFormationProfilesTableClient();

  const created: TableClient[] = [];

  try {
    for (const client of [consentTable, care, profiles]) {
      const endpoint = new URL(client.url);

      assert.equal(endpoint.hostname, "127.0.0.1");
      assert.equal(
        endpoint.port, process.env.HOPE_VISITOR_133_PORT
      );

      await client.createTable();
      created.push(client);
    }

    const visitorId = "synthetic-concurrent-care-release";
    const authority = repo(consentTable, true);

    const command = {
      operationId: "synthetic-concurrent-assignment",
      actorId: "synthetic-pastor",
      assigneeId: "synthetic-care-owner",
      expectedRevision: 1
    };

    await profiles.createEntity({
      partitionKey: "VISITOR",
      rowKey: visitorId,
      visitorId,
      displayName: "Synthetic visitor"
    });

    assert.equal((await authority.apply(visitorId, {
      kind: "new_profile",
      evidenceId: "synthetic-initial-consent",
      initialConsent: true
    })).status, "committed");

    const committed =
      await authority.appendStaffCareAssignment(
        visitorId, command
      );

    if (committed.status !== "committed") {
      throw Error("Expected committed Care assignment");
    }

    const releaseAt = new Date(
      Date.parse(committed.assignment.occurredAt) + 1000
    ).toISOString();

    const releaseId = "synthetic-concurrent-release";

    const release = {
      partitionKey: visitorId,
      rowKey: `${releaseAt}__${releaseId}`,
      visitorId,
      type: "FOLLOWUP_UNASSIGNED",
      occurredAt: releaseAt,
      recordedAt: releaseAt,
      idempotencyKey: releaseId,
      channel: "api",
      summary: "FOLLOWUP_UNASSIGNED",
      metadata: JSON.stringify({
        source: {
          system: "hope-dashboard-next",
          actorId: command.actorId
        },
        data: {}
      })
    };

    const prototype = Object.getPrototypeOf(
      profiles
    ) as typeof profiles;

    const originalUpdate = prototype.updateEntity;
    let injected = false;

    prototype.updateEntity = async function (
      this: typeof profiles,
      ...args: Parameters<typeof originalUpdate>
    ) {
      if (!injected &&
          this.url === profiles.url &&
          args[0].partitionKey === "VISITOR" &&
          args[0].rowKey === visitorId) {
        injected = true;

        // Simulate the release event becoming durable
        // while its separate profile projection is delayed.
        await care.createEntity(release);
      }

      return originalUpdate.apply(this, args);
    };

    try {
      await assert.rejects(
        recordCommittedStaffCareAssignment(
          visitorId, command.operationId
        ),
        /Historical Care assignment ownership superseded/
      );

      assert.equal(injected, true);
    } finally {
      prototype.updateEntity = originalUpdate;
    }

    console.log("CONCURRENT_RELEASE_INTERLEAVING_VERIFIED=True");
    console.log("STALE_ASSIGNMENT_CONFIRMATION_DENIED=True");

    const durableRelease = await care.getEntity(
      visitorId, release.rowKey
    );

    assert.equal(durableRelease.type, "FOLLOWUP_UNASSIGNED");

    const durableAssignment =
      await authority.readCommittedCareAssignment(
        visitorId, command.operationId
      );

    assert.deepEqual(durableAssignment, {
      status: "found",
      assignment: committed.assignment
    });

    await assert.rejects(
      recordCommittedStaffCareAssignment(
        visitorId, command.operationId
      ),
      /Historical Care assignment/
    );

    const history: unknown[] = [];

    for await (const row of care.listEntities({
      queryOptions: {
        filter: `PartitionKey eq '${visitorId}'`
      }
    })) {
      history.push(row);
    }

    assert.equal(history.length, 2);

    console.log("DURABLE_RELEASE_AND_ASSIGNMENT_PRESERVED=True");
    console.log("SUPERSEDED_ASSIGNMENT_RETRY_DENIED=True");
    console.log("NO_DUPLICATE_FORMATION_EVENT=True");
  } finally {
    for (const client of created.reverse()) {
      await client.deleteTable();
    }
  }
});

test("Care queue exposes only synchronized current committed ownership", async () => {
  const {
    getFormationEventsTableClient,
    getFormationProfilesTableClient,
    getFormationProfileByVisitorId,
    recordCommittedStaffCareAssignment
  } = await import("../src/functions/_shared/formation");

  const { readCanonicalCareProjection } =
    await import("../src/services/care/readCanonicalCareProjection");

  type Card = import(
    "../src/services/dashboard/canonicalDashboardContracts"
  ).CanonicalVisitorDashboardCard;

  const consentTable =
    createIsolatedVisitorTestTable("VisitorFollowupEvents");

  const care = getFormationEventsTableClient();
  const profiles = getFormationProfilesTableClient();

  const created: TableClient[] = [];

  const flag = "FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT";
  const previousFlag = process.env[flag];
  const previousSyntheticIds = process.env.HOPE_SYNTHETIC_VISITOR_IDS;

  try {
    process.env[flag] = "true";
    delete process.env.HOPE_SYNTHETIC_VISITOR_IDS;

    for (const client of [consentTable, care, profiles]) {
      const endpoint = new URL(client.url);

      assert.equal(endpoint.hostname, "127.0.0.1");
      assert.equal(
        endpoint.port, process.env.HOPE_VISITOR_133_PORT
      );

      await client.createTable();
      created.push(client);
    }

    const authority = repo(consentTable, true);

    const command = {
      operationId: "synthetic-queue-assignment",
      actorId: "synthetic-pastor",
      assigneeId: "synthetic-care-owner",
      expectedRevision: 1
    };

    async function prepare(visitorId: string) {
      await profiles.createEntity({
        partitionKey: "VISITOR",
        rowKey: visitorId,
        visitorId,
        displayName: "Synthetic visitor"
      });

      assert.equal((await authority.apply(visitorId, {
        kind: "new_profile",
        evidenceId: "synthetic-initial-consent",
        initialConsent: true
      })).status, "committed");

      const committed =
        await authority.appendStaffCareAssignment(
          visitorId, command
        );

      if (committed.status !== "committed") {
        throw Error("Expected committed assignment");
      }

      await recordCommittedStaffCareAssignment(
        visitorId, command.operationId
      );

      const profile = await getFormationProfileByVisitorId(
        profiles, visitorId
      );

      assert.ok(profile);

      const card: Card = {
        visitorId,
        displayName: "Synthetic visitor",
        lastActivityAt: committed.assignment.occurredAt,
        lastActivitySummary: null,
        stage: "Guest",
        stageReason: null,
        stageUpdatedAt: null,
        stageUpdatedBy: null,
        lastNextStep: null,
        lastNextStepAt: null,
        lastNextStepCompletedAt: null,
        lastFollowupAssignedAt: committed.assignment.occurredAt,
        lastFollowupOutcome: null,
        lastFollowupOutcomeAt: null,
        lastPrayerRequestedAt: null,
        followupStatus: "action_needed",
        assignedTo: command.assigneeId,
        assignedToName: "Synthetic owner",
        attentionState: "needs_attention",
        followupUrgency: "ON_TRACK",
        followupOverdue: false,
        riskLevel: null,
        riskScore: null,
        needsFollowup: true,
        followupResolved: false,
        recommendedAction: null,
        priorityBand: "normal",
        priorityScore: 0,
        priorityReason: "Synthetic"
      };

      return { profile, card, assignment: committed.assignment };
    }

    const releasedId = "3b80fdef-b8f8-4a2d-b751-102223344555";
    const replacedId = "synthetic-queue-replacement";
    const withdrawnId = "synthetic-queue-withdrawal";

    const released = await prepare(releasedId);
    const replaced = await prepare(replacedId);
    const withdrawn = await prepare(withdrawnId);

    async function queue(
      fixture: typeof released,
      card: Card = fixture.card
    ) {
      return readCanonicalCareProjection({
        profiles: [fixture.profile],
        readDashboardCard: async id => {
          assert.equal(id, card.visitorId);
          return card;
        }
      });
    }

    const visible = await queue(released);

    assert.equal(visible.count, 1);
    assert.equal(
      visible.items[0].assignedTo, command.assigneeId
    );

    console.log("VERIFIED_CARE_ASSIGNMENT_VISIBLE=True");

    process.env.HOPE_SYNTHETIC_VISITOR_IDS = releasedId;
    const excluded = await queue(released);
    assert.equal(excluded.count, 0);
    assert.equal(excluded.summary.totalCandidates, 0);
    assert.ok(await getFormationProfileByVisitorId(profiles, releasedId));
    delete process.env.HOPE_SYNTHETIC_VISITOR_IDS;

    assert.equal((await queue(released, {
      ...released.card,
      assignedTo: "synthetic-different-owner"
    })).count, 0);

    assert.equal((await queue(released, {
      ...released.card,
      followupResolved: true
    })).count, 0);

    console.log("CONFLICTING_OR_RESOLVED_CARE_CARD_HIDDEN=True");

    const releaseAt = new Date(
      Date.parse(released.assignment.occurredAt) + 1000
    ).toISOString();

    // Persist the release without applying its profile update.
    // This simulates the outstanding cross-storage gap.
    await care.createEntity({
      partitionKey: releasedId,
      rowKey: `${releaseAt}__synthetic-queue-release`,
      visitorId: releasedId,
      type: "FOLLOWUP_UNASSIGNED",
      occurredAt: releaseAt,
      recordedAt: releaseAt,
      idempotencyKey: "synthetic-queue-release",
      channel: "api",
      summary: "FOLLOWUP_UNASSIGNED",
      metadata: JSON.stringify({
        source: {
          system: "hope-dashboard-next",
          actorId: command.actorId
        },
        data: {}
      })
    });

    assert.equal((await queue(released)).count, 0);

    console.log("DURABLE_RELEASE_HIDES_STALE_CARE_OWNER=True");

    const replacement =
      await authority.appendStaffCareAssignment(
        replacedId, {
          ...command,
          operationId: "synthetic-new-owner-command",
          assigneeId: "synthetic-new-owner"
        }
      );

    assert.equal(replacement.status, "committed");

    // The newer assignment is durable but not synchronized.
    assert.equal((await queue(replaced)).count, 0);

    console.log("UNPROJECTED_REPLACEMENT_HIDES_OLD_OWNER=True");

    assert.equal((await queue(withdrawn)).count, 1);

    assert.equal((await authority.apply(
      withdrawnId, no(1)
    )).status, "committed");

    assert.equal((await queue(withdrawn)).count, 0);

    console.log("CONSENT_WITHDRAWAL_HIDES_CARE_ASSIGNMENT=True");

    delete process.env[flag];

    assert.equal((await queue(released)).count, 0);
    assert.equal((await queue(replaced)).count, 0);

    console.log("DEFAULT_OFF_CARE_QUEUE_HOLD_PRESERVED=True");
  } finally {
    if (previousSyntheticIds === undefined) delete process.env.HOPE_SYNTHETIC_VISITOR_IDS;
    else process.env.HOPE_SYNTHETIC_VISITOR_IDS = previousSyntheticIds;
    if (previousFlag === undefined) {
      delete process.env[flag];
    } else {
      process.env[flag] = previousFlag;
    }

    for (const client of created.reverse()) {
      await client.deleteTable();
    }
  }
});

test("dashboard followups exposes protected ownership only for explicit Care view", async () => {
  const { getDashboardFollowups } =
    await import("../src/functions/getDashboardFollowups");

  type Profile = import(
    "../src/functions/_shared/formation"
  ).FunctionFormationProfileEntity;

  type Staff = import(
    "../src/domain/staff/projectStaffDirectory"
  ).CanonicalStaffIdentity;

  type Card = import(
    "../src/services/dashboard/canonicalDashboardContracts"
  ).CanonicalVisitorDashboardCard;

  const keys = [
    "FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY",
    "FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT",
    "HOPE_SYNTHETIC_VISITOR_IDS",
    "HOPE_API_KEY"
  ];

  const previous = Object.fromEntries(
    keys.map(key => [key, process.env[key]])
  );

  const stamp = "2026-11-24T12:00:00.000Z";
  const visitorId = "3b80fdef-b8f8-4a2d-b751-102223344555";
  const ownerId = "synthetic-care-owner";
  const apiKey = "synthetic-dashboard-care-key";

  const staff: Staff = {
    staffId: "synthetic-pastor",
    displayName: "Synthetic Staff",
    roleLabel: "Pastor",
    status: "active",
    createdAt: stamp,
    updatedAt: stamp,
    lastEventId: "synthetic-staff-event",
    entraTenantId: null,
    entraObjectId: null,
    email: null,
    phone: null,
    ministryAreaId: null
  };

  const profile: Profile = {
    partitionKey: "VISITOR",
    rowKey: visitorId,
    visitorId,
    displayName: "Synthetic visitor",
    assignedTo: ownerId,
    lastFollowupAssignedAt: stamp
  };

  const card: Card = {
    visitorId,
    displayName: "Synthetic visitor",
    lastActivityAt: stamp,
    lastActivitySummary: null,
    stage: "Guest",
    stageReason: null,
    stageUpdatedAt: null,
    stageUpdatedBy: null,
    lastNextStep: null,
    lastNextStepAt: null,
    lastNextStepCompletedAt: null,
    lastFollowupAssignedAt: stamp,
    lastFollowupOutcome: null,
    lastFollowupOutcomeAt: null,
    lastPrayerRequestedAt: null,
    followupStatus: "action_needed",
    assignedTo: ownerId,
    assignedToName: "Synthetic owner",
    attentionState: "needs_attention",
    followupUrgency: "ON_TRACK",
    followupOverdue: false,
    riskLevel: null,
    riskScore: null,
    needsFollowup: true,
    followupResolved: false,
    recommendedAction: null,
    priorityBand: "normal",
    priorityScore: 0,
    priorityReason: "Synthetic"
  };

  let protectedReads = 0;
  let legacyReads = 0;

  try {
    process.env.HOPE_API_KEY = apiKey;
    process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY =
      "true";
    process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT =
      "true";
    delete process.env.HOPE_SYNTHETIC_VISITOR_IDS;

    async function invoke(
      careView: boolean,
      ownershipVerified = true,
      currentCard: Card = card,
      actor: Staff = staff,
      key = apiKey
    ) {
      const context: any = {
        log: {
          warn() {},
          error() {},
          info() {}
        }
      };

      await getDashboardFollowups(context, {
        method: "GET",
        query: careView
          ? { careOwnershipOnly: "true" }
          : {},
        headers: {
          "x-api-key": key,
          "x-hope-staff-actor-id": actor.staffId
        }
      }, {
        readStaff: async () => actor,
        readPage: async () => ({
          items: [profile],
          cursor: null
        }),
        readVisitor: async id => ({
          visitorId: id,
          name: "Synthetic visitor",
          email: "synthetic@example.invalid",
          createdAt: stamp,
          updatedAt: stamp
        }),
        readCard: async () => currentCard,
        mayExposeProtected: async p => {
          assert.equal(p.visitorId, visitorId);
          protectedReads++;
          return ownershipVerified;
        },
        mayExposeLegacy: async () => {
          legacyReads++;
          return false;
        }
      });

      return context.res;
    }

    const result = await invoke(true);

    assert.equal(result.status, 200);
    assert.equal(result.body.count, 1);
    assert.equal(result.body.items[0].assignedTo, ownerId);

    assert.equal(
      result.body.items[0].careWorkflow,
      "consent_protected_care_ownership"
    );

    assert.equal(result.body.items[0].email, null);
    assert.equal(protectedReads, 1);
    assert.equal(legacyReads, 0);

    console.log("EXPLICIT_CARE_DASHBOARD_VIEW_VERIFIED=True");

    const normal = await invoke(false);

    assert.equal(normal.body.count, 0);
    assert.equal(protectedReads, 1);
    assert.equal(legacyReads, 1);

    console.log("EXISTING_TODAY_FEED_HOLD_PRESERVED=True");

    assert.equal((await invoke(true, false)).body.count, 0);

    assert.equal((await invoke(true, true, {
      ...card,
      assignedTo: "synthetic-other-owner"
    })).body.count, 0);

    assert.equal((await invoke(true, true, {
      ...card,
      followupResolved: true
    })).body.count, 0);

    console.log("UNVERIFIED_AND_CONFLICTING_OWNERSHIP_HIDDEN=True");

    const before = protectedReads;

    assert.equal((await invoke(
      true, true, card,
      { ...staff, status: "inactive" }
    )).status, 403);

    assert.equal((await invoke(
      true, true, card, staff, "incorrect-key"
    )).status, 401);

    assert.equal(protectedReads, before);

    console.log("DASHBOARD_STAFF_AUTHORIZATION_PRESERVED=True");

    process.env.HOPE_SYNTHETIC_VISITOR_IDS = visitorId;
    assert.equal((await invoke(true)).body.count, 0);
    assert.equal((await invoke(false)).body.count, 0);
    assert.equal(protectedReads, before);
    assert.equal(legacyReads, 1);
    delete process.env.HOPE_SYNTHETIC_VISITOR_IDS;

    delete process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;

    const disabled = await invoke(true);

    assert.equal(disabled.body.count, 0);
    assert.equal(protectedReads, before);

    console.log("DEFAULT_OFF_DASHBOARD_HOLD_PRESERVED=True");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});
