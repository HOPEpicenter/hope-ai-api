# Community Intelligence Option A architecture amendment

## Status and authorization

**PROPOSED FOR INDEPENDENT SECURITY REVIEW ONLY.** This amendment does not
authorize implementation, Entra changes, DNS changes, Azure configuration,
resource creation, source acceptance, feature activation, or spending.

It supplements the accepted production authorization proposal. It selects the
isolated Community Intelligence (CI) session as the preferred candidate for
review while preserving the existing Ministry OS authentication and ministry
modules. The separate CI session is accepted for evaluation, not as an approved
production design.

Trusted baselines:

- Backend main: `0f31f7b5facd0a61714a66169892df46342bcd55`
- Dashboard main: `5991abbc1e1e43d8acc4febce9fb09c3f0de155a`

## Existing domain and hosting evidence

Read-only evidence observed on 2026-12-21:

- `hopepicenter.org` and `www.hopepicenter.org` resolve to the existing public
  website. The apex redirects to `www`. This is consistent with the owner-stated
  DreamHost hosting; no registrar or hosting account was accessed.
- `app.hopepicenter.org` has a CNAME to an Azure Static Web Apps hostname. The
  public app responds with the existing Auth.js sign-in page, and the public
  website links visitor registration under this app domain. Preserve this
  hostname and its existing routes.
- `auth.hopepicenter.org` currently has no public A or CNAME record.
- The production Function App hostname inspection reported only
  `hope-ai-api-prod.azurewebsites.net`; no custom hostname was bound to that
  Function App at assessment time.

An absent DNS record and an absent binding on the target Function App make
`auth.hopepicenter.org` a feasible candidate, but do not prove that the name is
unreserved elsewhere in the Azure tenant. No DNS or Azure change is authorized.

## Proposed hosting and browser boundary

Reuse the existing Node.js Azure Functions Flex Consumption backend and the
existing Free Static Web Apps dashboard. Keep the existing Auth.js session and
all existing dashboard authentication behavior on `app.hopepicenter.org`.

The proposed CI API origin is `https://auth.hopepicenter.org`, with an exact
Entra redirect URI under that hostname. Use direct browser-to-Function requests;
do not use Static Web Apps' linked Functions proxy, which requires the Standard
plan. Microsoft documents custom hostnames for Free Static Web Apps and Flex
Consumption Functions, with managed TLS options. Later DNS validation and
hostname/certificate configuration require separate authorization.

The two HTTPS hostnames are different origins but share the same site. The CI
session cookie must be host-only to the API:

- `Secure`, `HttpOnly`, `Path=/`, `SameSite=Lax`
- Use a `__Host-` cookie name and omit the `Domain` attribute.
- Keep only an opaque, high-entropy session reference in the cookie.
- Browser API calls use credentials. Functions allow only the exact
  `https://app.hopepicenter.org` origin, return credentials CORS headers only
  for that origin, and never use `Access-Control-Allow-Origin: *`.
- Validate `Origin` and use CSRF protection for state-changing endpoints.
  CORS is not authentication.

Do not use the Azure default hostnames for the browser session: they are
cross-site and do not provide the intended same-site cookie boundary.

## Authentication separation and identity consistency

Keep the existing Auth.js client registration, secret, callback, cookies,
session lifetime, shared helpers, and ministry endpoints unchanged. Prefer a
dedicated Entra confidential-client registration for CI so its redirect URI,
credential, and delegated API scope do not alter the existing Auth.js client.
This is a candidate only; owner and tenant-admin approval would be required.

The Function App owns CI's authorization-code callback and MSAL Node token
lifecycle. Entra identity authenticates the principal; it does not grant HOPE
roles. The backend must validate the expected issuer, tenant, audience,
signature, authorized client, and required scope, then resolve the exact
`tenantId` and Entra object ID through canonical Staff authorization. Do not
match by email/name, accept browser-supplied identity or role claims, or trust
the Auth.js session as backend authorization. A confidential client requires
an approved app credential; the Function managed identity does not replace
that credential.

The CI cookie and MSAL cache are separate from Auth.js. Entra browser SSO may
avoid an additional interactive prompt, but does not guarantee account
selection, a shared app session, or coordinated logout. The CI backend
authorizes only the identity authenticated in its own session.

**Identity-consistency review gate:** the dashboard's Auth.js identity and the
CI session must not be represented as the same actor unless their identity
binding is established by a trusted server-side mechanism. A browser-provided
comparison is only a usability hint, not an authorization control. Hope-2018
must decide whether to:

1. Accept separate application identities and make each session's identity
   explicit to the user; or
2. Require a narrowly scoped, short-lived, single-use server-side identity
   handoff, cryptographically validated by the Function and used only to bind
   identities, not to grant CI permissions.

Option 2 would add a trust relationship and signing-key lifecycle and is not
designed or approved here. Until this gate is resolved, do not claim that the
two sessions represent the same identity.

## Dashboard integration boundary

Add only a CI-specific client integration within the existing dashboard. The
existing Auth.js session may gate entry into the CI area, but it does not grant
access to CI data. The browser talks to the CI API using the separate
host-only session cookie.

Do not change the shared Auth.js configuration, middleware, session cookie,
or server-side API helpers used by Today, People, Journey, Care, Insights, and
Admin. Do not modify visitor registration, six-week follow-up, or other
ministry APIs. A system-wide authentication migration is not required by this
proposal.

## Session lifecycle, logout, and revocation

Store session metadata and serialized MSAL cache server-side. Use encrypted
cache payloads and ETag compare-and-swap with a distributed refresh lock and
fencing revision so concurrent Function instances cannot overwrite newer
credential state. Keep consistency-sensitive entities within a Table partition;
uncertain writes, stale revisions, or unavailable storage/key services fail
closed. Never use process-local memory as the authority or blindly retry an
ambiguous refresh.

Candidate expiry policy for review: 30 minutes idle and an 8-hour absolute
maximum. These values are not approved. Enforce expiry and revocation in
server-side state, not only in cookie lifetime. Logout revokes the CI session,
invalidates its cache, and expires the cookie. On every protected operation,
recheck canonical Staff status and the requested module permission; permission
revocation must deny the next protected request.

**Coordinated logout review gate:** the existing Ministry OS logout and CI
logout are independent. A future unified sign-out action should request CI
server-side revocation as well as perform the existing Auth.js sign-out. It
must not silently report complete logout if CI revocation fails. Hope-2018 and
the owner must decide whether to block completion or show an explicit partial
logout warning with the remaining CI expiry bound. No sign-out behavior is
changed by this amendment.

## Storage, key management, and managed identity

Use a dedicated production StorageV2 account for CI session/cache Tables.
Reuse of the ministry storage account is not established because shared-key
access and all effective writers have not been proven safe. Do not change
existing ministry storage settings or credentials. Prefer Entra data-plane
authorization and disable account-key access on the dedicated account if
compatible with the approved host design.

Use a separate production Key Vault Standard, not the staging C6 vault. The
candidate design uses envelope encryption for persisted MSAL cache material,
with a software-protected Key Vault key for wrapping per-record data keys and
the approved confidential-client credential stored server-side. Define
rotation, versioning, recovery, and access logging before implementation.

The production Function App's system-assigned identity is app-wide, not
function-route-specific. Grant only the minimum Table and Key Vault data
operations at the narrowest supported scopes. All functions in the existing
Function App share that identity and could access resources granted to it.
Hope-2018 must explicitly accept this as the backend deployment trust boundary.
If it is not acceptable, a separate Function App/identity boundary would need
a new architecture and cost decision; it is not authorized here.

## Backend authorization and feature boundaries

The backend remains authoritative for canonical Staff identity, active status,
Pastor/designated-acceptor checks, and module-specific authorization. A valid
Entra session is necessary but does not grant ministry access. Reuse existing
canonical Staff and geographic-profile services; do not create a competing
identity or role store.

CI endpoints remain limited to the approved read-only Community 360 and
verification capabilities. Source acceptance and activation are separate
future gates. Keep Community Intelligence default-disabled until separately
authorized. Do not call, import, emulate, or relax the local-only custody
interface; its readiness flags and restrictions remain unchanged.

Senior Pastor module-specific Staff access assignment and revocation remain
deferred roadmap work. Future grants must be backend-enforced, least-privilege,
auditable, and revocable; the dashboard must not become the authority.

## Targeted synthetic acceptance for a future implementation

After separate implementation approval, reuse existing evidence and add only
focused tests for the changed boundary:

1. Browser tests confirm exact-origin credentialed requests, cookie attributes,
   CSRF rejection, and rejection of other origins or wildcard CORS.
2. Synthetic Entra tests cover callback state/nonce, redirect binding, replay,
   wrong tenant/audience/client, and no token/cache disclosure to browser,
   URL, logs, or error payloads.
3. Session tests cover expiry, concurrent refresh across two instances,
   ETag conflicts, stale fencing, storage/key failure, revocation, and the
   approved identity-mismatch behavior.
4. Logout tests cover both sessions and the approved failure behavior when CI
   revocation is unavailable.
5. Backend tests deny missing/ambiguous/inactive Staff, wrong role or module
   permission, and permissions revoked after sign-in.
6. Regression tests verify the existing Auth.js login and existing ministry,
   visitor registration, and six-week follow-up behavior remain unchanged.
7. Tests prove the CI path does not use or activate local-only custody.

Use synthetic identities and local/test storage only. Emulator tests do not
prove production RBAC or Azure isolation; those require a separately authorized
configuration review. No tests were run for this documentation-only amendment.

## Incremental cost and dependencies

Reuse the accepted 01Z5H1 workload estimate: approximately `$0.03-$0.13` per
month (`$0.31-$1.59` per year) for modeled Function, Table, and Key Vault
usage. This is not a billing forecast. Dedicated Table storage adds metered
capacity and transaction use; Key Vault operations remain metered.

No SWA/App Service upgrade, new domain, or Redis is proposed. The existing
domain and supported custom-host/TLS capabilities avoid those purchases.
Potential private networking, monitoring, data egress, additional Entra
licensing, DNS-provider charges, and a separate Function App are unpriced
dependencies and require an owner cost decision if review requires them.

## Independent review and owner decisions

Request substantive Hope-2018 security findings on:

- Separate-session usability, identity binding, account mismatch, and logout
  failure semantics.
- Entra client isolation and server-side MSAL credential/cache lifecycle.
- Same-site cookie, exact-origin CORS, CSRF, session expiry, and revocation.
- Dedicated Storage/Key Vault isolation and the Function App-wide identity.
- Canonical Staff/module authorization, local-only custody separation, and
  deferred Senior Pastor access management.
- Synthetic acceptance evidence and all unpriced dependencies.

Before any implementation, owners must resolve the identity-binding and
coordinated-logout gates, approve the Entra client/scopes, hostname, dedicated
resources, identity/RBAC, and cost exposure, and separately authorize each
implementation phase. Review approval is not implementation authorization.

## Existing Microsoft guidance

- [Static Web Apps plans and domains](https://learn.microsoft.com/en-us/azure/static-web-apps/plans)
- [Static Web Apps custom domains](https://learn.microsoft.com/en-us/azure/static-web-apps/custom-domain)
- [Flex Consumption custom domains](https://learn.microsoft.com/en-us/azure/azure-functions/flex-consumption-how-to)
- [MSAL Node confidential clients](https://learn.microsoft.com/en-us/entra/msal/javascript/node/initialize-confidential-client-application)
- [MSAL Node token caching](https://learn.microsoft.com/en-us/entra/msal/javascript/node/caching)
- [Azure Table Storage security](https://learn.microsoft.com/en-us/azure/storage/tables/secure-tables)
