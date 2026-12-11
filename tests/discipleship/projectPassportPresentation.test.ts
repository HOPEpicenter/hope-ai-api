import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { adaptCreationPathwayCatalog } from "../../src/domain/curriculum/creationPathwayCatalogAdapter";
import {
  projectDigitalDiscipleshipPassport, type DigitalDiscipleshipPassport
} from "../../src/domain/discipleship/digitalDiscipleshipPassport";
import { createParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import { projectPassportPresentation } from "../../src/services/discipleship/projectPassportPresentation";
import { fixture as syntheticSource } from "../curriculum/syntheticCreationPathway";

function fixture(): DigitalDiscipleshipPassport {
  return {
    visitorId: "sensitive-visitor-id",
    curriculumId: "sensitive-curriculum-id",
    curriculumVersion: "1.2.3",
    recordedEnrollmentStageId: "sensitive-stage-id",
    recordedEnrollmentWeek: 2,
    cohortId: "sensitive-cohort-id",
    mentorStaffId: "sensitive-staff-id",
    stages: [
      {
        stageId: "sensitive-stage-id", order: 1,
        modules: [
          { moduleId: "sensitive-module-1", week: 1, evidenceState: "COMPLETED" },
          { moduleId: "sensitive-module-2", week: 2, evidenceState: "OUTSTANDING" }
        ]
      },
      {
        stageId: "sensitive-stage-2", order: 2,
        modules: [
          { moduleId: "sensitive-module-3", week: 3, evidenceState: "UNVERIFIED" },
          { moduleId: "sensitive-module-4", week: 4, evidenceState: "UNAVAILABLE" }
        ]
      }
    ],
    totals: { COMPLETED: 1, OUTSTANDING: 1, UNVERIFIED: 1, UNAVAILABLE: 1 }
  };
}

test("projects the exact dashboard shape in canonical order with all evidence states", () => {
  assert.deepEqual(projectPassportPresentation(fixture()), {
    curriculumVersion: "1.2.3",
    evidence: [
      { label: "Week 1", state: "COMPLETED" },
      { label: "Week 2", state: "OUTSTANDING" },
      { label: "Week 3", state: "UNVERIFIED" },
      { label: "Week 4", state: "UNAVAILABLE" }
    ]
  });
});

test("allowlists presentation fields and omits synthetic sensitive values", () => {
  const source = fixture();
  const input = {
    ...source,
    privateCurriculum: "PRIVATE-CURRICULUM-SENTINEL",
    pastoralNote: "PASTORAL-NOTE-SENTINEL",
    credential: "CREDENTIAL-SENTINEL",
    repositoryMetadata: "REPOSITORY-SENTINEL",
    stages: source.stages.map(stage => ({
      ...stage,
      modules: stage.modules.map(module => ({
        ...module, evidenceRef: "EVIDENCE-REFERENCE-SENTINEL", title: "PRIVATE-TITLE-SENTINEL"
      }))
    }))
  };
  const output = projectPassportPresentation(input);
  assert.ok(output);
  assert.deepEqual(Object.keys(output).sort(), ["curriculumVersion", "evidence"]);
  for (const entry of output.evidence) {
    assert.deepEqual(Object.keys(entry).sort(), ["label", "state"]);
  }
  assert.doesNotMatch(JSON.stringify(output), /sensitive-|SENTINEL/);
});

test("preserves missing and unavailable Passport inputs without inventing evidence", () => {
  assert.equal(projectPassportPresentation(null), null);
  assert.equal(projectPassportPresentation(undefined), null);
  const empty = {
    ...fixture(), stages: [],
    totals: { COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 0, UNAVAILABLE: 0 }
  };
  assert.throws(() => projectPassportPresentation(empty), /^Error: INVALID_PASSPORT_PRESENTATION_INPUT$/);
  const unavailable = fixture();
  const allUnavailable = {
    ...unavailable,
    stages: unavailable.stages.map(stage => ({
      ...stage, modules: stage.modules.map(module => ({ ...module, evidenceState: "UNAVAILABLE" }))
    })),
    totals: { COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 0, UNAVAILABLE: 4 }
  };
  assert.deepEqual(projectPassportPresentation(allUnavailable)?.evidence.map(item => item.state),
    ["UNAVAILABLE", "UNAVAILABLE", "UNAVAILABLE", "UNAVAILABLE"]);
});

test("rejects malformed or unsupported Passport inputs", () => {
  const source = fixture();
  const first = source.stages[0];
  const firstModule = first.modules[0];
  const malformed: unknown[] = [
    {}, [], "passport", { ...source, curriculumVersion: "private-version" },
    { ...source, visitorId: "" }, { ...source, visitorId: "invalid identity" },
    { ...source, cohortId: "invalid identity" }, { ...source, stages: null },
    { ...source, totals: { ...source.totals, COMPLETED: -1 } },
    { ...source, stages: [] },
    { ...source, stages: [{ ...first, order: 2 }] },
    { ...source, stages: [{ ...first, modules: [] }] },
    { ...source, stages: [{ ...first, modules: [{ ...firstModule, week: 2 }] }] },
    { ...source, stages: [{ ...first, modules: [{ ...firstModule, evidenceState: "UNKNOWN" }] }] },
    { ...source, stages: [{ ...first, modules: [firstModule, { ...firstModule, week: 2 }] }] },
    { ...source, stages: [{ ...first, modules: null }] }
  ];
  for (const input of malformed) {
    assert.throws(() => projectPassportPresentation(input), /^Error: INVALID_PASSPORT_PRESENTATION_INPUT$/);
  }
});

test("rejects contradictory and malformed evidence totals", () => {
  const source = fixture();
  for (const totals of [
    { ...source.totals, COMPLETED: 0, UNAVAILABLE: 2 },
    { ...source.totals, COMPLETED: 2 },
    { ...source.totals, UNAVAILABLE: 0 },
    { ...source.totals, COMPLETED: -1 },
    { ...source.totals, COMPLETED: 0.5 },
    { ...source.totals, COMPLETED: Number.NaN },
    { ...source.totals, COMPLETED: "1" },
    { COMPLETED: 1, OUTSTANDING: 1, UNVERIFIED: 1 }
  ]) {
    assert.throws(() => projectPassportPresentation({ ...source, totals }),
      /^Error: INVALID_PASSPORT_PRESENTATION_INPUT$/);
  }
});

test("rejects a missing enrollment stage, missing week, or a week in another stage", () => {
  const source = fixture();
  for (const input of [
    { ...source, recordedEnrollmentStageId: "missing-stage" },
    { ...source, recordedEnrollmentWeek: 5 },
    { ...source, recordedEnrollmentWeek: 3 }
  ]) {
    assert.throws(() => projectPassportPresentation(input), /^Error: INVALID_PASSPORT_PRESENTATION_INPUT$/);
  }
});

test("projects the real canonical Passport result without inventing evidence", () => {
  const bytes = Buffer.from(JSON.stringify(syntheticSource()));
  const catalog = adaptCreationPathwayCatalog(bytes, createHash("sha256").update(bytes).digest("hex")).catalog;
  const enrollment = createParticipantEnrollment({
    visitorId: "synthetic-person", requestId: "synthetic-request", enrolledByStaffId: "synthetic-pastor",
    enrolledAt: "2026-01-02T03:04:05.000Z", participationAgreed: true, catalog
  });
  const passport = projectDigitalDiscipleshipPassport({
    catalog, enrollment, cohortId: null, mentorStaffId: null, evidence: { status: "unavailable" }
  });
  const result = projectPassportPresentation(passport);
  assert.ok(result);
  assert.equal(result.curriculumVersion, passport.curriculumVersion);
  assert.equal(result.evidence.length, catalog.modules.length);
  assert.deepEqual(result.evidence.map(item => item.label), catalog.modules.map(module => `Week ${module.week}`));
  assert.ok(result.evidence.every(item => item.state === "UNAVAILABLE"));

  const emptyEvidencePassport = projectDigitalDiscipleshipPassport({
    catalog, enrollment, cohortId: null, mentorStaffId: null,
    evidence: { status: "available", snapshot: { complete: true, records: [] } }
  });
  const emptyEvidenceResult = projectPassportPresentation(emptyEvidencePassport);
  assert.ok(emptyEvidenceResult);
  assert.equal(emptyEvidenceResult.evidence.length, catalog.modules.length);
  assert.ok(emptyEvidenceResult.evidence.every(item => item.state === "OUTSTANDING"));
});

test("does not mutate the source or perform network requests", () => {
  const source = fixture();
  const before = structuredClone(source);
  const originalFetch = globalThis.fetch;
  let networkAttempts = 0;
  globalThis.fetch = async () => {
    networkAttempts++;
    throw new Error("Unexpected network access");
  };
  try {
    const output = projectPassportPresentation(source);
    assert.ok(output);
    assert.deepEqual(source, before);
    assert.equal(networkAttempts, 0);
    assert.notEqual(output.evidence, source.stages);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
