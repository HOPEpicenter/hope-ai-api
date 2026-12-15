import assert from "node:assert/strict";
import {
  projectSixWeekVisitorFollowup,
  normalizeSixWeekAsOf,
  type SixWeekFollowupEvent
} from "../../src/domain/followups/projectSixWeekVisitorFollowup";

const baseEvents: SixWeekFollowupEvent[] = [
  {
    eventId: "evt-start",
    visitorId: "visitor-1",
    type: "six_week_followup.plan_started",
    occurredAt: "2026-08-19T12:00:00.000Z",
    actorId: "staff-actor",
    data: {
      firstVisitDate: "2026-08-19",
      ownerStaffId: null,
      contactConsent: true,
      preferredContactMethod: "call"
    }
  },
  {
    eventId: "evt-owner",
    visitorId: "visitor-1",
    type: "six_week_followup.owner_assigned",
    occurredAt: "2026-08-19T12:05:00.000Z",
    actorId: "staff-actor",
    data: { ownerStaffId: "staff-owner" }
  },
  {
    eventId: "evt-week-1",
    visitorId: "visitor-1",
    type: "six_week_followup.task_completed",
    occurredAt: "2026-08-21T14:00:00.000Z",
    actorId: "staff-owner",
    data: {
      weekNumber: 1,
      contactMethod: "call",
      outcome: "Welcomed by phone",
      notes: "Visitor plans to return."
    }
  }
];

const first = projectSixWeekVisitorFollowup(
  baseEvents,
  "2026-08-22T08:00:00.000Z"
);

const second = projectSixWeekVisitorFollowup(
  [...baseEvents].reverse(),
  "2026-08-22T08:00:00.000Z"
);

assert.deepEqual(first, second);
assert(first);
assert.equal(first.ownerStaffId, "staff-owner");
assert.equal(first.needsOwner, false);
assert.equal(first.tasks.length, 6);
assert.equal(first.tasks[0].status, "completed");
assert.equal(first.tasks[0].dueDate, "2026-08-21");
assert.equal(first.tasks[1].status, "upcoming");
assert.equal(first.tasks[1].dueDate, "2026-08-26");
assert.equal(first.nextTask?.weekNumber, 2);
assert.equal(first.completedTaskCount, 1);
assert.equal(first.remainingTaskCount, 5);

const overdue = projectSixWeekVisitorFollowup(
  baseEvents,
  "2026-08-27T08:00:00.000Z"
);

assert(overdue);
assert.equal(overdue.tasks[1].status, "overdue");

const paused = projectSixWeekVisitorFollowup(
  [
    ...baseEvents,
    {
      eventId: "evt-paused",
      visitorId: "visitor-1",
      type: "six_week_followup.plan_paused",
      occurredAt: "2026-08-23T12:00:00.000Z",
      actorId: "staff-owner",
      data: { reason: "Visitor requested a pause" }
    }
  ],
  "2026-08-27T08:00:00.000Z"
);

assert(paused);
assert.equal(paused.status, "paused");
assert.equal(paused.tasks[0].status, "completed");
assert.equal(paused.tasks[1].status, "paused");

const cancelled = projectSixWeekVisitorFollowup(
  [
    ...baseEvents,
    {
      eventId: "evt-cancelled",
      visitorId: "visitor-1",
      type: "six_week_followup.plan_cancelled",
      occurredAt: "2026-08-24T12:00:00.000Z",
      actorId: "staff-owner",
      data: { reason: "Visitor requested no further contact" }
    }
  ],
  "2026-08-27T08:00:00.000Z"
);

assert(cancelled);
assert.equal(cancelled.status, "cancelled");
assert.equal(cancelled.tasks[0].status, "completed");
assert.equal(cancelled.tasks[1].status, "cancelled");

const completionEvents: SixWeekFollowupEvent[] = [
  baseEvents[0],
  ...[1, 2, 3, 4, 5, 6].map(weekNumber => ({
    eventId: `evt-complete-${weekNumber}`,
    visitorId: "visitor-1",
    type: "six_week_followup.task_completed" as const,
    occurredAt: `2026-09-${String(weekNumber).padStart(2, "0")}T12:00:00.000Z`,
    actorId: "staff-owner",
    data: {
      weekNumber,
      contactMethod: "call" as const,
      outcome: `Week ${weekNumber} completed`
    }
  }))
];

const completed = projectSixWeekVisitorFollowup(
  completionEvents,
  "2026-09-10T00:00:00.000Z"
);

assert(completed);
assert.equal(completed.status, "completed");
assert.equal(completed.nextTask, null);
assert.equal(completed.completedTaskCount, 6);

const withoutConsent = projectSixWeekVisitorFollowup([
  {
    ...baseEvents[0],
    data: { ...baseEvents[0].data, contactConsent: false }
  }
]);

assert.equal(withoutConsent, null);

assert.equal(first.responsibleMinistryAreaId, null);
const scopedEvents = baseEvents.map(event =>
  event.type === "six_week_followup.owner_assigned"
    ? { ...event, data: { ...event.data, responsibleMinistryAreaId: "area-1" } }
    : event
);
const scoped = projectSixWeekVisitorFollowup(scopedEvents);
assert.equal(scoped?.responsibleMinistryAreaId, "area-1");
assert.deepEqual(scoped?.tasks.map(task => task.completedBy), first.tasks.map(task => task.completedBy));
for (const invalid of ["", " area-1", "area-1 ", "area/1"]) {
  const invalidEvents = scopedEvents.map(event =>
    event.type === "six_week_followup.owner_assigned"
      ? { ...event, data: { ...event.data, responsibleMinistryAreaId: invalid } }
      : event
  );
  assert.equal(projectSixWeekVisitorFollowup(invalidEvents)?.responsibleMinistryAreaId, null);
}
assert.equal(projectSixWeekVisitorFollowup([...scopedEvents, {
  ...baseEvents[1], eventId: "evt-owner-later", occurredAt: "2026-08-22T12:00:00.000Z",
  data: { ownerStaffId: "other-staff" }
}])?.responsibleMinistryAreaId, null);
function calendarStatus(firstVisitDate: string, asOf: string) {
  const events: SixWeekFollowupEvent[] = [
    {
      ...baseEvents[0],
      occurredAt: `${firstVisitDate}T12:00:00.000Z`,
      data: { ...baseEvents[0].data, firstVisitDate }
    },
    {
      ...baseEvents[2],
      occurredAt: `${firstVisitDate}T13:00:00.000Z`
    }
  ];

  const plan = projectSixWeekVisitorFollowup(events, asOf);
  assert(plan);
  assert.equal(plan.tasks[0].status, "completed");
  assert.equal(plan.nextTask?.weekNumber, 2);

  return plan.nextTask;
}

// Winter: Eastern midnight is 05:00 UTC.
assert.equal(calendarStatus("2026-12-07", "2026-12-15T00:00:00Z")?.status, "due");
assert.equal(calendarStatus("2026-12-07", "2026-12-15T04:59:59Z")?.status, "due");
assert.equal(calendarStatus("2026-12-07", "2026-12-15T05:00:00Z")?.status, "overdue");

// Summer: Eastern midnight is 04:00 UTC.
assert.equal(calendarStatus("2026-08-19", "2026-08-27T03:59:59Z")?.status, "due");
assert.equal(calendarStatus("2026-08-19", "2026-08-27T04:00:00Z")?.status, "overdue");

// Explicit local calendar dates and unchanged due dates.
assert.equal(calendarStatus("2026-12-07", "2026-12-14")?.status, "due");
assert.equal(calendarStatus("2026-12-07", "2026-12-14")?.dueDate, "2026-12-14");
assert.equal(calendarStatus("2026-12-07", "2026-12-14T04:59:59Z")?.status, "upcoming");
assert.equal(normalizeSixWeekAsOf("2026-12-14"), "2026-12-14T05:00:00.000Z");
assert.equal(normalizeSixWeekAsOf("2026-08-26"), "2026-08-26T04:00:00.000Z");
assert.throws(() => normalizeSixWeekAsOf("2026-02-30"));

console.log("EASTERN_CALENDAR_REGRESSIONS=PASS");

console.log("projectSixWeekVisitorFollowup.test.ts passed");
