import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateCompletionEvidence, projectDigitalDiscipleshipPassport, type SyntheticCompletionEvidence
} from "../../src/domain/discipleship/digitalDiscipleshipPassport";
import { createParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import { syntheticCatalog } from "./participantEnrollment.test";

export function passportFixture() {
  const catalog = syntheticCatalog();
  const enrollment = createParticipantEnrollment({
    visitorId: "person-1", requestId: "enrollment-1", enrolledByStaffId: "pastor-1",
    enrolledAt: "2026-01-02T03:04:05.000Z", participationAgreed: true, catalog
  });
  function record(week: number): SyntheticCompletionEvidence {
    return {
      visitorId: enrollment.visitorId, curriculumId: enrollment.curriculumId,
      curriculumVersion: enrollment.curriculumVersion, moduleId: catalog.modules[week - 1].moduleId,
      week, status: "verified", evidenceRef: `evidence-${week}`, verifiedByStaffId: "pastor-1",
      verifiedAt: "2026-01-02T03:04:05.000Z"
    };
  }
  function project(snapshot: unknown) {
    return projectDigitalDiscipleshipPassport({
      catalog, enrollment, cohortId: null, mentorStaffId: null,
      evidence: { status: "available", snapshot }
    });
  }
  return { catalog, enrollment, record, project };
}

test("passport projects seven stages and 52 modules without curriculum content", () => {
  const value = passportFixture();
  const passport = value.project({ complete: true, records: [value.record(1), value.record(52)] });
  assert.equal(passport.stages.length, 7);
  assert.equal(passport.stages.flatMap(stage => stage.modules).length, 52);
  assert.deepEqual(passport.totals, { COMPLETED: 2, OUTSTANDING: 50, UNVERIFIED: 0, UNAVAILABLE: 0 });
  assert.equal(passport.stages[0].modules[0].evidenceState, "COMPLETED");
  assert.equal(passport.stages[6].modules.at(-1)?.evidenceState, "COMPLETED");
  assert.doesNotMatch(JSON.stringify(passport), /Fictional|evidence-1|pastor-1/);
});

test("a complete empty snapshot is outstanding, not completed", () => {
  const passport = passportFixture().project({ complete: true, records: [] });
  assert.deepEqual(passport.totals, { COMPLETED: 0, OUTSTANDING: 52, UNVERIFIED: 0, UNAVAILABLE: 0 });
});

test("all completion evidence leaves the recorded enrollment stage and week unchanged", () => {
  const value = passportFixture();
  const before = structuredClone(value.enrollment);
  const passport = value.project({ complete: true, records: value.catalog.modules.map(module => value.record(module.week)) });
  assert.equal(passport.totals.COMPLETED, 52);
  assert.equal(passport.recordedEnrollmentStageId, before.stageId);
  assert.equal(passport.recordedEnrollmentWeek, before.week);
  assert.deepEqual(value.enrollment, before);
});

test("duplicate or conflicting records and reused references are never counted as completed", () => {
  const value = passportFixture();
  const first = value.record(1);
  const duplicate = value.project({ complete: true, records: [first, { ...first }] });
  assert.equal(duplicate.stages[0].modules[0].evidenceState, "UNVERIFIED");
  assert.equal(duplicate.totals.COMPLETED, 0);
  const conflicting = value.project({ complete: true, records: [first, { ...first, evidenceRef: "other" }, value.record(2)] });
  assert.deepEqual(conflicting.totals, { COMPLETED: 1, OUTSTANDING: 50, UNVERIFIED: 1, UNAVAILABLE: 0 });
  const reused = value.project({ complete: true, records: [first, { ...value.record(2), evidenceRef: first.evidenceRef }] });
  assert.deepEqual(reused.totals, { COMPLETED: 0, OUTSTANDING: 50, UNVERIFIED: 2, UNAVAILABLE: 0 });
});

test("incomplete or malformed snapshots never imply completion or outstanding work", () => {
  const value = passportFixture();
  for (const snapshot of [
    { complete: false, records: [value.record(1)] }, { complete: true, records: null },
    { complete: true, records: [], extra: true }, null, []
  ]) {
    assert.deepEqual(value.project(snapshot).totals, { COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 52, UNAVAILABLE: 0 });
  }
});

test("invalid identity, version, module or provenance invalidates the snapshot", () => {
  const value = passportFixture();
  const record = value.record(1);
  const invalidRecords = [
    { ...record, visitorId: "other" }, { ...record, curriculumId: "other" },
    { ...record, curriculumVersion: "2.0.0" }, { ...record, moduleId: "other" },
    { ...record, week: 2 }, { ...record, week: 53 }, { ...record, week: 53, moduleId: undefined },
    { ...record, status: "unverified" },
    { ...record, verifiedByStaffId: "" }, { ...record, evidenceRef: "" },
    { ...record, verifiedAt: "not-a-timestamp" }, { ...record, notes: "not allowed" }
  ];
  for (const invalid of invalidRecords) {
    const passport = value.project({ complete: true, records: [value.record(2), invalid] });
    assert.deepEqual(passport.totals, { COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 52, UNAVAILABLE: 0 });
  }
});

test("unavailable evidence is distinct from an empty snapshot", () => {
  const value = passportFixture();
  const passport = projectDigitalDiscipleshipPassport({
    catalog: value.catalog, enrollment: value.enrollment, cohortId: null, mentorStaffId: null,
    evidence: { status: "unavailable" }
  });
  assert.deepEqual(passport.totals, { COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 0, UNAVAILABLE: 52 });
});

test("shared evidence evaluation retains only verified references outside the passport", () => {
  const value = passportFixture();
  const snapshot = { complete: true, records: [value.record(1), value.record(2), value.record(2)] };
  const evaluated = evaluateCompletionEvidence(value.catalog, value.enrollment, { status: "available", snapshot });
  assert.deepEqual(evaluated[0], { state: "COMPLETED", evidenceRef: "evidence-1" });
  assert.deepEqual(evaluated[1], { state: "UNVERIFIED", evidenceRef: null });
  assert.deepEqual(evaluated[2], { state: "OUTSTANDING", evidenceRef: null });
  assert.doesNotMatch(JSON.stringify(value.project(snapshot)), /evidence-1|evidence-2/);
});
