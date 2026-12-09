import {
  changeSixWeekFollowupStatus as changeStatusForAcceptance
} from "../src/services/followups/sixWeekVisitorFollowupCommands";

import {
  readSixWeekVisitorFollowup,
  readSixWeekVisitorFollowupQueue
} from "../src/services/followups/readSixWeekVisitorFollowups";
import type {
  FunctionVisitor
} from "../src/functions/_shared/visitorsRepository";

import {
  getFormationEventsTableClient,
  getFormationProfilesTableClient,
  getFormationProfileByVisitorId
} from "../src/functions/_shared/formation";
import {
  GlobalTimelineRepository
} from "../src/repositories/globalTimelineRepository";

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import type { TransactionAction } from "@azure/data-tables";
import { createIsolatedVisitorTestTable } from "./permanentVisitorIsolatedTestTable";
import { createPermanentVisitorConsentRepository } from "../src/repositories/permanentVisitorConsentRepository";
import { getTableClient } from "../src/functions/_shared/tableClient";
import { MinistryAreaEventsRepository } from "../src/repositories/ministryAreaEventsRepository";
import { SixWeekFollowupEventsRepository, toSixWeekFollowupEventEntity } from "../src/repositories/sixWeekFollowupEventsRepository";
import { assignSixWeekFollowupOwner, recordSixWeekTaskOutcome, readSixWeekTaskCapability, confirmHistoricalSixWeekCareOutcome } from "../src/services/followups/sixWeekVisitorFollowupCommands";
import { readSixWeekCareRecoveryStatus } from "../src/services/followups/readSixWeekCareRecoveryStatus";
import {
  PUBLIC_VISITOR_SYSTEM_ORIGIN,
  projectSixWeekVisitorFollowup,
  type SixWeekFollowupEvent
} from "../src/domain/followups/projectSixWeekVisitorFollowup";

const visitorId = "synthetic-148h11-visitor";
const submissionId = "synthetic-148h11-registration";
const visitDate = "2026-11-24";
const stamp = "2026-11-24T12:00:00.000Z";
const later = "2026-11-24T13:00:00.000Z";

for (const scenario of [
  "authorized_claim",
  "explicit_ministry_scope",
  "competing_claims",
  "pastor_and_leader_delegation",
  "competing_reassignments",
  "reassignment_withdrawal_race",
  "withdrawal_race",
  "cancellation_race",
  "task_without_contact",
  "task_resume_withdrawal_race",
  "task_withdrawal_race",
  "task_contact_recovery",
  "task_contact_week_six",
  "task_contact_controlled_retry",
  "task_contact_duplicate_race",
  "trusted_care_sync_pending",
  "care_sync_evidence_acknowledgement_lost",
  "care_sync_evidence_write_failure"
] as const) {
  test(`atomic Staff owner claim: ${scenario}`, async () => {
    const table = createIsolatedVisitorTestTable("VisitorFollowupEvents");

    const savedFlag = process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY;
    const savedCutover = process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER;
    const savedRecoveryFlag = process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS;

    process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY = "true";
    process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER = stamp;
    process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS =
      ["task_without_contact", "task_contact_controlled_retry", "task_contact_duplicate_race",
        "trusted_care_sync_pending", "care_sync_evidence_acknowledgement_lost",
        "care_sync_evidence_write_failure"].includes(scenario) ? "true" : "false";

    try {
      await table.createTable();

      try {
        const authority = createPermanentVisitorConsentRepository(table, true);
        const repository = new SixWeekFollowupEventsRepository(table);

        assert.equal((await authority.apply(visitorId, {
          kind: "new_profile",
          evidenceId: submissionId,
          initialConsent: true
        })).status, "committed");

        const planEvent: SixWeekFollowupEvent = {
          visitorId,
          eventId: `evt-public-${submissionId}`,
          type: "six_week_followup.plan_started",
          occurredAt: stamp,
          actorId: PUBLIC_VISITOR_SYSTEM_ORIGIN,
          data: {
            firstVisitDate: visitDate,
            ownerStaffId: null,
            contactConsent: true,
            preferredContactMethod: null
          }
        };

        assert.equal(await authority.appendPublicEnrollment({
          visitorId, submissionId, visitDate,
          serviceId: `visit-${visitDate}`
        }, planEvent), "enrolled");

        function claim(actorId: string, active = true) {
          return assignSixWeekFollowupOwner({
            visitorId, actorId, ownerStaffId: actorId
          }, {
            repository,
            now: () => later,
            newEventId: () => `claim-${actorId}`,
            readActor: async id => ({
              staffId: id,
              status: active ? "active" : "inactive"
            }),
            readAssignee: async id => ({
              staffId: id,
              status: "active"
            })
          });
        }

        const ownerEvent: SixWeekFollowupEvent = {
          visitorId,
          eventId: "synthetic-owner-claim",
          type: "six_week_followup.owner_assigned",
          actorId: "synthetic-staff-a",
          occurredAt: later,
          data: { ownerStaffId: "synthetic-staff-a" }
        };

        if (scenario === "explicit_ministry_scope") {
          const areaId = "synthetic-area-a";
          const leaderId = "synthetic-leader";
          const pastorId = "synthetic-pastor";
          const staffId = "synthetic-staff-a";
          const nextStaffId = "synthetic-staff-b";
          const roster = [{
            ministryAreaId: areaId, displayName: "Synthetic Area",
            status: "active" as const, leaderStaffId: leaderId,
            leaderStaffIds: [leaderId], createdAt: stamp, updatedAt: stamp,
            lastEventId: "synthetic-area-event"
          }];
          let eventNumber = 0;
          function assign(
            actorId: string,
            role: "pastor" | "ministry_leader" | "staff",
            ownerStaffId: string,
            expectedLastEventId: string,
            responsibleMinistryAreaId?: string,
            assigneeArea = areaId
          ) {
            return assignSixWeekFollowupOwner({
              visitorId, actorId, ownerStaffId, expectedLastEventId, responsibleMinistryAreaId
            }, {
              repository,
              now: () => later,
              newEventId: () => `scoped-owner-${++eventNumber}`,
              readActor: async id => ({
                staffId: id, status: "active",
                roleLabel: role === "pastor" ? "Pastor" :
                  role === "ministry_leader" ? "Ministry Leader" : "Care Team Staff"
              }),
              readAssignee: async id => ({
                staffId: id, status: "active", ministryAreaId: assigneeArea
              }),
              trustedMinistryActor: {
                verifiedStaffId: actorId, role, active: true,
                ledMinistryAreaIds: role === "ministry_leader" ? [areaId] : [],
                assignedVisitorIds: []
              },
              readMinistryAreas: async () => roster
            });
          }
          assert.equal((await assign(staffId, "staff", staffId, planEvent.eventId, areaId)).accepted, false);
          assert.equal((await assign(leaderId, "ministry_leader", staffId, planEvent.eventId, areaId)).accepted, false);
          assert.equal((await assign(pastorId, "pastor", staffId, planEvent.eventId)).accepted, false);
          // Preserve ordinary pilot behavior for unscoped plans.
          const legacy = await claim(staffId);
          assert(legacy.accepted);
          assert.equal(legacy.plan.responsibleMinistryAreaId, null);
          const scoped = await assign(pastorId, "pastor", staffId, legacy.plan.lastEventId, areaId);
          assert(scoped.accepted);
          assert.equal(scoped.plan.responsibleMinistryAreaId, areaId);
          assert.equal(scoped.plan.ownerStaffId, staffId);
          assert.equal((await claim(nextStaffId)).accepted, false);
          assert.equal((await assign(leaderId, "ministry_leader", nextStaffId, scoped.plan.lastEventId, areaId, "other-area")).accepted, false);
          const reassigned = await assign(leaderId, "ministry_leader", nextStaffId, scoped.plan.lastEventId);
          assert(reassigned.accepted);
          assert.equal(reassigned.plan.ownerStaffId, nextStaffId);
          assert.equal(reassigned.plan.responsibleMinistryAreaId, areaId);
          assert.equal((await assign(pastorId, "pastor", staffId, scoped.plan.lastEventId, areaId)).accepted, false);
          const persisted = await repository.listByVisitor(visitorId);
          assert.equal(projectSixWeekVisitorFollowup(persisted)?.responsibleMinistryAreaId, areaId);
          assert.equal(persisted.filter(event => event.type === "six_week_followup.owner_assigned").length, 3);

          const staffActor = {
            verifiedStaffId: nextStaffId, role: "staff" as const, active: true,
            ledMinistryAreaIds: [], assignedVisitorIds: []
          };
          const taskDependencies = {
            repository,
            trustedMinistryActor: staffActor,
            readActor: async (id: string) => ({ staffId: id, status: "active" as const, roleLabel: "Staff" }),
            readRegistrationConsent: async () => {
              const current = await authority.read(visitorId);
              return current.status === "ready" && current.state.effective === "granted" && !current.state.pending
                ? "granted" as const : "pending_verification" as const;
            },
            readConsentAuthority: (id: string) => authority.read(id),
            now: () => "2026-11-24T14:00:00.000Z",
            newEventId: () => "synthetic-scoped-task"
          };
          const capability = await readSixWeekTaskCapability(reassigned.plan, staffActor, taskDependencies);
          assert(capability);
          assert.deepEqual(capability.weekNumbers, [1, 2, 3, 4, 5, 6]);
          assert.equal(capability.expectedConsentRevision, 1);
          assert.equal(await readSixWeekTaskCapability(reassigned.plan, {
            ...staffActor, verifiedStaffId: staffId
          }, taskDependencies), null);
          assert.equal(await readSixWeekTaskCapability(reassigned.plan, {
            ...staffActor, role: "ministry_leader", ledMinistryAreaIds: ["other-area"]
          }, taskDependencies), null);
          for (const consent of ["declined", "pending_verification", "unknown", "not_initialized"] as const) {
            assert.equal(await readSixWeekTaskCapability(reassigned.plan, staffActor, {
              ...taskDependencies, readRegistrationConsent: async () => consent
            }), null);
          }
          await assert.rejects(() => readSixWeekTaskCapability(reassigned.plan, staffActor, {
            ...taskDependencies, readRegistrationConsent: async () => "unavailable"
          }), /Task consent authority unavailable/);
          assert.equal(await readSixWeekTaskCapability({ ...reassigned.plan, status: "cancelled" }, staffActor, taskDependencies), null);
          assert.equal(await readSixWeekTaskCapability(reassigned.plan, staffActor, {
            ...taskDependencies, repository: { listByVisitor: repository.listByVisitor.bind(repository), append: repository.append.bind(repository) }
          }), null);
          const taskInput = {
            visitorId, actorId: nextStaffId, weekNumber: 1, disposition: "completed" as const,
            contactMethod: "none" as const, outcome: "Synthetic task",
            expectedLastEventId: capability.expectedLastEventId,
            expectedConsentRevision: capability.expectedConsentRevision
          };
          assert.equal((await recordSixWeekTaskOutcome({
            ...taskInput, expectedConsentRevision: 2
          }, taskDependencies)).status, 409);
          const completed = await recordSixWeekTaskOutcome(taskInput, taskDependencies);
          assert(completed.accepted);
          assert.equal((await recordSixWeekTaskOutcome({ ...taskInput, weekNumber: 2 }, taskDependencies)).status, 409);

          const nextCapability = await readSixWeekTaskCapability(completed.plan, staffActor, taskDependencies);
          assert(nextCapability);
          assert.equal((await recordSixWeekTaskOutcome({
            ...taskInput, ...nextCapability
          }, taskDependencies)).status, 409);
          const ownershipChanged = await assignSixWeekFollowupOwner({
            visitorId, actorId: leaderId, ownerStaffId: staffId,
            expectedLastEventId: completed.plan.lastEventId
          }, {
            repository,
            trustedMinistryActor: { verifiedStaffId: leaderId, role: "ministry_leader", active: true,
              ledMinistryAreaIds: [areaId], assignedVisitorIds: [] },
            readActor: async id => ({ staffId: id, status: "active", roleLabel: "Ministry Leader" }),
            readAssignee: async id => ({ staffId: id, status: "active", ministryAreaId: areaId }),
            readMinistryAreas: async () => roster,
            now: () => "2026-11-24T15:00:00.000Z", newEventId: () => "synthetic-reassignment"
          });
          assert(ownershipChanged.accepted);
          assert.equal((await recordSixWeekTaskOutcome({
            ...taskInput, weekNumber: 2, ...nextCapability
          }, taskDependencies)).accepted, false);

          const newActor = { ...staffActor, verifiedStaffId: staffId };
          const currentCapability = await readSixWeekTaskCapability(ownershipChanged.plan, newActor, taskDependencies);
          assert(currentCapability);
          assert.equal((await authority.apply(visitorId, {
            kind: "public_request", expectedRevision: 1,
            requestId: "synthetic-withdrawal", requestedConsent: false
          })).status, "committed");
          assert.equal((await recordSixWeekTaskOutcome({
            ...taskInput, actorId: staffId, weekNumber: 2, ...currentCapability
          }, { ...taskDependencies, trustedMinistryActor: newActor })).accepted, false);
          assert.equal(await readSixWeekTaskCapability(ownershipChanged.plan, newActor, {
            ...taskDependencies, trustedMinistryActor: newActor
          }), null);
        } else if (scenario === "trusted_care_sync_pending" ||
                   scenario === "care_sync_evidence_acknowledgement_lost" ||
                   scenario === "care_sync_evidence_write_failure") {
          const actorId = "synthetic-staff-a";
          const claimed = await claim(actorId);
          assert(claimed.accepted);
          const actor = {
            verifiedStaffId: actorId, role: "staff" as const, active: true,
            ledMinistryAreaIds: [], assignedVisitorIds: []
          };
          const dependencies = {
            repository,
            trustedMinistryActor: actor,
            readActor: async (id: string) => ({ staffId: id, status: "active" as const, roleLabel: "Staff" }),
            readRegistrationConsent: async () => "granted" as const,
            readConsentAuthority: (id: string) => authority.read(id),
            now: () => "2026-11-24T14:00:00.000Z",
            newEventId: () => "synthetic-pending-task",
            recordCareEvent: async () => {
              if (scenario === "trusted_care_sync_pending") {
                throw new Error("Synthetic Care outage");
              }
            }
          };
          const capability = await readSixWeekTaskCapability(claimed.plan, actor, dependencies);
          assert(capability);
          const input = {
            visitorId, actorId, weekNumber: 1, disposition: "completed" as const,
            contactMethod: "call" as const, outcome: "Synthetic outcome",
            expectedLastEventId: capability.expectedLastEventId,
            expectedConsentRevision: capability.expectedConsentRevision
          };
          const prototype = Object.getPrototypeOf(table) as typeof table;
          const originalUpdate = prototype.updateEntity;
          let evidenceWriteAttempted = false;
          if (scenario !== "trusted_care_sync_pending") {
            prototype.updateEntity = async function (
              this: typeof table, ...args: Parameters<typeof originalUpdate>
            ) {
              if (this.url === table.url &&
                  args[0].partitionKey === visitorId &&
                  args[0].rowKey === "1000__task-01-outcome" &&
                  "careSyncStatus" in args[0]) {
                evidenceWriteAttempted = true;
                if (scenario === "care_sync_evidence_acknowledgement_lost") {
                  await originalUpdate.apply(this, args);
                }
                throw new Error("Synthetic acknowledgement failure");
              }
              return originalUpdate.apply(this, args);
            };
          }
          let result;
          try {
            result = await recordSixWeekTaskOutcome(input, dependencies);
          } finally {
            prototype.updateEntity = originalUpdate;
          }
          if (scenario === "care_sync_evidence_acknowledgement_lost") {
            assert.equal(result.accepted, true);
            assert.equal(evidenceWriteAttempted, true);
          } else {
            assert.equal(result.accepted, false);
            if (result.accepted) throw new Error("Expected synchronization failure");
            assert.equal(result.status, 503);
            assert.equal(result.taskCommitted, true);
            assert.equal(result.careSynchronizationPending, true);
            if (scenario === "care_sync_evidence_write_failure") {
              assert.equal(evidenceWriteAttempted, true);
            }
          }
          const persisted = await repository.listByVisitor(visitorId);
          const taskEvent = persisted.find(event => event.eventId === "synthetic-pending-task");
          assert(taskEvent);
          assert.equal(persisted.filter(event => event.eventId === taskEvent.eventId).length, 1);
          assert.equal(projectSixWeekVisitorFollowup(persisted)?.tasks[0].status, "completed");
          const restartedRepository = new SixWeekFollowupEventsRepository(table);
          assert.equal(
            await restartedRepository.inspectCareSyncEvidence(taskEvent),
            scenario === "care_sync_evidence_acknowledgement_lost" ? "complete" : "review_required"
          );
          const raw = await table.getEntity<{ careSyncStatus: string }>(
            visitorId, "1000__task-01-outcome"
          );
          assert.equal(raw.careSyncStatus,
            scenario === "care_sync_evidence_acknowledgement_lost" ? "complete" : "pending");
          const pastor = { ...actor, role: "pastor" as const };
          const expectedRecoveryStatus = {
            tasks: [{
              weekNumber: 1,
              status: scenario === "care_sync_evidence_acknowledgement_lost"
                ? "review_required" : "pending",
              receipt: scenario === "care_sync_evidence_acknowledgement_lost"
                ? "complete" : "pending",
              reviewRequired: true
            }]
          };
          assert.deepEqual(
            await readSixWeekCareRecoveryStatus(visitorId, pastor, restartedRepository),
            expectedRecoveryStatus
          );
          assert.deepEqual(
            await readSixWeekCareRecoveryStatus(visitorId, pastor, restartedRepository),
            expectedRecoveryStatus
          );
          await assert.rejects(readSixWeekCareRecoveryStatus(visitorId, actor, restartedRepository));
          assert.equal((await table.getEntity<{ careSyncStatus: string }>(
            visitorId, "1000__task-01-outcome"
          )).etag, raw.etag);
          const trustedRetry = await recordSixWeekTaskOutcome(input, dependencies);
          assert.equal(trustedRetry.accepted, false);
          if (trustedRetry.accepted) throw new Error("Expected review hold");
          assert.equal(trustedRetry.status, 409);
          assert.match(trustedRetry.error, /requires review/);
          if (scenario === "trusted_care_sync_pending") {
            const restarted = spawnSync(process.execPath, [
              "-e",
              `const { createIsolatedVisitorTestTable } = require(process.argv[1]);
               const { SixWeekFollowupEventsRepository } = require(process.argv[2]);
               const repository = new SixWeekFollowupEventsRepository(createIsolatedVisitorTestTable("VisitorFollowupEvents"));
               repository.inspectCareSyncEvidence(JSON.parse(process.argv[3]))
                 .then(result => console.log(result))
                 .catch(error => { console.error(error.message); process.exitCode = 1; });`,
              require.resolve("./permanentVisitorIsolatedTestTable"),
              require.resolve("../src/repositories/sixWeekFollowupEventsRepository"),
              JSON.stringify(taskEvent)
            ], { encoding: "utf8" });
            assert.equal(restarted.status, 0, restarted.stderr);
            assert.equal(restarted.stdout.trim(), "review_required");
            const { etag, timestamp, careSyncStatus, ...legacyRow } = raw;
            assert(etag);
            await table.updateEntity({
              ...legacyRow,
              partitionKey: visitorId,
              rowKey: "1000__task-01-outcome"
            }, "Replace", { etag });
            assert.equal(await restartedRepository.inspectCareSyncEvidence(taskEvent), "review_required");
            assert.deepEqual(await readSixWeekCareRecoveryStatus(visitorId, pastor, restartedRepository), {
              tasks: [{ weekNumber: 1, status: "review_required", receipt: "missing", reviewRequired: true }]
            });
            await table.updateEntity({
              partitionKey: visitorId,
              rowKey: "1000__task-01-outcome",
              careSyncStatus: "invalid"
            }, "Merge");
            await assert.rejects(restartedRepository.inspectCareSyncEvidence(taskEvent));
            await assert.rejects(readSixWeekCareRecoveryStatus(visitorId, pastor, restartedRepository));
          }
        } else if (scenario === "authorized_claim") {
          const inactive = await claim("synthetic-inactive", false);
          assert.equal(inactive.accepted, false);

          const result = await claim("synthetic-staff-a");

          assert.equal(result.accepted, true);
          if (result.accepted) {
            assert.equal(result.plan.ownerStaffId, "synthetic-staff-a");
          }

          const second = await claim("synthetic-staff-b");
          assert.equal(second.accepted, false);

          const events = await repository.listByVisitor(visitorId);
          assert.equal(events.filter(e =>
            e.type === "six_week_followup.owner_assigned"
          ).length, 1);

        } else if (
          (scenario === "task_without_contact" || scenario === "task_resume_withdrawal_race") ||
          scenario === "task_withdrawal_race" ||
          scenario === "task_contact_recovery" ||
          scenario === "task_contact_week_six" ||
          scenario === "task_contact_controlled_retry" ||
          scenario === "task_contact_duplicate_race"
        ) {
          const actorId = "synthetic-staff-a";

          const queueAsOf = "2026-11-24T14:00:00.000Z";

          const changeStatus = (
            action: "pause" | "resume",
            staffId: string = actorId
          ) => changeStatusForAcceptance({
            visitorId,
            actorId: staffId,
            action,
            reason: action === "pause" ? "Synthetic pause" : null
          }, {
            repository,
            readActor: async id => ({
              staffId: id,
              status: "active" as const
            }),
            now: () => action === "pause"
              ? "2026-11-24T13:20:00.000Z"
              : "2026-11-24T13:30:00.000Z",
            newEventId: () => `synthetic-status-${action}`
          });
          let visitorReads = 0;

          const queueDependencies = {
            repository,
            getVisitor: async () => {
              visitorReads++;
              const visitor: FunctionVisitor = {
                visitorId,
                name: "Synthetic visitor",
                email: "synthetic@example.invalid",
                phone: "5550100",
                createdAt: queueAsOf,
                updatedAt: queueAsOf
              };

              return visitor;
            }
          };

          if ((scenario === "task_without_contact" || scenario === "task_resume_withdrawal_race") ||
              scenario === "task_withdrawal_race") {

            const unclaimed = await readSixWeekVisitorFollowup(
              visitorId, queueAsOf, { repository }
            );

            assert.equal(unclaimed?.status, "active");
            assert.equal(
              unclaimed?.staffWorkflow,
              "consent_protected_public"
            );
            assert.equal(unclaimed?.needsOwner, true);

            const queue = await readSixWeekVisitorFollowupQueue(
              queueAsOf, queueDependencies
            );

            assert.equal(queue.count, 1);
            assert.equal(queue.needsOwner, 1);
            assert.equal(queue.items[0].visitorId, visitorId);
            assert.equal(visitorReads, 1);

            console.log("UNCLAIMED_PUBLIC_PLAN_VISIBLE=True");
          }

          assert.equal((await claim(actorId)).accepted, true);

          if ((scenario === "task_without_contact" || scenario === "task_resume_withdrawal_race")) {
            const claimed = await readSixWeekVisitorFollowup(
              visitorId, queueAsOf, { repository }
            );

            assert.equal(claimed?.ownerStaffId, actorId);
            assert.equal(
              claimed?.staffWorkflow,
              "consent_protected_public"
            );
            assert.equal(claimed?.needsOwner, false);

            const queue = await readSixWeekVisitorFollowupQueue(
              queueAsOf, queueDependencies
            );

            assert.equal(queue.count, 1);
            assert.equal(queue.needsOwner, 0);
            assert.equal(queue.items[0].plan.ownerStaffId, actorId);

            console.log("CLAIMED_PUBLIC_PLAN_VISIBLE=True");

            const paused = await changeStatus("pause");
            assert.equal(paused.accepted, true);
            if (paused.accepted) {
              assert.equal(paused.plan.status, "paused");
            }

            const pausedPlan = await readSixWeekVisitorFollowup(
              visitorId, queueAsOf, { repository }
            );

            assert.equal(pausedPlan?.status, "paused");
            assert.equal(
              pausedPlan?.staffWorkflow,
              "consent_protected_public"
            );

            assert.equal(
              (await changeStatus("resume", "other-staff")).accepted,
              false
            );

            if (scenario === "task_resume_withdrawal_race") {
              const raceTable =
                createIsolatedVisitorTestTable("VisitorFollowupEvents");

              const { createPermanentVisitorConsentRepository } =
                await import("../src/repositories/permanentVisitorConsentRepository");

              const raceAuthority =
                createPermanentVisitorConsentRepository(raceTable, true);

              const prototype = Object.getPrototypeOf(raceTable) as typeof raceTable;

              const originalSubmit = prototype.submitTransaction;

              let injected = false;
              let withdrawalCommitted = false;

              prototype.submitTransaction = async function(
                this: typeof raceTable,
                ...args: Parameters<typeof originalSubmit>
              ) {
                const resumeWrite = args[0].some(action =>
                  action[0] === "create" &&
                  typeof action[1] === "object" &&
                  action[1] !== null &&
                  "type" in action[1] &&
                  action[1].type === "six_week_followup.plan_resumed" &&
                  action[1].partitionKey === visitorId
                );

                if (!injected && resumeWrite) {
                  injected = true;

                  const withdrawal = await raceAuthority.apply(
                    visitorId,
                    {
                      kind: "public_request",
                      expectedRevision: 1,
                      requestId: "synthetic-resume-race-withdrawal",
                      requestedConsent: false
                    }
                  );

                  withdrawalCommitted =
                    withdrawal.status === "committed";
                }

                return originalSubmit.apply(this, args);
              };

              try {
                const result = await changeStatus("resume");

                assert.equal(injected, true);
                assert.equal(withdrawalCommitted, true);
                assert.equal(result.accepted, false);

                if (!result.accepted) {
                  assert.equal(result.status, 409);
                }
              } finally {
                prototype.submitTransaction = originalSubmit;
              }

              const events = await repository.listByVisitor(visitorId);

              assert.equal(events.filter(event =>
                event.type === "six_week_followup.plan_resumed"
              ).length, 0);

              assert.equal(
                projectSixWeekVisitorFollowup(events)?.status,
                "paused"
              );

              await assert.rejects(
                readSixWeekVisitorFollowup(
                  visitorId, queueAsOf, { repository }
                )
              );

              console.log("CONCURRENT_RESUME_WITHDRAWAL_DENIED=True");
              return;
            }

            const resumed = await changeStatus("resume");

            assert.equal(resumed.accepted, true);
            if (resumed.accepted) {
              assert.equal(resumed.plan.status, "active");
              assert.equal(resumed.plan.ownerStaffId, actorId);
            }

            assert.equal(
              (await changeStatus("resume")).accepted,
              false
            );

            console.log("AUTHORIZED_PAUSE_RESUME_VERIFIED=True");
          }

          const taskStamp = "2026-11-24T14:00:00.000Z";
          let careWrites = 0;

          function recordTask(
            weekNumber: number,
            contactMethod: "none" | "call" | "in_person",
            actor = actorId,
            disposition: "completed" | "skipped" = "completed",
            careOutcome?: "connected" | "closed"
          ) {
            return recordSixWeekTaskOutcome({
              visitorId,
              actorId: actor,
              weekNumber,
              disposition,
              contactMethod,
              outcome: "Synthetic outcome",
              notes: null,
              careOutcome
            }, {
              repository,
              now: () =>
                scenario === "task_contact_week_six" && weekNumber === 6
                  ? "2026-11-24T15:00:00.000Z"
                  : taskStamp,
              newEventId: () => `synthetic-task-${weekNumber}`,
              readActor: async id => ({
                staffId: id,
                status: "active"
              }),
              ...(scenario === "task_contact_recovery" || scenario === "task_contact_week_six" ||
                  scenario === "task_contact_controlled_retry" ? {} : {
                recordCareEvent: async () => {
                  careWrites++;
                  throw Error("Unexpected Care contact write");
                }
              })
            });
          }

          if (scenario === "task_without_contact") {
            repository.completeCareSyncEvidence = async () => {
              throw new Error("No-contact tasks must not access receipt completion");
            };
            const unauthorized = await recordTask(
              1, "none", "synthetic-staff-b"
            );

            assert.equal(unauthorized.accepted, false);

            const first = await recordTask(1, "none");
            assert.equal(first.accepted, true);

            if (first.accepted) {
              assert.equal(first.plan.tasks[0].status, "completed");
            }

            const replay = await recordTask(1, "none");
            assert.equal(replay.accepted, true);

            if (replay.accepted) {
              assert.equal(replay.created, false);
            }

            const second = await recordTask(
              2, "none", actorId, "skipped"
            );

            assert.equal(second.accepted, true);

            if (second.accepted) {
              assert.equal(second.plan.tasks[1].status, "skipped");
            }

            const events = await repository.listByVisitor(visitorId);

            assert.equal(events.filter(e =>
              e.type === "six_week_followup.task_completed" ||
              e.type === "six_week_followup.task_skipped"
            ).length, 2);
            for (const week of ["01", "02"]) {
              const row = await table.getEntity<{ careSyncStatus?: string }>(
                visitorId, `1000__task-${week}-outcome`
              );
              assert.equal(row.careSyncStatus, undefined);
            }

          } else if (scenario === "task_contact_duplicate_race") {
            process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY = "false";
            let careAttempts = 0;
            const racingRepository = {
              listByVisitor: repository.listByVisitor.bind(repository),
              append: async (event: SixWeekFollowupEvent) => {
                assert.equal(await repository.append(event), true);
                return false;
              }
            };
            let raced;
            try {
              raced = await recordSixWeekTaskOutcome({
                visitorId, actorId, weekNumber: 1, disposition: "completed",
                contactMethod: "call", outcome: "Synthetic outcome"
              }, {
                repository: racingRepository,
                readActor: async id => ({ staffId: id, status: "active" }),
                now: () => taskStamp, newEventId: () => "synthetic-racing-task",
                recordCareEvent: async () => { careAttempts++; }
              });
            } finally {
              process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY = "true";
            }
            assert.equal(raced.accepted, false);
            if (raced.accepted) throw new Error("Expected review hold");
            assert.equal(raced.status, 409);
            assert.match(raced.error, /requires review/);
            assert.equal(careAttempts, 0);
            const events = await repository.listByVisitor(visitorId);
            assert.equal(events.filter(event => event.eventId === "synthetic-racing-task").length, 1);
            assert.equal(projectSixWeekVisitorFollowup(events)?.tasks[0].status, "completed");
          } else if (
            scenario === "task_contact_recovery" ||
            scenario === "task_contact_week_six" ||
            scenario === "task_contact_controlled_retry"
          ) {
            const care = getFormationEventsTableClient();
            const profiles = getFormationProfilesTableClient();

            for (const client of [care, profiles]) {
              const endpoint = new URL(client.url);

              assert.equal(endpoint.hostname, "127.0.0.1");
              assert.equal(
                endpoint.port, process.env.HOPE_VISITOR_133_PORT
              );
            }

            await care.createTable();

            try {
              await profiles.createTable();

              try {
                if (scenario === "task_contact_controlled_retry") {
                  const first = await recordTask(1, "call");
                  assert(first.accepted);
                  const taskKey = "1000__task-01-outcome";
                  const taskBefore = await table.getEntity<{ careSyncStatus: string }>(visitorId, taskKey);
                  assert.equal(taskBefore.careSyncStatus, "complete");
                  const careKey = `${taskStamp}__synthetic-task-1:care-contact`;
                  await care.getEntity(visitorId, careKey);
                  const originalPlanEvents = await repository.listByVisitor(visitorId);
                  const originalProfile = await getFormationProfileByVisitorId(profiles, visitorId);
                  const originalTimeline = await new GlobalTimelineRepository().read(200);
                  await care.deleteEntity(visitorId, careKey);
                  for (let attempt = 0; attempt < 2; attempt++) {
                    const retry = await recordTask(1, "call");
                    assert.equal(retry.accepted, false);
                    if (retry.accepted) throw new Error("Expected review hold");
                    assert.equal(retry.status, 409);
                    assert.match(retry.error, /requires review/);
                  }
                  await assert.rejects(care.getEntity(visitorId, careKey),
                    (error: { statusCode?: number }) => error.statusCode === 404);
                  assert.deepEqual(await repository.listByVisitor(visitorId), originalPlanEvents);
                  assert.deepEqual(await getFormationProfileByVisitorId(profiles, visitorId), originalProfile);
                  assert.deepEqual(await new GlobalTimelineRepository().read(200), originalTimeline);
                  assert.equal((await table.getEntity(visitorId, taskKey)).etag, taskBefore.etag);
                  assert.equal(projectSixWeekVisitorFollowup(originalPlanEvents)?.tasks[0].status, "completed");
                  const oldTask: SixWeekFollowupEvent = {
                    visitorId, eventId: "synthetic-old-week-six", actorId,
                    type: "six_week_followup.task_completed", occurredAt: taskStamp,
                    data: { weekNumber: 6, contactMethod: "call", outcome: "Historical outcome",
                      notes: null, careOutcome: null }
                  };
                  await table.createEntity(toSixWeekFollowupEventEntity(oldTask));
                  let historicalCareWrites = 0;
                  const confirm = () => confirmHistoricalSixWeekCareOutcome({
                    visitorId, actorId, weekNumber: 6, careOutcome: "connected"
                  }, {
                    repository, readActor: async id => ({ staffId: id, status: "active" }),
                    recordCareEvent: async () => { historicalCareWrites++; }
                  });
                  const beforeConfirm = await repository.listByVisitor(visitorId);
                  const firstConfirmation = await confirm();
                  assert.equal(firstConfirmation.accepted, false);
                  if (firstConfirmation.accepted) throw new Error("Expected review hold");
                  assert.equal(firstConfirmation.status, 409);
                  assert.match(firstConfirmation.error, /requires review/);
                  assert.deepEqual(await repository.listByVisitor(visitorId), beforeConfirm);
                  assert.equal(await repository.append({
                    visitorId, eventId: "synthetic-existing-confirmation", actorId,
                    type: "six_week_followup.task_care_outcome_recorded", occurredAt: "2026-11-24T15:00:00.000Z",
                    data: { weekNumber: 6, careOutcome: "connected", notes: null }
                  }), true);
                  const priorHistory = await repository.listByVisitor(visitorId);
                  const repeatedConfirmation = await confirm();
                  assert.equal(repeatedConfirmation.accepted, false);
                  if (repeatedConfirmation.accepted) throw new Error("Expected review hold");
                  assert.equal(repeatedConfirmation.status, 409);
                  assert.match(repeatedConfirmation.error, /requires review/);
                  assert.equal(historicalCareWrites, 0);
                  assert.deepEqual(await repository.listByVisitor(visitorId), priorHistory);
                  assert.deepEqual(await getFormationProfileByVisitorId(profiles, visitorId), originalProfile);
                  assert.deepEqual(await new GlobalTimelineRepository().read(200), originalTimeline);
                  await assert.rejects(care.getEntity(visitorId, `${taskStamp}__synthetic-old-week-six:care-contact`),
                    (error: { statusCode?: number }) => error.statusCode === 404);
                  return;
                }
                if (scenario === "task_contact_week_six") {
                  // Complete the earlier weeks using the
                  // existing consent-protected Staff command.
                  for (let week = 1; week <= 4; week++) {
                    assert.equal(
                      (await recordTask(week, "none")).accepted,
                      true
                    );
                  }

                  const inPerson =
                    await recordTask(5, "in_person");

                  assert.equal(inPerson.accepted, true);

                  const originalProfile =
                    await getFormationProfileByVisitorId(
                      profiles, visitorId
                    );

                  assert.equal(
                    originalProfile?.lastFollowupContactedAt,
                    taskStamp
                  );

                  // Inject a real concurrent profile update
                  // immediately before the conditional write.
                  const prototype =
                    Object.getPrototypeOf(profiles) as typeof profiles;

                  const originalUpdate = prototype.updateEntity;
                  let concurrentUpdateInjected = false;

                  prototype.updateEntity = async function (
                    this: typeof profiles,
                    ...args: Parameters<typeof originalUpdate>
                  ) {
                    if (!concurrentUpdateInjected &&
                        this.url === profiles.url &&
                        args[0].partitionKey === "VISITOR" &&
                        args[0].rowKey === visitorId) {

                      // The six-week transaction must already
                      // be durable before a Care profile race
                      // is introduced.
                      const committedEvents =
                        await repository.listByVisitor(visitorId);

                      const committedWeekSix =
                        committedEvents.filter(event =>
                          event.type ===
                            "six_week_followup.task_completed" &&
                          event.data.weekNumber === 6 &&
                          event.eventId === "synthetic-task-6"
                        );

                      assert.equal(committedWeekSix.length, 1);

                      console.log(
                        "WEEK_SIX_DURABLE_BEFORE_PROFILE_RACE=True"
                      );

                      concurrentUpdateInjected = true;

                      const concurrentEdit = {
                        partitionKey: "VISITOR",
                        rowKey: visitorId,
                        displayName: "Concurrent synthetic edit"
                      };

                      // Target the actual profile table,
                      // not whichever client was intercepted.
                      await originalUpdate.call(
                        profiles, concurrentEdit, "Merge"
                      );
                    }

                    return originalUpdate.apply(this, args);
                  };

                  try {
                    const first = await recordTask(
                      6, "call", actorId,
                      "completed", "connected"
                    );

                    assert.equal(first.accepted, false);

                    if (!first.accepted) {
                      assert.equal(first.status, 503);
                    }

                    assert.equal(concurrentUpdateInjected, true);
                  } finally {
                    prototype.updateEntity = originalUpdate;
                  }

                  const durableEvents =
                    await repository.listByVisitor(visitorId);

                  const defaultProjection =
                    projectSixWeekVisitorFollowup(durableEvents);

                  const durablePlan = projectSixWeekVisitorFollowup(
                    durableEvents,
                    "2026-11-24T15:00:00.000Z"
                  );

                  // Synthetic status-only diagnostics.
                  if (durablePlan?.status !== "completed" ||
                      defaultProjection?.status !== durablePlan.status) {
                    console.log("WEEK_SIX_DIAGNOSTIC=" +
                      JSON.stringify({
                        defaultStatus: defaultProjection?.status,
                        explicitStatus: durablePlan?.status,
                        completedTaskCount:
                          durablePlan?.completedTaskCount,
                        remainingTaskCount:
                          durablePlan?.remainingTaskCount,
                        tasks: durablePlan?.tasks.map(task => ({
                          week: task.weekNumber,
                          status: task.status
                        })),
                        events: durableEvents.map(event => ({
                          type: event.type,
                          week: event.data.weekNumber ?? null,
                          occurredAt: event.occurredAt
                        }))
                      }));
                  }

                  assert.equal(durablePlan?.status, "completed");
                  assert.equal(durablePlan.completedTaskCount, 6);
                  assert.equal(durablePlan.remainingTaskCount, 0);
                  assert.equal(durablePlan.nextTask, null);

                  // Retry must work even though the plan
                  // is already completed.
                  const retry = await recordTask(
                    6, "call", actorId,
                    "completed", "connected"
                  );

                  assert.equal(retry.accepted, true);

                  if (retry.accepted) {
                    assert.equal(retry.created, false);
                    assert.equal(retry.plan.status, "completed");
                    assert.equal(
                      retry.plan.tasks[5].careOutcome,
                      "connected"
                    );
                  }

                  const repaired =
                    await getFormationProfileByVisitorId(
                      profiles, visitorId
                    );

                  assert.equal(
                    repaired?.displayName,
                    "Concurrent synthetic edit"
                  );

                  assert.equal(
                    repaired?.lastFollowupContactedAt,
                    "2026-11-24T15:00:00.000Z"
                  );

                  const expectedIds = [
                    "synthetic-task-5:care-contact",
                    "synthetic-task-6:care-contact",
                    "synthetic-task-6:care-outcome"
                  ];

                  const page =
                    await new GlobalTimelineRepository().read(200);

                  for (const eventId of expectedIds) {
                    assert.equal(page.items.filter(item =>
                      item.eventId === eventId
                    ).length, 1);
                  }

                  // Repeating the completed outcome must
                  // not duplicate any Care records.
                  assert.equal((await recordTask(
                    6, "call", actorId,
                    "completed", "connected"
                  )).accepted, true);

                  const careRows: string[] = [];

                  for await (const row of care.listEntities()) {
                    careRows.push(String(row.idempotencyKey));
                  }

                  assert.deepEqual(
                    careRows.sort(),
                    [...expectedIds].sort()
                  );

                  await assert.rejects(
                    repository.append(ownerEvent)
                  );

                  return;
                }

                repository.completeCareSyncEvidence = async () => {
                  throw new Error("Disabled feature must not access receipt completion");
                };
                const originalAppend =
                  GlobalTimelineRepository.prototype.append;

                let injected = false;

                GlobalTimelineRepository.prototype.append =
                  async function () {
                    injected = true;
                    throw Error("Synthetic timeline outage");
                  };

                try {
                  const first = await recordTask(1, "call");

                  assert.equal(first.accepted, false);
                  if (!first.accepted) {
                    assert.equal(first.status, 503);
                  }

                  assert.equal(injected, true);
                } finally {
                  GlobalTimelineRepository.prototype.append =
                    originalAppend;
                }

                const recorded =
                  await repository.listByVisitor(visitorId);

                assert.equal(recorded.filter(e =>
                  e.type === "six_week_followup.task_completed"
                ).length, 1);
                const taskEvent = recorded.find(
                  e => e.eventId === "synthetic-task-1"
                );
                assert(taskEvent);
                assert.equal((await table.getEntity<{ careSyncStatus?: string }>(
                  visitorId, "1000__task-01-outcome"
                )).careSyncStatus, undefined);
                assert.equal(
                  await new SixWeekFollowupEventsRepository(table).inspectCareSyncEvidence(taskEvent),
                  "review_required"
                );

                // The Care event exists, but the injected
                // failure prevented subsequent synchronization.
                const before: unknown[] = [];

                for await (const row of care.listEntities()) {
                  before.push(row);
                }

                assert.equal(before.length, 1);

                // Exact Staff retry repairs the missing writes.
                const retry = await recordTask(1, "call");

                assert.equal(retry.accepted, true);

                if (retry.accepted) {
                  assert.equal(retry.created, false);
                }
                assert.equal(await repository.inspectCareSyncEvidence(taskEvent), "review_required");

                const profile =
                  await getFormationProfileByVisitorId(
                    profiles, visitorId
                  );

                assert.equal(
                  profile?.lastFollowupContactedAt, taskStamp
                );

                const page =
                  await new GlobalTimelineRepository().read(200);

                assert.equal(page.items.filter(item =>
                  item.eventId === "synthetic-task-1:care-contact"
                ).length, 1);

                // Withdrawal still prevents new contact work,
                // but cannot erase a committed historical fact.
                assert.equal((await authority.apply(visitorId, {
                  kind: "public_request",
                  requestId: "contact-recovery-withdrawal",
                  expectedRevision: 1,
                  requestedConsent: false
                })).status, "committed");

                assert.equal(
                  (await recordTask(1, "call")).accepted, true
                );

                assert.equal(
                  (await recordTask(2, "call")).accepted, false
                );

                const conflicting =
                  await recordTask(1, "none");

                assert.equal(conflicting.accepted, false);

                const after: unknown[] = [];

                for await (const row of care.listEntities()) {
                  after.push(row);
                }

                assert.equal(after.length, 1);
                const careKey = `${taskStamp}__synthetic-task-1:care-contact`;
                await care.deleteEntity(visitorId, careKey);
                const pastor = {
                  verifiedStaffId: "synthetic-pastor", role: "pastor" as const,
                  active: true, ledMinistryAreaIds: [], assignedVisitorIds: []
                };
                const expected = {
                  tasks: [{
                    weekNumber: 1, status: "review_required",
                    receipt: "missing", reviewRequired: true
                  }]
                };
                await assert.rejects(
                  readSixWeekCareRecoveryStatus(visitorId, pastor, repository),
                  /status is disabled/
                );
                process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS = "true";
                assert.deepEqual(await readSixWeekCareRecoveryStatus(visitorId, pastor, repository), expected);
                assert.deepEqual(await readSixWeekCareRecoveryStatus(visitorId, pastor, repository), expected);
                await assert.rejects(care.getEntity(visitorId, careKey),
                  (error: { statusCode?: number }) => error.statusCode === 404);
                assert.equal(projectSixWeekVisitorFollowup(
                  await repository.listByVisitor(visitorId)
                )?.tasks[0].status, "completed");
              } finally {
                await profiles.deleteTable();
              }
            } finally {
              await care.deleteTable();
            }

          } else {
            let injected = false;

            const racingAuthority =
              createPermanentVisitorConsentRepository({
                getEntity: table.getEntity.bind(table),
                listEntities: table.listEntities.bind(table),
                submitTransaction: async (actions: TransactionAction[]) => {
                  assert.equal(injected, false);
                  injected = true;

                  assert.equal((await authority.apply(visitorId, {
                    kind: "public_request",
                    requestId: "task-race-withdrawal",
                    expectedRevision: 1,
                    requestedConsent: false
                  })).status, "committed");

                  return table.submitTransaction(actions);
                }
              }, true);

            const result =
              await racingAuthority.appendStaffTaskOutcome({
                visitorId,
                actorId,
                eventId: "synthetic-racing-task",
                occurredAt: taskStamp,
                type: "six_week_followup.task_completed",
                data: {
                  weekNumber: 1,
                  contactMethod: "none",
                  outcome: "Synthetic outcome",
                  careOutcome: null,
                  notes: null
                }
              });

            assert.equal(injected, true);
            assert.notEqual(result, "recorded");

            const denied = await recordTask(1, "none");
            assert.equal(denied.accepted, false);

            visitorReads = 0;

            const suppressed = await readSixWeekVisitorFollowupQueue(
              queueAsOf, queueDependencies
            );

            assert.equal(suppressed.count, 0);
            assert.equal(visitorReads, 0);

            await assert.rejects(
              readSixWeekVisitorFollowup(
                visitorId, queueAsOf, { repository }
              )
            );

            console.log("WITHDRAWN_PUBLIC_PLAN_SUPPRESSED=True");

            const paused = await changeStatus("pause");
            assert.equal(paused.accepted, true);

            const deniedResume = await changeStatus("resume");
            assert.equal(deniedResume.accepted, false);

            const statusEvents =
              await repository.listByVisitor(visitorId);

            assert.equal(
              statusEvents.filter(event =>
                event.type === "six_week_followup.plan_resumed"
              ).length,
              0
            );

            console.log("WITHDRAWN_PLAN_RESUME_DENIED=True");

            const events = await repository.listByVisitor(visitorId);
            assert.equal(events.filter(e =>
              e.type === "six_week_followup.task_completed"
            ).length, 0);
          }

          assert.equal(careWrites, 0);

        } else if (scenario === "pastor_and_leader_delegation" ||
                   scenario === "competing_reassignments") {
          const pastor = "synthetic-pastor";
          const leader = "synthetic-team-leader";
          const member = "synthetic-team-member";
          const other = "synthetic-other-team";
          const team = `synthetic-team-${scenario}`;
          const assign = (
            actorId: string,
            ownerStaffId: string,
            expectedLastEventId?: string,
            administrativeOverrideVerified?: true
          ) => assignSixWeekFollowupOwner({
            visitorId, actorId, ownerStaffId,
            expectedLastEventId, administrativeOverrideVerified
          }, {
            repository,
            now: () => later,
            newEventId: () => `assign-${actorId}-${ownerStaffId}`,
            readActor: async id => ({
              staffId: id, status: "active",
              roleLabel: id === pastor ? "Pastor" :
                id === leader ? "Youth Leader" : "Care Team"
            }),
            readAssignee: async id => ({
              staffId: id,
              status: id === "synthetic-inactive" ? "inactive" : "active",
              ministryAreaId: id === member ? team : null
            })
          });

          assert.equal((await assign(leader, member)).status, 403);
          assert.equal((await assign(pastor, "synthetic-inactive")).status, 400);
          const initial = await assign(pastor, leader, planEvent.eventId);
          assert.ok(initial.accepted);
          assert.equal(initial.plan.ownerStaffId, leader);
          assert.equal(initial.plan.tasks.length, 6);
          assert.equal((await assign(leader, member)).status, 403);
          if (scenario === "pastor_and_leader_delegation") {
            await assert.rejects(
              getTableClient("MinistryAreaEvents").listEntities().next(),
              { statusCode: 404 }
            );
          }
          const areas = new MinistryAreaEventsRepository();
          const directory = await areas.readSnapshot();
          assert.equal(await areas.appendIfVersion({
            eventId: `${team}-created`,
            ministryAreaId: team,
            type: "ministryArea.created",
            actorId: pastor,
            occurredAt: stamp,
            sequence: directory.revision + 1,
            data: { displayName: "Synthetic team", leaderStaffIds: [leader] }
          }, directory.version), true);
          assert.equal((await assign(leader, other)).status, 403);
          assert.equal((await assign(leader, member, planEvent.eventId)).status, 409);

          if (scenario === "competing_reassignments") {
            const results = await Promise.all([
              assign(leader, member, initial.eventId),
              assign(pastor, other, initial.eventId)
            ]);
            assert.equal(results.filter(result => result.accepted).length, 1);
            assert.equal(results.filter(result => result.status === 409).length, 1);
          } else {
            const delegated = await assign(leader, member, initial.eventId);
            assert.ok(delegated.accepted);
            assert.equal(delegated.plan.ownerStaffId, member);
            assert.equal(delegated.plan.remainingTaskCount, 6);
            assert.equal((await assign(leader, other)).status, 403);
            const reassigned = await assign(pastor, other, delegated.eventId);
            assert.ok(reassigned.accepted);
            assert.equal(reassigned.plan.ownerStaffId, other);
            const administrator = "synthetic-administrator";
            const adminAssignment = await assign(administrator, leader, reassigned.eventId, true);
            assert.ok(adminAssignment.accepted);
            assert.equal(adminAssignment.plan.ownerStaffId, leader);
            const assignments = (await repository.listByVisitor(visitorId)).filter(
              event => event.type === "six_week_followup.owner_assigned"
            );
            assert.deepEqual(assignments.map(event => event.actorId), [
              pastor, leader, pastor, administrator
            ]);
          }

        } else if (scenario === "competing_claims") {
          const results = await Promise.all([
            claim("synthetic-staff-a"),
            claim("synthetic-staff-b")
          ]);

          assert.equal(results.filter(r => r.accepted).length, 1);

          const events = await repository.listByVisitor(visitorId);
          assert.equal(events.filter(e =>
            e.type === "six_week_followup.owner_assigned"
          ).length, 1);

        } else {
          let raceInjected = false;
          const isTransfer = scenario === "reassignment_withdrawal_race";
          let expectedLastEventId = planEvent.eventId;
          if (isTransfer) {
            const initial = await claim("synthetic-previous-owner");
            assert.ok(initial.accepted);
            expectedLastEventId = initial.eventId;
          }

          const racingAuthority = createPermanentVisitorConsentRepository({
            getEntity: table.getEntity.bind(table),
            listEntities: table.listEntities.bind(table),
            submitTransaction: async (actions: TransactionAction[]) => {
              assert.equal(raceInjected, false);
              raceInjected = true;

              if (scenario === "withdrawal_race" || isTransfer) {
                assert.equal((await authority.apply(visitorId, {
                  kind: "public_request",
                  requestId: "synthetic-withdrawal",
                  expectedRevision: 1,
                  requestedConsent: false
                })).status, "committed");
              } else {
                assert.equal(await repository.append({
                  visitorId,
                  eventId: "synthetic-cancellation",
                  type: "six_week_followup.plan_cancelled",
                  occurredAt: "2026-11-24T12:30:00.000Z",
                  actorId: "synthetic-staff-a",
                  data: { reason: "synthetic cancellation" }
                }), true);
              }

              return table.submitTransaction(actions);
            }
          }, true);

          const attemptedAssignment = isTransfer ? {
            ...ownerEvent,
            occurredAt: "2026-11-24T14:00:00.000Z",
            actorId: "synthetic-pastor"
          } : ownerEvent;
          const result = await racingAuthority.appendStaffOwnerAssignment(
            attemptedAssignment, expectedLastEventId
          );

          assert.equal(raceInjected, true);
          assert.notEqual(result, "claimed");

          const events = await repository.listByVisitor(visitorId);

          assert.equal(events.filter(e =>
            e.type === "six_week_followup.owner_assigned"
          ).length, isTransfer ? 1 : 0);
          if (isTransfer) {
            assert.equal(projectSixWeekVisitorFollowup(events)?.ownerStaffId,
              "synthetic-previous-owner");
          }

          if (scenario === "cancellation_race") {
            assert.equal(
              projectSixWeekVisitorFollowup(events)?.status,
              "cancelled"
            );
          }

          if (scenario === "withdrawal_race") {
            const denied = await claim("synthetic-staff-a");
            assert.equal(denied.accepted, false);
          }
        }

        // The ordinary uncoordinated contact writer is still held.
        await assert.rejects(repository.append(ownerEvent));

      } finally {
        await table.deleteTable();
      }
    } finally {
      if (savedFlag === undefined) {
        delete process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY;
      } else {
        process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY = savedFlag;
      }

      if (savedCutover === undefined) {
        delete process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER;
      } else {
        process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER = savedCutover;
      }
      if (savedRecoveryFlag === undefined) {
        delete process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS;
      } else {
        process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS = savedRecoveryFlag;
      }
    }
  });
}