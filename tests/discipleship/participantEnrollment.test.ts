import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { adaptCreationPathwayCatalog } from "../../src/domain/curriculum/creationPathwayCatalogAdapter";
import { createParticipantEnrollment, isParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import { fixture } from "../curriculum/syntheticCreationPathway";

export function syntheticCatalog(version = "1.0.0") {
  const value = fixture();
  value.candidateVersion = version;
  const bytes = Buffer.from(JSON.stringify(value));
  return adaptCreationPathwayCatalog(bytes, createHash("sha256").update(bytes).digest("hex")).catalog;
}

test("enrollment derives the initial stage and version from the validated catalog", () => {
  const catalog = syntheticCatalog();
  const record = createParticipantEnrollment({
    visitorId: "person-1", requestId: "request-1", enrolledByStaffId: "pastor-1",
    enrolledAt: "2026-01-02T03:04:05.000Z", participationAgreed: true, catalog
  });
  assert.equal(record.curriculumId, catalog.curriculumId);
  assert.equal(record.curriculumVersion, catalog.version);
  assert.equal(record.stageId, catalog.stages[0].stageId);
  assert.equal(record.initialStageId, catalog.modules[0].stageId);
  assert.equal(record.week, 1);
  assert.equal(record.status, "active");
  assert.equal(record.cohortId, null);
  assert.equal(record.mentorStaffId, null);
  assert.equal(isParticipantEnrollment(record), true);
});

test("enrollment rejects invalid agreement, dates and unvalidated catalogs", () => {
  const input = {
    visitorId: "person-1", requestId: "request-1", enrolledByStaffId: "pastor-1",
    enrolledAt: "2026-01-02T03:04:05.000Z", participationAgreed: true, catalog: syntheticCatalog()
  };
  assert.throws(() => createParticipantEnrollment({ ...input, participationAgreed: false }));
  assert.throws(() => createParticipantEnrollment({ ...input, enrolledAt: "2026-01-02" }));
  assert.throws(() => createParticipantEnrollment({ ...input, catalog: structuredClone(input.catalog) }));
  assert.equal(isParticipantEnrollment({ ...createParticipantEnrollment(input), enrolledAt: "invalid" }), false);
});
