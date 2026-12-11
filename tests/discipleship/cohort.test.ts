import assert from "node:assert/strict";
import { test } from "node:test";
import { createDiscipleshipCohort, isCohortMembership, isDiscipleshipCohort } from "../../src/domain/discipleship/cohort";
import { syntheticCatalog } from "./participantEnrollment.test";

export function cohortFixture() {
  return {
    cohortId: "cohort-1", requestId: "cohort-request-1", name: "Fictional group",
    startDate: "2026-03-01", schedule: { dayOfWeek: 0, localTime: "10:30", timeZone: "UTC" },
    status: "planned" as const, leaderStaffId: "leader-1",
    createdByStaffId: "pastor-1", createdAt: "2026-01-02T03:04:05.000Z",
    catalog: syntheticCatalog()
  };
}

test("cohort binds validated catalog identity and freezes its informational schedule", () => {
  const input = cohortFixture();
  const cohort = createDiscipleshipCohort(input);
  assert.equal(cohort.curriculumId, input.catalog.curriculumId);
  assert.equal(cohort.curriculumVersion, input.catalog.version);
  assert.equal(isDiscipleshipCohort(cohort), true);
  assert.equal(Object.isFrozen(cohort), true);
  assert.equal(Object.isFrozen(cohort.schedule), true);
  input.schedule.dayOfWeek = 1;
  assert.equal(cohort.schedule.dayOfWeek, 0);
});

test("cohort rejects invalid dates, schedules, identifiers and unvalidated catalogs", () => {
  const input = cohortFixture();
  for (const date of ["2026-02-29", "2026-13-01", "2026-1-01", "not-a-date"]) {
    assert.throws(() => createDiscipleshipCohort({ ...input, startDate: date }));
  }
  for (const schedule of [
    { ...input.schedule, dayOfWeek: 7 }, { ...input.schedule, localTime: "24:00" },
    { ...input.schedule, timeZone: "invalid/timezone" }, { ...input.schedule, extra: true }
  ]) {
    assert.throws(() => createDiscipleshipCohort({ ...input, schedule }));
  }
  assert.throws(() => createDiscipleshipCohort({ ...input, cohortId: "../unsafe" }));
  assert.throws(() => createDiscipleshipCohort({ ...input, catalog: structuredClone(input.catalog) }));
  assert.equal(isCohortMembership({ visitorId: "person-1" }), false);
});

test("cohort rejects unsupported lifecycle statuses", () => {
  const input = cohortFixture();
  const invalidInput = { ...input };
  Reflect.set(invalidInput, "status", "closed");
  assert.throws(() => createDiscipleshipCohort(invalidInput));
  const invalidRecord = { ...createDiscipleshipCohort(input), status: "closed" };
  assert.equal(isDiscipleshipCohort(invalidRecord), false);
});
