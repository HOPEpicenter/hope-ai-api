# Six-Week Visitor Follow-Up Contract v1

**Status:** Deployed and accepted for the controlled pilot
**Owner:** HOPE backend  
**Outbound communication:** None

## Purpose

Create a deterministic six-week staff-task pathway for an eligible first-time visitor so that follow-up responsibility, due work, outcomes, and opt-out decisions remain visible and auditable.

The contract creates staff tasks only. It does not send email, text messages, place calls, or start an external workflow.

## Eligibility and Consent

A plan starts only when:

- the visitor already exists in the canonical Visitors record;
- `contactConsent` is explicitly `true`;
- the mutation actor is an active Staff identity; and
- an optional owner, when supplied, is an active canonical Staff identity.

The visitor card image that informed this phase contains real personal information and is not a development fixture. Tests must use synthetic identities only.

## Deterministic Schedule

| Week | Due offset | Staff action |
| ---: | ---: | --- |
| 1 | 2 days | Make a personal welcome call or email |
| 2 | 7 days | Invite the visitor to return |
| 3 | 14 days | Ask about needs, questions, or prayer |
| 4 | 21 days | Offer a pastoral, group, or ministry connection |
| 5 | 28 days | Discuss an appropriate next faithful step |
| 6 | 35 days | Review the relationship and record the retention outcome |

The backend derives `upcoming`, `due`, and `overdue` from the first-visit date and the read-time `asOf` timestamp. No timer function or background mutation loop is required.

## Authorization and Accountability

- The shared queue remains visible to active Staff; visibility does not confer mutation authority.
- An unassigned plan may be claimed only when `ownerStaffId` equals the acting active Staff identity.
- The assigned owner may record task outcomes and pause, resume, or cancel the plan.
- Other active Staff receive `403` for owner-only actions.
- Reassigning a claimed plan or overriding owner-only actions requires backend verification of both `x-admin-api-key` and `x-hope-admin-actor-id` against an active configured canonical administrator.
- Client-submitted role, actor, or override fields do not create administrative authority.

## Canonical Events

- `six_week_followup.plan_started`
- `six_week_followup.owner_assigned`
- `six_week_followup.task_completed`
- `six_week_followup.task_skipped`
- `six_week_followup.plan_paused`
- `six_week_followup.plan_resumed`
- `six_week_followup.plan_cancelled`

Events are immutable. Starting a plan and recording a weekly outcome are idempotent for a visitor/week. Owner changes and plan-status changes retain their event history.

## Protected Product Routes

All routes require `HOPE_API_KEY`.

| Method | Route | Purpose |
| --- | --- | --- |
| `POST` | `/api/visitors/{visitorId}/six-week-followup` | Start the consented plan idempotently. |
| `GET` | `/api/visitors/{visitorId}/six-week-followup` | Read the canonical plan and six tasks. |
| `GET` | `/api/six-week-followups` | Read active/paused staff work for Today and Care. |
| `POST` | `/api/visitors/{visitorId}/six-week-followup/owner` | Claim an unassigned plan as the acting Staff member; reassign a claimed plan only through verified administrator override. |
| `POST` | `/api/visitors/{visitorId}/six-week-followup/tasks/{weekNumber}/outcome` | Complete or skip one weekly task as the assigned owner or verified administrator. |
| `POST` | `/api/visitors/{visitorId}/six-week-followup/status` | Pause, resume, or cancel as the assigned owner or verified administrator. |

On a successful individual plan read, the optional `pastoralOversight: true`
response field is returned only when the request also supplies the existing
administrator key and an active configured administrator Staff actor. It is
a presentation capability, not a mutation credential. Existing consent checks
still apply, and a failed read is not a missing plan. Requests without those
administrator headers retain the existing API-key-only read contract; this
field does not implement administrator-only pilot or scoped Staff reads.

When trusted ministry enforcement is enabled, an active plan read may instead
include `taskCapability: { expectedLastEventId, expectedConsentRevision,
weekNumbers }` for its verified current owner. It is omitted unless the
protected writer, current consent and at least one task are actionable.
`taskCapabilityUnavailable: true` indicates that capability verification
failed; it grants no authority. The capability is presentation data, not a
mutation credential, and contains no registration history or contact details.

Trusted task-outcome requests must include the returned
`expectedLastEventId` and `expectedConsentRevision`. The backend independently
reauthorizes the actor and atomically checks both revisions at the protected
writer. A stale revision or a retry of an already completed or skipped task
fails with a conflict; clients must refresh before acting. Trusted retries do
not trigger legacy Care synchronization. With trusted enforcement off, the
existing request and response contracts remain unchanged.

If a trusted task outcome was committed but its subsequent Care
synchronization failed, the endpoint responds with status 503 and
`taskCommitted: true, careSynchronizationPending: true`. This is not
permission to retry contact. A safe trusted recovery operation remains
unavailable; completed-task retries still return a conflict.

When `FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS` is enabled, new completed contact
tasks carry a synchronization status in the original task row, committed
with the task. Successful synchronization records completion conditionally
on that row. Skipped and no-contact tasks do not require receipts. With the
feature disabled, receipt persistence and verification are not performed.
A pending status, or an older task
without status, requires review and does not establish permission to recreate
Care information. A process interruption or lost acknowledgement may leave a
pending status even when some or all Care writes succeeded.

The default-off `FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS` enables
`GET /api/visitors/{visitorId}/six-week-followup?careSyncRecovery=true` only
when trusted ministry authorization is enabled and verifies an active Pastor.
This historical status-only view does not depend on current ownership or
consent and does not return task narratives or contact details. Its per-week
receipt distinguishes `pending`, `complete`, `missing`, and `unverified`.
Every entry requires review: a `complete` receipt records the prior writer's
acknowledgement, not proof that Care records and projections still exist or
are unrestricted. A `pending` status is not permission to retry contact.

## Approved Historical Recovery Policy

Historical reconciliation is distinct from new ministry contact. A verified
active Pastor may reconcile previously authorized and committed Six-Week task
records, including after an ownership change or consent withdrawal, subject to
applicable privacy, deletion and retention restrictions. This authority does
not permit new contact, consent restoration, changes to historical task content
or general Care ownership mutations.

The approved policy is not yet implemented as a trusted recovery operation.
The existing repair path cannot establish whether a missing Care record was
deleted or is subject to a retention restriction. Recovery remains unavailable
until those restrictions can be verified without resurrecting protected data.
The existing untrusted legacy retry behavior is not this approved recovery
operation and does not provide that privacy or Pastor-only guarantee when the
feature is disabled.

For the approved controlled release, enable
`FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS` consistently on all backend workers,
alongside the trusted ministry authorization configuration. Historical contact
task retries and historical Care outcome confirmations return a
review-required conflict without writing Care events or changing task history.
First-time task completion and its normal Care synchronization remain available
under their existing authorization and consent gates. This hold does not
reconstruct, verify, or authorize recreation of missing historical Care data.

## Projection Rules

- Exactly six task definitions are backend-owned.
- A task is `due` throughout its due date in America/New_York and `overdue` after local midnight. Date-only asOf queries represent the local ministry calendar date. Existing due dates remain unchanged.
- Completed and skipped dispositions take precedence over calendar state.
- Pausing prevents task outcomes until the plan resumes.
- Cancellation ends the plan and preserves the reason.
- Completing or skipping all six tasks completes the plan.
- Missing owners are projected explicitly through `needsOwner`.
- Queue results exclude orphaned plans whose visitor record no longer exists.

## Dashboard Boundary

The dashboard may:

- show the schedule and staff-task status;
- guide staff to call or email using existing direct actions;
- collect owner, outcome, notes, pause, resume, and cancel commands; and
- present retention summaries from backend-authored facts.

The dashboard must not:

- calculate due or overdue status;
- invent task definitions or plan state;
- send automatic messages;
- contact a visitor without recorded consent; or
- create a frontend-only follow-up schedule.

## Deferred Work

- Retention reporting in Insights.
- Intake-form consent and preferred-channel controls.
- Isolated-environment end-to-end failure testing.
- Any automatic outbound communication.
