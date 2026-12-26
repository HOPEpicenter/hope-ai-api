/**
 * Offline hybrid follow-up policy specification.
 * Unwired: explicit fictional facts only, no I/O, clock lookup, mutation,
 * reservation, credential, transport, or authority to contact anyone.
 */
export type KnownFact = boolean | "unknown";
export type CandidateChannel = "email" | "sms" | "phone_call";
export type CandidatePurpose = "welcome" | "routine" | "occasion";
export type ContactHistoryFact = Readonly<{
  personId: string;
  planId: string;
  kind: "discretionary_digital" | "qualifying_personal";
  // Only preclassified qualifying contacts/attempts belong in this ledger.
  // For each canonical person, retain one fact per logical intent.
  // Reconcile repeated provider events upstream; do not silently deduplicate
  // inconsistent logical contact facts during policy evaluation.
  // "resolved" means known counted contact, not merely a resolved failure.
  state: "resolved" | "pending" | "unknown";
  occurredAt: string | null;
  logicalIntentId: string;
  purpose: CandidatePurpose;
}>;

export type HybridFollowupCandidate = Readonly<{
  mode: "fictional";
  hypotheticalRelease: KnownFact;
  channel: CandidateChannel;
  purpose: CandidatePurpose;
  personId: string;
  planId: string;
  taskKey: string;
  logicalIntentId: string;
  actorTrusted: KnownFact;
  actorActive: KnownFact;
  actorAuthorized: KnownFact;
  canonicalLinkMatches: KnownFact;
  planStatus: "active" | "paused" | "completed" | "cancelled" | "unknown";
  revisionMatches: KnownFact;
  taskUnresolved: KnownFact;
  taskPermitted: KnownFact;
  currentConsent: "granted" | "declined" | "withdrawn" | "pending" | "unknown";
  channelPreference: "granted" | "denied" | "unknown";
  safeguardingVerified: KnownFact;
  exactReviewMatches: KnownFact;
  recipientVerified: KnownFact;
  stricterPreferencesPermit: KnownFact;
  higherPriorityCandidatePending: KnownFact;
  historyComplete: KnownFact;
  sharedCapacityAvailable: KnownFact;
  zeroIncrementalCostEstablished: KnownFact;
  asOf: string;
  approvalExpiresAt: string;
  history: readonly ContactHistoryFact[];
}>;

export type HybridFollowupCandidateDecision =
  | Readonly<{ decision: "eligible_for_further_review"; reason: "FICTIONAL_POLICY_ONLY" }>
  | Readonly<{ decision: "held" | "denied" | "suppressed"; reason:
      "FICTIONAL_SCOPE_REQUIRED" | "RELEASE_DISABLED_OR_UNKNOWN" |
      "SMS_DEFERRED" | "MANUAL_VOICE_DEFERRED" | "CHANNEL_UNKNOWN" |
      "STAFF_AUTHORITY_REQUIRED" | "CANONICAL_LINK_REQUIRED" |
      "PLAN_NOT_ACTIVE" | "TASK_NOT_PERMITTED" | "CURRENT_CONSENT_REQUIRED" |
      "CHANNEL_PREFERENCE_REQUIRED" | "SAFEGUARDING_REQUIRED" |
      "EXACT_REVIEW_REQUIRED" | "RECIPIENT_VERIFICATION_REQUIRED" |
      "TIMING_UNKNOWN" | "APPROVAL_EXPIRED" | "OUTSIDE_CONTACT_WINDOW" |
      "STRICTER_PREFERENCE_HOLD" | "PRIORITY_HOLD" |
      "HISTORY_INCOMPLETE" | "UNRESOLVED_CONTACT" |
      "HISTORY_INCONSISTENT" | "DUPLICATE_INTENT" | "DUPLICATE_WELCOME" |
      "CONTACT_SPACING" | "ROLLING_CAP" | "SHARED_CAPACITY_REQUIRED" |
      "ZERO_COST_REQUIRED" }>;

const HOUR_MS = 60 * 60 * 1000;
const SPACING_MS = 24 * HOUR_MS;
const ROLLING_MS = 168 * HOUR_MS;

// Exact UTC ISO instants only: reject ambiguous and normalized invalid dates.
function instant(value: string | null): number | null {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return null;
  const n = Date.parse(value);
  return Number.isFinite(n) && new Date(n).toISOString() === value ? n : null;
}

function nonblank(value: string): boolean {
  return typeof value === "string" && value.trim() === value && value.length > 0;
}

function localHour(time: number): number | null {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date(time));
    const part = parts.find(p => p.type === "hour");
    const hour = part ? Number(part.value) : NaN;
    return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
  } catch {
    return null;
  }
}

export function evaluateHybridFollowupCandidate(
  input: HybridFollowupCandidate
): HybridFollowupCandidateDecision {
  if (input.mode !== "fictional") return { decision: "denied", reason: "FICTIONAL_SCOPE_REQUIRED" };
  if (input.hypotheticalRelease !== true) return { decision: "held", reason: "RELEASE_DISABLED_OR_UNKNOWN" };
  if (input.channel === "sms") return { decision: "held", reason: "SMS_DEFERRED" };
  if (input.channel === "phone_call") return { decision: "held", reason: "MANUAL_VOICE_DEFERRED" };
  if (input.channel !== "email") return { decision: "denied", reason: "CHANNEL_UNKNOWN" };
  if (input.actorTrusted !== true || input.actorActive !== true || input.actorAuthorized !== true)
    return { decision: "denied", reason: "STAFF_AUTHORITY_REQUIRED" };
  if (input.canonicalLinkMatches !== true || input.revisionMatches !== true ||
      ![input.personId, input.planId, input.taskKey, input.logicalIntentId].every(nonblank))
    return { decision: "denied", reason: "CANONICAL_LINK_REQUIRED" };
  if (input.planStatus === "unknown") return { decision: "held", reason: "PLAN_NOT_ACTIVE" };
  if (input.planStatus !== "active") return { decision: "suppressed", reason: "PLAN_NOT_ACTIVE" };
  if (input.taskUnresolved !== true || input.taskPermitted !== true)
    return { decision: "denied", reason: "TASK_NOT_PERMITTED" };
  if (input.currentConsent === "pending" || input.currentConsent === "unknown")
    return { decision: "held", reason: "CURRENT_CONSENT_REQUIRED" };
  if (input.currentConsent !== "granted") return { decision: "suppressed", reason: "CURRENT_CONSENT_REQUIRED" };
  if (input.channelPreference === "unknown") return { decision: "held", reason: "CHANNEL_PREFERENCE_REQUIRED" };
  if (input.channelPreference !== "granted") return { decision: "suppressed", reason: "CHANNEL_PREFERENCE_REQUIRED" };
  if (input.safeguardingVerified !== true) return { decision: "held", reason: "SAFEGUARDING_REQUIRED" };
  if (input.exactReviewMatches !== true ||
      !["welcome", "routine", "occasion"].includes(input.purpose))
    return { decision: "held", reason: "EXACT_REVIEW_REQUIRED" };
  if (input.recipientVerified !== true) return { decision: "held", reason: "RECIPIENT_VERIFICATION_REQUIRED" };

  const now = instant(input.asOf);
  const expiry = instant(input.approvalExpiresAt);
  if (now === null || expiry === null) return { decision: "held", reason: "TIMING_UNKNOWN" };
  if (now >= expiry) return { decision: "held", reason: "APPROVAL_EXPIRED" };
  const hour = localHour(now);
  if (hour === null) return { decision: "held", reason: "TIMING_UNKNOWN" };
  if (hour < 9 || hour >= 19) return { decision: "held", reason: "OUTSIDE_CONTACT_WINDOW" };
  if (input.stricterPreferencesPermit !== true) return { decision: "held", reason: "STRICTER_PREFERENCE_HOLD" };
  if (input.purpose === "occasion" && input.higherPriorityCandidatePending !== false)
    return { decision: "held", reason: "PRIORITY_HOLD" };

  if (input.historyComplete !== true || !Array.isArray(input.history))
    return { decision: "held", reason: "HISTORY_INCOMPLETE" };

  let digitalCount = 0;
  let violatesSpacing = false;
  const seen = new Set<string>();
  for (const fact of input.history) {
    if (fact === null || typeof fact !== "object" || Array.isArray(fact) || !nonblank(fact.personId))
      return { decision: "held", reason: "HISTORY_INCONSISTENT" };
    if (fact.personId !== input.personId) {
      // Unrelated people do not consume this person's contact allowance.
      // The candidate's exact plan cannot belong to a different person.
      if (fact.planId === input.planId)
        return { decision: "held", reason: "HISTORY_INCONSISTENT" };
      continue;
    }
    if (fact.state !== "resolved") return { decision: "held", reason: "UNRESOLVED_CONTACT" };
    const at = instant(fact.occurredAt);
    if (at === null || at > now || !nonblank(fact.planId) || !nonblank(fact.logicalIntentId) ||
        !["discretionary_digital", "qualifying_personal"].includes(fact.kind) ||
        !["welcome", "routine", "occasion"].includes(fact.purpose) ||
        seen.has(fact.logicalIntentId))
      return { decision: "held", reason: "HISTORY_INCONSISTENT" };
    seen.add(fact.logicalIntentId);
    if (fact.logicalIntentId === input.logicalIntentId)
      return { decision: "held", reason: "DUPLICATE_INTENT" };
    if (input.purpose === "welcome" && fact.purpose === "welcome" && fact.planId === input.planId)
      return { decision: "held", reason: "DUPLICATE_WELCOME" };
    const age = now - at;
    if (age < SPACING_MS) violatesSpacing = true;
    if (fact.kind === "discretionary_digital" && age < ROLLING_MS) digitalCount++;
  }
  if (violatesSpacing) return { decision: "held", reason: "CONTACT_SPACING" };
  if (digitalCount >= 2) return { decision: "held", reason: "ROLLING_CAP" };
  if (input.sharedCapacityAvailable !== true) return { decision: "held", reason: "SHARED_CAPACITY_REQUIRED" };
  if (input.zeroIncrementalCostEstablished !== true) return { decision: "held", reason: "ZERO_COST_REQUIRED" };
  return { decision: "eligible_for_further_review", reason: "FICTIONAL_POLICY_ONLY" };
}
