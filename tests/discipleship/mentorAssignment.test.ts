import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createMentorAssignment, isMentorAssignment, isMentorSuitabilityApproval
} from "../../src/domain/discipleship/mentorAssignment";
import { createParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";
import { syntheticCatalog } from "./participantEnrollment.test";

export function mentorAssignmentFixture() {
  const catalog = syntheticCatalog();
  return {
    enrollment: createParticipantEnrollment({
      visitorId: "person-1", requestId: "enrollment-1", enrolledByStaffId: "pastor-1",
      enrolledAt: "2026-01-02T03:04:05.000Z", participationAgreed: true, catalog
    }),
    mentorStaffId: "mentor-1", suitabilityEvidenceRef: "approval-1", requestId: "assignment-1",
    assignedByStaffId: "pastor-1", assignedAt: "2026-01-02T03:04:05.000Z"
  };
}

test("mentor assignment derives enrollment identity and version without granting authority", () => {
  const input = mentorAssignmentFixture();
  const assignment = createMentorAssignment(input);
  assert.deepEqual(assignment, {
    visitorId: input.enrollment.visitorId, curriculumId: input.enrollment.curriculumId,
    curriculumVersion: input.enrollment.curriculumVersion, mentorStaffId: "mentor-1",
    suitabilityEvidenceRef: "approval-1", requestId: "assignment-1",
    assignedByStaffId: "pastor-1", assignedAt: "2026-01-02T03:04:05.000Z", status: "active"
  });
  assert.equal(Object.isFrozen(assignment), true);
  assert.equal(isMentorAssignment(assignment), true);
  assert.equal(isMentorAssignment({ ...assignment, authorizationPermitted: true }), false);
  assert.equal(input.enrollment.mentorStaffId, null);
});

test("mentor assignment rejects invalid enrollment, evidence references and timestamps", () => {
  const input = mentorAssignmentFixture();
  assert.throws(() => createMentorAssignment({ ...input, suitabilityEvidenceRef: "" }));
  assert.throws(() => createMentorAssignment({ ...input, assignedAt: "2026-01-02" }));
  const inactive = { ...input.enrollment };
  Reflect.set(inactive, "status", "inactive");
  assert.throws(() => createMentorAssignment({ ...input, enrollment: inactive }));
});

test("mentor suitability requires an explicit, well-formed approval", () => {
  assert.equal(isMentorSuitabilityApproval({ mentorStaffId: "mentor-1", status: "approved", evidenceRef: "approval-1" }), true);
  assert.equal(isMentorSuitabilityApproval({ mentorStaffId: "mentor-1", status: "rejected", evidenceRef: "approval-1" }), false);
  assert.equal(isMentorSuitabilityApproval({ mentorStaffId: "mentor-1", status: "approved" }), false);
  assert.equal(isMentorSuitabilityApproval({ mentorStaffId: "mentor-1", status: "approved", evidenceRef: "approval-1", extra: true }), false);
});
