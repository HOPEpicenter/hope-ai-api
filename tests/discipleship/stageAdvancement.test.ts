import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateCompletionEvidence } from "../../src/domain/discipleship/digitalDiscipleshipPassport";
import { createStageDecision, isStageDecisionForCatalog } from "../../src/domain/discipleship/stageAdvancement";
import { passportFixture } from "./digitalDiscipleshipPassport.test";

function setup() {
  const fixture = passportFixture();
  const evidence = evaluateCompletionEvidence(fixture.catalog, fixture.enrollment, {
    status: "available",
    snapshot: { complete: true, records: fixture.catalog.modules.map(module => fixture.record(module.week)) }
  });
  return {
    fixture,
    input: {
      catalog: fixture.catalog, enrollment: fixture.enrollment, requestId: "decision-1", expectedRevision: 0,
      outcome: "APPROVE" as const, actorStaffId: "pastor-1", decidedAt: "2026-01-02T03:04:05.000Z",
      proposedStageId: fixture.catalog.stages[1].stageId, evidence
    }
  };
}

test("decision records the exact current-stage evidence and catalog-defined paired transition", () => {
  const { fixture, input } = setup();
  const decision = createStageDecision(input);
  assert.equal(decision.previousStageId, fixture.catalog.stages[0].stageId);
  assert.equal(decision.previousWeek, fixture.enrollment.week);
  assert.equal(decision.proposedStageId, fixture.catalog.stages[1].stageId);
  assert.equal(decision.proposedWeek, fixture.catalog.stages[1].firstWeek);
  assert.equal(decision.evidence.length, fixture.catalog.stages[0].lastWeek);
  assert.ok(decision.evidence.every(item => item.state === "COMPLETED" && item.evidenceRef));
  assert.equal(isStageDecisionForCatalog(decision, fixture.catalog), true);
  assert.equal(Object.isFrozen(decision.evidence[0]), true);
});

test("approval requires every current-stage module, while deferral preserves evidence states", () => {
  const { fixture, input } = setup();
  for (const state of ["OUTSTANDING", "UNVERIFIED", "UNAVAILABLE"] as const) {
    const evidence = [...input.evidence];
    evidence[0] = { state, evidenceRef: null };
    assert.throws(() => createStageDecision({ ...input, evidence }),
      { message: state === "UNAVAILABLE" ? "EVIDENCE_UNAVAILABLE" : "EVIDENCE_INSUFFICIENT" });
    const decision = createStageDecision({ ...input, outcome: "DEFER", evidence });
    assert.equal(decision.evidence[0].state, state);
  }
  assert.equal(createStageDecision({ ...input, outcome: "FURTHER_REVIEW" }).outcome, "FURTHER_REVIEW");
  assert.equal(fixture.enrollment.week, 1);
});

test("skipped, backward, and beyond-final transitions are rejected", () => {
  const { fixture, input } = setup();
  for (const proposedStageId of [fixture.catalog.stages[0].stageId, fixture.catalog.stages[2].stageId]) {
    assert.throws(() => createStageDecision({ ...input, proposedStageId }), { message: "INVALID_TRANSITION" });
  }
  const last = fixture.catalog.stages.at(-1)!;
  assert.throws(() => createStageDecision({
    ...input, enrollment: { ...fixture.enrollment, stageId: last.stageId, week: last.firstWeek },
    proposedStageId: last.stageId
  }), { message: "INVALID_TRANSITION" });
});

test("decision validation rejects malformed audit evidence and mismatched catalog versions", () => {
  const { fixture, input } = setup();
  const decision = createStageDecision(input);
  assert.equal(isStageDecisionForCatalog({ ...decision, curriculumVersion: "2.0.0" }, fixture.catalog), false);
  assert.equal(isStageDecisionForCatalog({ ...decision, evidence: decision.evidence.slice(1) }, fixture.catalog), false);
  assert.equal(isStageDecisionForCatalog({
    ...decision, evidence: decision.evidence.map((item, index) => index === 0 ? { ...item, evidenceRef: null } : item)
  }, fixture.catalog), false);
  assert.equal(isStageDecisionForCatalog({ ...decision, proposedWeek: decision.proposedWeek + 1 }, fixture.catalog), false);
});
