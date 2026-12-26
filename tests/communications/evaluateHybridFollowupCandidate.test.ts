import assert from "node:assert/strict";
import {
  evaluateHybridFollowupCandidate,
  type HybridFollowupCandidate,
  type ContactHistoryFact
} from "../../src/domain/communications/evaluateHybridFollowupCandidate";

// All values are fictional. No provider, database, clock, or runtime fixtures.
function candidate(overrides: Partial<HybridFollowupCandidate> = {}): HybridFollowupCandidate {
  return {
    mode: "fictional", hypotheticalRelease: true, channel: "email", purpose: "routine",
    personId: "P-A", planId: "Plan-A", taskKey: "Week-2", logicalIntentId: "C-A",
    actorTrusted: true, actorActive: true, actorAuthorized: true, canonicalLinkMatches: true,
    planStatus: "active", revisionMatches: true, taskUnresolved: true, taskPermitted: true,
    currentConsent: "granted", channelPreference: "granted", safeguardingVerified: true,
    exactReviewMatches: true, recipientVerified: true, stricterPreferencesPermit: true,
    higherPriorityCandidatePending: false, historyComplete: true, sharedCapacityAvailable: true,
    zeroIncrementalCostEstablished: true, asOf: "2027-01-10T15:00:00.000Z",
    approvalExpiresAt: "2027-01-11T23:00:00.000Z", history: [], ...overrides
  };
}
function fact(at: string | null, overrides: Partial<ContactHistoryFact> = {}): ContactHistoryFact {
  return {
    personId: "P-A", planId: "Plan-A", kind: "discretionary_digital", state: "resolved",
    occurredAt: at, logicalIntentId: "C-B", purpose: "routine", ...overrides
  };
}
function reason(
  overrides: Partial<HybridFollowupCandidate>, expected: string,
  decision: "held" | "denied" | "suppressed" = "held"
): void {
  const result = evaluateHybridFollowupCandidate(candidate(overrides));
  assert.deepEqual(result, { decision, reason: expected });
}
function eligible(overrides: Partial<HybridFollowupCandidate> = {}): void {
  assert.deepEqual(evaluateHybridFollowupCandidate(candidate(overrides)), {
    decision: "eligible_for_further_review", reason: "FICTIONAL_POLICY_ONLY"
  });
}

// A01/A05: disabled release, authority, task and review remain fail closed
{
  reason({ hypotheticalRelease: false }, "RELEASE_DISABLED_OR_UNKNOWN");
  reason({ hypotheticalRelease: "unknown" }, "RELEASE_DISABLED_OR_UNKNOWN");
  reason({ actorTrusted: false }, "STAFF_AUTHORITY_REQUIRED", "denied");
  reason({ actorActive: false }, "STAFF_AUTHORITY_REQUIRED", "denied");
  reason({ actorAuthorized: "unknown" }, "STAFF_AUTHORITY_REQUIRED", "denied");
  reason({ canonicalLinkMatches: false }, "CANONICAL_LINK_REQUIRED", "denied");
  reason({ revisionMatches: false }, "CANONICAL_LINK_REQUIRED", "denied");
  reason({ taskUnresolved: false }, "TASK_NOT_PERMITTED", "denied");
  reason({ taskPermitted: false }, "TASK_NOT_PERMITTED", "denied");
  reason({ exactReviewMatches: false }, "EXACT_REVIEW_REQUIRED");
  reason({ recipientVerified: false }, "RECIPIENT_VERIFICATION_REQUIRED");
  reason({ approvalExpiresAt: "2027-01-10T15:00:00.000Z" }, "APPROVAL_EXPIRED");
}

// A04: current consent, preference, safeguarding and active plan are required
{
  for (const currentConsent of ["declined", "withdrawn"] as const)
    reason({ currentConsent }, "CURRENT_CONSENT_REQUIRED", "suppressed");
  for (const currentConsent of ["pending", "unknown"] as const)
    reason({ currentConsent }, "CURRENT_CONSENT_REQUIRED");
  for (const planStatus of ["paused", "completed", "cancelled"] as const)
    reason({ planStatus }, "PLAN_NOT_ACTIVE", "suppressed");
  reason({ planStatus: "unknown" }, "PLAN_NOT_ACTIVE");
  reason({ channelPreference: "unknown" }, "CHANNEL_PREFERENCE_REQUIRED");
  reason({ channelPreference: "denied" }, "CHANNEL_PREFERENCE_REQUIRED", "suppressed");
  reason({ safeguardingVerified: "unknown" }, "SAFEGUARDING_REQUIRED");
}

// A03: Eastern window inclusive at 09:00, exclusive at 19:00; strict time
{
  reason({ asOf: "2027-01-10T13:59:59.999Z" }, "OUTSIDE_CONTACT_WINDOW");
  eligible({ asOf: "2027-01-10T14:00:00.000Z" });
  eligible({ asOf: "2027-01-10T23:59:59.999Z" });
  reason({ asOf: "2027-01-11T00:00:00.000Z" }, "OUTSIDE_CONTACT_WINDOW");
  reason({ asOf: "2027-02-30T15:00:00.000Z" }, "TIMING_UNKNOWN");
  reason({ asOf: "2027-01-10T10:00:00" }, "TIMING_UNKNOWN");
  reason({ stricterPreferencesPermit: false }, "STRICTER_PREFERENCE_HOLD");
}

// A03: 24 elapsed hours, including across Eastern daylight saving transition
{
  reason({ history: [fact("2027-01-09T15:00:00.001Z")] }, "CONTACT_SPACING");
  eligible({ history: [fact("2027-01-09T15:00:00.000Z")] });
  reason({ asOf: "2027-03-14T14:00:00.000Z", approvalExpiresAt: "2027-03-15T21:00:00.000Z",
    history: [fact("2027-03-13T15:00:00.000Z", { kind: "qualifying_personal" })] }, "CONTACT_SPACING");
  eligible({ asOf: "2027-03-14T15:00:00.000Z", approvalExpiresAt: "2027-03-15T21:00:00.000Z",
    history: [fact("2027-03-13T15:00:00.000Z", { kind: "qualifying_personal" })] });
}

// A02: combined 168-hour cap, canonical person, older resolved boundary
{
  const recent = fact("2027-01-08T15:00:00.000Z", { logicalIntentId: "C-C" });
  reason({ history: [fact("2027-01-03T15:00:00.001Z"), recent] }, "ROLLING_CAP");
  eligible({ history: [fact("2027-01-03T15:00:00.000Z"), recent] });
  eligible({ history: [recent, fact("2027-01-10T14:59:00.000Z", { personId: "P-B" })] });
  eligible({ history: [recent, fact("2027-01-07T15:00:00.000Z", { kind: "qualifying_personal" })] });
}

// A02/A03: unresolved history never ages out; malformed or duplicate facts hold
{
  reason({ historyComplete: "unknown" }, "HISTORY_INCOMPLETE");
  reason({ history: [fact("2026-12-01T15:00:00.000Z", { state: "pending" })] }, "UNRESOLVED_CONTACT");
  reason({ history: [fact(null, { state: "unknown" })] }, "UNRESOLVED_CONTACT");
  reason({ history: [fact(null)] }, "HISTORY_INCONSISTENT");
  reason({ history: [null as unknown as ContactHistoryFact] }, "HISTORY_INCONSISTENT");
  reason({ history: [undefined as unknown as ContactHistoryFact] }, "HISTORY_INCONSISTENT");
  const sparseHistory = new Array<ContactHistoryFact>(1);
  reason({ history: sparseHistory }, "HISTORY_INCONSISTENT");
  reason({ history: [fact("2027-01-11T15:00:00.000Z")] }, "HISTORY_INCONSISTENT");
  reason({ history: [fact("2027-01-02T15:00:00.000Z"), fact("2027-01-04T15:00:00.000Z")] }, "HISTORY_INCONSISTENT");
  reason({ history: [fact("2027-01-02T15:00:00.000Z", { logicalIntentId: "C-A" })] }, "DUPLICATE_INTENT");
  reason({ purpose: "welcome", history: [fact("2027-01-01T15:00:00.000Z", { purpose: "welcome" })] }, "DUPLICATE_WELCOME");
  reason({ purpose: "occasion", higherPriorityCandidatePending: true }, "PRIORITY_HOLD");
}

// A07/A08: unavailable capacity, no established zero cost, SMS and phone integration hold
{
  reason({ sharedCapacityAvailable: "unknown" }, "SHARED_CAPACITY_REQUIRED");
  reason({ zeroIncrementalCostEstablished: "unknown" }, "ZERO_COST_REQUIRED");
  reason({ channel: "sms" }, "SMS_DEFERRED");
  reason({ channel: "phone_call" }, "MANUAL_VOICE_DEFERRED");
  eligible();
}
