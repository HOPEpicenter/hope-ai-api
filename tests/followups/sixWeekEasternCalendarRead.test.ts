import assert from "node:assert/strict";
import type {
  SixWeekFollowupEvent
} from "../../src/domain/followups/projectSixWeekVisitorFollowup";
import {
  readSixWeekVisitorFollowup,
  readSixWeekVisitorFollowupQueue
} from "../../src/services/followups/readSixWeekVisitorFollowups";

async function run(): Promise<void> {
  const visitorId = "calendar-read-fixture";
  const cases = [
    ["2026-12-07", "2026-12-09", "2026-12-14", "2026-12-14", "due"],
    ["2026-12-07", "2026-12-09", "2026-12-14", "2026-12-15T04:59:59Z", "due"],
    ["2026-12-07", "2026-12-09", "2026-12-14", "2026-12-15T05:00:00Z", "overdue"],
    ["2026-08-19", "2026-08-21", "2026-08-26", "2026-08-27T03:59:59Z", "due"],
    ["2026-08-19", "2026-08-21", "2026-08-26", "2026-08-27T04:00:00Z", "overdue"]
  ] as const;

  for (const [visitDate, completedDate, dueDate, asOf, expected] of cases) {
    const events: SixWeekFollowupEvent[] = [
      {
        eventId: "calendar-start",
        visitorId,
        type: "six_week_followup.plan_started",
        occurredAt: `${visitDate}T12:00:00Z`,
        actorId: "fixture-staff",
        data: {
          firstVisitDate: visitDate,
          ownerStaffId: "fixture-staff",
          contactConsent: true
        }
      },
      {
        eventId: "calendar-week-one",
        visitorId,
        type: "six_week_followup.task_completed",
        occurredAt: `${completedDate}T12:00:00Z`,
        actorId: "fixture-staff",
        data: {
          weekNumber: 1,
          contactMethod: "call",
          outcome: "Synthetic completion"
        }
      }
    ];

    const dependencies = {
      repository: {
        listAll: async () => events,
        listByVisitor: async (id: string) =>
          id === visitorId ? events : []
      },
      getVisitor: async (id: string) => ({
        visitorId: id,
        name: "Calendar fixture",
        createdAt: visitDate,
        updatedAt: visitDate
      }),
      readRegistrationConsent: async (id: string) => {
        assert.equal(id, visitorId);
        return "granted" as const;
      }
    };

    const person = await readSixWeekVisitorFollowup(
      visitorId, asOf, dependencies
    );

    const queue = await readSixWeekVisitorFollowupQueue(
      asOf, dependencies
    );

    assert(person);
    assert.equal(queue.count, 1);
    assert.equal(person.nextTask?.weekNumber, 2);
    assert.equal(person.nextTask?.dueDate, dueDate);
    assert.equal(person.nextTask?.status, expected);
    assert.equal(person.tasks[0].status, "completed");
    assert.equal(queue.items[0].plan.nextTask?.status, expected);
    assert.deepEqual(queue.items[0].plan.tasks, person.tasks);
    assert.equal(queue.due, expected === "due" ? 1 : 0);
    assert.equal(queue.overdue, expected === "overdue" ? 1 : 0);
    assert.equal(queue.needsOwner, 0);

    console.log(`PASS: ${asOf} => ${expected}`);
  }
}

run().then(() => {
  console.log("EASTERN_READ_INTEGRATION=PASS");
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
