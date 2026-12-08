# Runtime Route Inventory

This document records the current HOPE API runtime route surface.

Azure Functions are configured with `authLevel: anonymous`, but protected routes enforce `HOPE_API_KEY` inside the handler through `requireApiKeyForFunction(...)` or Express `requireApiKey(...)`.

`HOPE_SYNTHETIC_VISITOR_IDS` is an optional server-side, comma-separated list
of owner-confirmed visitor IDs. It defaults to empty; surrounding whitespace
around entries is ignored, but IDs otherwise match exactly and case-sensitively.
Configured IDs are excluded from actionable six-week, Care and follow-up
queues and their counts. Directory items expose `isConfiguredSynthetic`
without changing stored provenance or deleting history. Configuration does not
grant access or bypass consent checks.

## Surface Categories

| Surface | Meaning | Auth |
|---|---|---|
| Public health | Safe liveness/version endpoints | None |
| Protected API | Product/API surface under `/api/*` | `HOPE_API_KEY` |
| Ops tooling | Dev/admin/operator tooling under `/ops/*` | `HOPE_API_KEY` |
| Internal ops | Internal projection/audit tooling under `/_ops/*` | `HOPE_API_KEY` |

## Public Health

| Method | Route | Purpose | Auth |
|---|---|---|---|
| GET | `/api/health` | API health check | None |
| GET | `/api/version` | API version/build info | None |
| GET | `/ops/health` | Local/ops host health check | None |

## Protected API

| Method | Route | Purpose | Auth |
|---|---|---|---|
| POST | `/api/visitors` | Create visitor | `HOPE_API_KEY` where protected adapter is used |
| GET | `/api/visitors` | List visitors, including additive `isConfiguredSynthetic` per item | `HOPE_API_KEY` where protected adapter is used |
| GET | `/api/visitors/{id}` | Read visitor | `HOPE_API_KEY` where protected adapter is used |
| GET | `/api/visitors/{id}/summary` | Visitor summary | `HOPE_API_KEY` |
| GET | `/api/visitors/{id}/dashboard-card` | Visitor dashboard card | `HOPE_API_KEY` |
| GET | `/api/visitors/{id}/journey` | Visitor journey | `HOPE_API_KEY` |
| GET | `/api/visitors/{id}/activity-insights` | Visitor activity insights | `HOPE_API_KEY` |
| POST | `/api/visitors/{id}/six-week-followup` | Start consent-gated six-week staff follow-up plan | `HOPE_API_KEY` |
| GET | `/api/visitors/{id}/six-week-followup` | Read six-week follow-up plan | `HOPE_API_KEY` |
| GET | `/api/six-week-followups` | Staff six-week follow-up queue | `HOPE_API_KEY` |
| POST | `/api/visitors/{id}/six-week-followup/owner` | Assign/reassign canonical Staff owner | `HOPE_API_KEY` |
| POST | `/api/visitors/{id}/six-week-followup/tasks/{weekNumber}/outcome` | Complete/skip weekly staff task | `HOPE_API_KEY` |
| POST | `/api/visitors/{id}/six-week-followup/status` | Pause/resume/cancel plan | `HOPE_API_KEY` |
| POST | `/api/formation/events` | Append Formation event | `HOPE_API_KEY`; staff mutations also require matching active canonical `x-hope-staff-actor-id` / `source.actorId` |
| GET | `/api/formation/timeline` | Formation timeline | `HOPE_API_KEY` |
| GET | `/api/formation/profiles` | Formation profiles list | `HOPE_API_KEY` |
| GET | `/api/ministry-areas?view=pastoral` | Active Ministry Area names and active Staff counts for pastoral oversight and unscoped Six-Week assignment | `HOPE_API_KEY` and verified active Pastor under trusted ministry enforcement; unavailable when that gate is off |
| GET | `/api/ministry-areas/{ministryAreaId}/staff` | Administrator-only canonical Staff roster for one Ministry Area | `HOPE_ADMIN_API_KEY` + active configured canonical administrator |
| GET | `/api/ministry-areas/{ministryAreaId}/overview` | Administrator-only, read-only descriptive view derived from canonical Ministry Area and Staff projections; not an authorization source | `HOPE_ADMIN_API_KEY` + active configured canonical administrator |
| GET | `/api/ministry-areas/{ministryAreaId}/readiness` | Administrator-only read-only operational signal derived from canonical area-owned Staff, care, and six-week queue reads; membership and leadership do not grant authorization | `HOPE_ADMIN_API_KEY` + active configured canonical administrator |
| GET | `/api/ministry-areas/{ministryAreaId}/recommended-action-worklist` | Administrator-only read-only safe records supporting the backend-authored recommendation, scoped to work owned by canonical Staff linked to the area | `HOPE_ADMIN_API_KEY` + active configured canonical administrator |
| GET | `/api/staff-identities` | Canonical projected Staff Identity directory | `HOPE_API_KEY`; trusted ministry or administrator enforcement also requires a bearer token. Non-administrators receive active assignee IDs, names, roles and status only; full details require the administrator key and verified configured administrator. |
| GET | `/api/staff-identities/entra/{entraTenantId}/{entraObjectId}` | Canonical Staff Identity lookup by Entra binding | `HOPE_API_KEY`; trusted ministry or administrator enforcement requires a verified bearer token matching the requested binding for minimal self-lookup, or the administrator key and verified configured administrator for administrative lookup. |
| GET | `/api/staff-identities/{staffId}/audit` | Sanitized immutable Staff administration history | `HOPE_ADMIN_API_KEY` + active configured canonical administrator |
| POST | `/api/staff-identities` | Create dynamic Staff Identity through immutable `staff.created` event | `HOPE_ADMIN_API_KEY` + active configured canonical administrator |
| PATCH | `/api/staff-identities/{staffId}` | Update, rebind, deactivate, or reactivate Staff Identity through immutable events | `HOPE_ADMIN_API_KEY` + active configured canonical administrator |
| GET | `/api/visitors/{id}/formation/events` | Visitor Formation events | `HOPE_API_KEY` |
| GET | `/api/visitors/{id}/formation/profile` | Visitor Formation profile | `HOPE_API_KEY` |
| POST | `/api/formation/profiles/{id}/rebuild` | Rebuild Formation profile projection | `HOPE_API_KEY` |
| POST | `/api/engagements/events` | Append Engagement event | `HOPE_API_KEY`; staff mutations also require matching active canonical `x-hope-staff-actor-id` / `source.actorId` |
| GET | `/api/engagements/timeline` | Engagement timeline | `HOPE_API_KEY` |
| GET | `/api/engagements/score` | Engagement score | `HOPE_API_KEY` |
| GET | `/api/engagements/status` | Engagement status | `HOPE_API_KEY` |
| GET | `/api/integration/timeline` | Integration timeline | `HOPE_API_KEY` |
| GET | `/api/integration/summary` | Integration summary | `HOPE_API_KEY` |
| GET | `/api/integration/timeline/global` | Global integration timeline | `HOPE_API_KEY` |
| GET | `/api/legacy/export` | Legacy export | `HOPE_API_KEY` |
| GET | `/api/dashboard/followups` | Dashboard followups/read model | `HOPE_API_KEY` |
| GET | `/api/_protected/ping` | Protected auth probe | `HOPE_API_KEY` |

When trusted ministry or administrator enforcement is enabled, routes using the
shared administrator guard require both `HOPE_ADMIN_API_KEY` and a bearer token
bound to an active canonical Staff identity in `HOPE_ADMIN_STAFF_IDS`. Supplied
actor headers must match that identity. With both enforcement gates off, the
legacy administrator-key and actor-header contract is unchanged.

For sign-in, the dashboard must forward the backend API access token as
`Authorization: Bearer <token>` on self-binding lookup and subsequent
protected requests. The token must have the configured backend audience,
permitted client and required delegated scope; an ID token is not a backend
access token. Self-lookup returns only the Staff ID, display name, role and
status. A pending result supports the separately authorized invitation
activation flow; it does not grant ministry access. Administrative lookup
also requires the administrator API key.

With trusted ministry enforcement, an authorized Pastor's successful Six-Week
plan read includes `pastoralOversight` and `pastoralOversightOnly`; the latter
identifies plans the Pastor does not personally own. When an open plan has no
responsible area, `requiresMinistryArea` is true. Requested owner options may
include `areaOptions`, containing only active area IDs, names and active Staff
counts. Empty or unavailable options do not authorize an assignment. The owner
command independently checks the selected area, consent and plan revision.
The existing administrative Ministry Area directory and detailed views remain
administrator-only; the pastoral view does not grant their privileges.

## Ops Tooling

| Method | Route | Purpose | Auth |
|---|---|---|---|
| GET | `/ops/followups` | Ops followups queue/read model | `HOPE_API_KEY` |
| GET | `/ops/task-preview-summary` | Lightweight ops task preview summary | `HOPE_API_KEY` |
| GET | `/ops/task-preview-simulation` | Ops task preview simulation | `HOPE_API_KEY` |
| GET | `/ops/visitors` | Ops visitor list | `HOPE_API_KEY` |
| POST | `/ops/visitors` | Ops visitor create/dev tooling | `HOPE_API_KEY` |
| GET | `/ops/visitors/{id}/dashboard` | Ops visitor dashboard | `HOPE_API_KEY` |
| GET | `/ops/visitors/{id}/timeline` | Ops visitor timeline | `HOPE_API_KEY` |
| POST | `/ops/visitors/{id}/events` | Ops append visitor event/dev tooling | `HOPE_API_KEY` |
| POST | `/ops/populate-dummy` | Dev dummy data tooling | `HOPE_API_KEY` |
| GET | `/ops/engagements` | Ops engagement list | `HOPE_API_KEY` |
| POST | `/ops/engagements` | Ops engagement create | `HOPE_API_KEY` |
| GET | `/ops/engagements/summary` | Ops engagement summary | `HOPE_API_KEY` |

## Internal Ops

| Method | Route | Purpose | Auth |
|---|---|---|---|
| POST | `/api/_ops/formation/profile-audit` | Formation profile audit/repair tooling | `HOPE_API_KEY` |
| GET | `/api/_ops/formation/recent-events` | Recent Formation events inspection | `HOPE_API_KEY` |

## Notes

- `/ops/*` remains dev/admin/operator tooling, not the product/public surface.
- `/api/*` is the protected product/API surface unless listed under Public Health.
- `/_ops/*` routes are internal operational tooling and should not be used as product/dashboard APIs.
- This inventory is a baseline for future route audits, authorization work, and production readiness reviews.
