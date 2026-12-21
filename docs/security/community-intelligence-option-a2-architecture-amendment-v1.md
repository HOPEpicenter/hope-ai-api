# Community Intelligence Option A2 architecture amendment

## Status and scope

**Proposed for consolidated independent Hope-2018 security review only.**
This amendment selects Option A2 as the preferred candidate: a separate Azure
Functions Flex Consumption Function App and system-assigned managed identity
for Community Intelligence (CI). It does not authorize implementation,
provisioning, configuration, DNS or Entra changes, source acceptance, feature
activation, or spending.

It supplements the accepted production authorization proposal and the
Option A amendment. Those existing documents remain unchanged. This amendment
updates the hosting and session design for CI while preserving existing
Ministry OS authentication and operations.

Trusted baselines:

- Backend main: `1373f92245d61eab9bf642520f6883603d02f11f`
- Dashboard main: `5991abbc1e1e43d8acc4febce9fb09c3f0de155a`

## Proposed architecture

```text
Browser
  +-- https://app.hopepicenter.org
  |    Existing Static Web Apps dashboard and Auth.js session (unchanged)
  \-- https://auth.hopepicenter.org
       Separate CI Function App / CI-only host cookie
       +-- Dedicated Entra confidential client and server-side MSAL cache
       +-- Dedicated host/deployment storage, cache storage, and Key Vault
       \-- Existing backend API, using a delegated user access token
            \-- Canonical Staff and current authorization checks
```

The browser never receives an access token, refresh token, client credential,
or MSAL cache. The CI Function App never reads canonical Staff storage directly.
The existing backend remains the authority for Staff identity and access.

The two HTTPS origins are distinct but same-site. Direct browser-to-CI requests
use a host-only session cookie and an exact-origin CORS policy; do not use the
Static Web Apps linked Functions proxy.

## Infrastructure isolation

- Create a separate Flex Consumption plan and CI Function App. Flex supports
  one app per plan. Use on-demand execution with zero always-ready instances;
  no dedicated S1 App Service plan is proposed.
- Give the CI Function App its own system-assigned managed identity. It is an
  app-wide identity, not a per-function identity.
- Use one dedicated StorageV2 account for Functions host and deployment
  storage where the supported identity-based configuration permits it. Keep
  this account separate from the CI session/cache account.
- Use a separate production StorageV2 account for the CI Table session/cache.
  Keep the MSAL cache encrypted at the application layer with the reviewed
  envelope-encryption design. Azure Storage server-side encryption is enabled
  by default; customer-managed storage-account keys are not assumed necessary.
- Use a dedicated production Key Vault Standard with software-protected keys.
  Do not use the staging C6 vault. Store the confidential-client credential
  server-side and use the approved Key Vault key for cache-envelope wrapping.
  Premium HSM is not required by this proposal.
- Assign only the data-plane rights the CI app needs, scoped to its own host,
  deployment, cache, key, and secret resources. Do not assign subscription-wide
  or general Contributor rights to the runtime identity. Do not give the CI
  identity access to backend Staff storage.
- Use a separate protected deployment target and a distinct, narrowly scoped
  deployment identity. The existing backend repository can be retained; a
  separate repository is not required. Do not let the CI deployment identity
  deploy the existing ministry backend.
- Preserve the existing production Function App, Static Web Apps, staging,
  permanent visitor registration, six-week follow-up, discipleship, ministry
  records, and recovery resources.

## Authentication and session security

### Existing Ministry OS authentication

Keep the existing Auth.js provider, client registration, callbacks, cookies,
session behavior, ministry helpers, and logout behavior unchanged. The Auth.js
session may gate entry into the CI area, but does not grant CI data access.
Ministry OS logout does not silently log the user out of CI.

### Separate CI session and account handling

Use a dedicated Entra confidential-client registration for the CI callback,
delegated API permission, and server-side MSAL lifecycle. A dedicated
registration, consent, credential, and production configuration are not
assumed to exist.

Use authorization code flow with PKCE and validate state, nonce, exact
redirect URI, and replay protection. Require explicit account selection for
CI sign-in and account switching. Ministry OS and CI are intentionally
separate authenticated sessions and may represent different accounts.
Clearly identify the account represented by each session. Offer an advisory
warning when the browser can compare the accounts and they differ, together
with explicit CI sign-out and account-switching controls. A browser-side
comparison is only a usability safeguard: it does not bind identities,
authorize an API call, or block a direct API request. Missing or unavailable
comparison data must never grant access.

The CI backend independently authenticates and authorizes the identity in
the CI session's delegated token on every protected operation. The Auth.js
session and any browser comparison do not grant CI data access. Do not
introduce a signed or cryptographic identity handoff, shared authentication
secret, or other identity-binding mechanism in this design.

### Cookie, CORS, and CSRF

- Use an opaque session reference only in a host-only `__Host-` CI session
  cookie. Set `Secure`, `HttpOnly`, `Path=/`, and `SameSite=Lax`; omit the
  `Domain` attribute. Keep tokens out of cookies and browser storage.
- Allow credentialed browser requests only from the exact
  `https://app.hopepicenter.org` origin. Never reflect arbitrary origins or
  use wildcard CORS.
- For protected browser API requests where `Origin` is required, validate the
  exact origin and independently validate a server-side CSRF proof, including
  on state-changing endpoints. CORS and `SameSite` are not authorization or
  complete CSRF protection.
- Distinguish ordinary protected API requests from OAuth navigation and the
  authorization callback. The callback may arrive through a top-level
  cross-site navigation; validate its state, nonce, PKCE, exact redirect URI,
  and callback correlation rather than treating it as an ordinary
  credentialed API request. Reject replay, fixation, open redirects,
  ambiguous headers, and malformed requests. Return `no-store` responses for
  sensitive paths.

### Expiry, refresh, and revocation

Proposed limits for review are 30 minutes idle and 8 hours absolute. Enforce
them using authoritative server-side state; refresh must never extend the
absolute expiry. The browser cookie lifetime is not the authorization source.

Keep serialized MSAL state and session metadata in encrypted distributed
storage. Coordinate refresh across instances with a distributed lock,
ETag/compare-and-swap, and a monotonic fencing revision. A stale revision,
uncertain write, unavailable storage/key, invalid refresh result, or unavailable
backend must fail closed; do not rely on process memory or blindly retry an
ambiguous refresh.

CI logout independently revokes the CI server session and invalidates its
cache, then expires its cookie. It does not change Auth.js or promise that the
browser's Entra SSO session ended. Keep logout controls distinct. If a future
combined sign-out is approved, report each session result independently.

If server-side CI revocation cannot be confirmed, clear visible CI data, block
CI use, and show an explicit incomplete-logout warning with retry guidance and
the maximum remaining expiry. Do not report logout success. Protected calls
must fail closed when authoritative session state is unavailable.

### Residual access-token validity

CI session/cache revocation does not invalidate an already-issued Entra API
access token that has escaped the server; it can remain valid until its
`exp`. Keep tokens server-side, minimize their persistence, never log them,
and recheck canonical authorization at the backend for every protected
operation. The CI app must be the only normal holder and caller of the token.

Independent review must decide whether this bounded token lifetime is
acceptable. If immediate revocation of a leaked token is required, a backend
session/revocation check or other separately approved token-introspection
design is necessary. Cache deletion or a browser logout alone is insufficient.

## Backend authorization

The backend remains authoritative for canonical Staff binding, active status,
current role, and resource authorization. Do not trust browser-supplied Staff
IDs, names, email addresses, roles, or permission claims as authorization.
Do not duplicate canonical Staff records or create durable permissions from
token claims.

The approved CI operation for this design is the existing geographic-profile
read operation implemented by `communityIntelligenceGeographicProfile`.
Its current delegated permission is the API scope `staff.access`. The backend
must validate, independently and for this operation, the expected tenant and
issuer, API audience, the dedicated CI client identity, the required
delegated `staff.access` scope, and the permitted read operation. The backend
must then resolve the token subject to canonical active Staff and initially
permit the Pastor role only. Each condition is required; failure or
ambiguity denies access. The CI app calls only this backend operation with
its server-held delegated user token and never queries Staff storage.

The authorization contract is default-deny and route-specific. The dedicated
CI client may be accepted only by the geographic-profile read operation with
the required scope; it must not be added to
`HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS` or any equivalent shared client
authorization boundary. Any route-specific client configuration and
enforcement changes, including whether a separately approved narrower scope
is needed, require separate implementation approval. Do not broaden another
route's clients or permissions as a side effect. Missing, ambiguous, or
unexpected client, tenant, issuer, audience, scope, operation, Staff status,
or role denies access.

The package lifecycle endpoint is not part of this CI delegated read
contract. Preserve its existing API-key and designated-Pastor requirements;
do not authorize lifecycle operations, source acceptance, or activation
through the normal CI read path.

Keep the normal CI read path separate from source acceptance and activation.
The package lifecycle endpoint retains its designated-Pastor acceptance gate;
CI read authorization does not satisfy Senior Pastor identity verification,
governance approval, operational Census source acceptance, or feature
activation. Preserve local-only token-custody restrictions and do not call,
import, emulate, or relax that interface.

Senior Pastor module-specific Staff access assignment and revocation remain
deferred roadmap work. Do not add a new module grant or dashboard-owned
authorization mechanism in this phase.

## Configuration and operational dependencies

The following are proposed prerequisites, not existing configuration:

1. A separate Flex Function App and plan, on-demand with zero always-ready
   instances, and independent system-assigned identity.
2. Dedicated host/deployment storage, encrypted CI cache storage, and
   production Key Vault Standard; managed-identity connections and narrow
   data-plane RBAC.
3. Dedicated Entra confidential-client registration, exact redirect URI,
   delegated API scope, tenant consent, and credential rotation/expiry
   procedures. Store the credential server-side; define rotation overlap,
   expiry alerts, and recovery.
4. Route-specific backend client/scope enforcement for the geographic-profile
   read operation and proof that the dedicated CI client is not implicitly
   authorized for package lifecycle, source acceptance, activation, or
   unrelated Staff operations. Do not add it to the shared client allowlist.
5. An Application Insights component and Log Analytics destination. Reuse an
   existing production workspace only if access isolation and remaining shared
   ingestion/retention allowances are verified. Do not log tokens or cache
   contents. Use sampling for high-volume diagnostic traces without dropping
   required security/audit events. Baseline retention is 31 days; longer
   retention is chargeable.
6. DNS ownership validation and a custom-host binding for
   `auth.hopepicenter.org`, with TLS. The existing domain can be used; no
   domain purchase is proposed. A supported App Service managed certificate
   is the no-certificate-purchase candidate, subject to hostname validation
   and certificate constraints.
7. An independent owner/security decision on public versus private storage
   and Key Vault endpoints. Flex supports VNet integration and private
   endpoints, but their necessity is not established by this design. Do not
   omit controls required by independent review to meet the cost target.
8. A separate protected deployment target using the backend repository where
   feasible, an app-scoped deployment identity, and a recovery plan. Do not
   restore old CI cache state in a way that resurrects expired or revoked
   sessions; cache loss may require users to authenticate again.
9. Confirmation of subscription eligibility and remaining shared Flex and
   Azure Monitor free allowances, regional quota headroom, GitHub runner
   eligibility, and any Entra licensing or tenant-policy requirements.

### Conditional review and owner gates

These are outstanding review and acceptance gates, not approved configuration
or implementation:

- Establish the actual Entra API access-token lifetime from the authorized
  configuration. Obtain explicit owner acceptance of the residual validity
  window after CI session/cache revocation, or separately approve additional
  backend revocation or introspection controls.
- Define key-version retention and encryption-key rotation, confidential
  credential rotation and overlap, and recovery procedures. Recovery must
  not restore expired or revoked sessions.
- During separately authorized live infrastructure acceptance, verify the
  Function App managed identity, resource-scoped RBAC, and protected
  deployment isolation.
- Obtain an independent security/owner decision on public versus private
  networking; the cost target does not decide which controls are necessary.
- Approve required security/audit events, retention, monitoring, and alerting,
  and verify that sampling cannot drop required events.
- Approve final infrastructure configuration and spending before provisioning
  or use. The conditional $5/month planning target and existing estimate do
  not price or approve unresolved security controls, unpriced dependencies,
  or variable charges.

## Consolidated cost model

This is a planning estimate, not a quote or spending authorization. It reuses
the accepted workload and adds explicit host-storage and monitoring
assumptions:

- 2,000 sessions/month; 8,000 executions; 4,000 GB-seconds.
- 16,000 Table operations; 20 MB cached data; 8,000 Key Vault operations.
- On-demand Flex only; zero always-ready instances.
- 250 MB deployment package in Hot LRS host/deployment storage.
- 0-1 GB/month of billed Analytics telemetry, with 31-day retention.
- No private endpoints, paid Entra license, or paid DNS-provider change in the
  base estimate. US public list prices are illustrative; actual region,
  agreement, currency, and usage may differ.

| Resource | Monthly estimate | Annual estimate | Basis and exclusions |
|---|---:|---:|---|
| Flex execution | $0-$0.107 | $0-$1.29 | 8,000 executions and 4,000 GB-s; zero if eligible shared grant remains |
| Host/deployment storage | about $0.005 | about $0.06 | 250 MB Hot LRS capacity; transactions not modeled |
| CI Table cache | about $0.0015 | about $0.02 | 20 MB and 16,000 Table operations |
| Key Vault Standard | about $0.024 | about $0.29 | 8,000 operations at the published software-key/secret operation rate |
| Application Insights / Log Analytics | $0-$2.76 | $0-$33.12 | 0-1 GB billed ingestion after any shared free allowance; no extended retention |
| Flex plan, managed identity, RBAC, Entra app registration | $0 fixed | $0 fixed | Does not include licensing or operational labor |
| DNS and eligible managed TLS certificate | $0 Azure assumed | $0 Azure assumed | Provider/contract charges not verified |

Estimated total under these assumptions: **about $0.03-$2.90/month** or
**$0.37-$34.80/year**, before host-storage transactions, egress, regional
variations, licensing, or other unpriced dependencies.

The conditional **$5/month** planning target is feasible for this workload
only if required security controls are met without private endpoints, billed
telemetry remains within the modeled limit, and no additional licensing or
provider charges apply. It is not a hard cap or a spending approval.

### Allowances and private-network scenario

The published Flex on-demand grant is 250,000 executions and 100,000 GB-s per
month per eligible pay-as-you-go subscription, shared across that
subscription's Function Apps. The modeled CI workload is below that alone;
other apps may consume it first. Azure Monitor's first 5 GB/month free
ingestion is likewise shared at billing-account level. Eligibility and
remaining usage are unknown.

These allowances reduce eligible bills; they do not mean zero resource
consumption. Any nonprofit grant or credit is separate. Its eligibility,
term, covered services, account association, and remaining balance must be
confirmed by the owner; the stated $2,000 grant is not assumed to guarantee
zero out-of-pocket cost.

If private connectivity is required, an illustrative minimum of five private
endpoints at $0.01/hour is about $36.50/month. Four private DNS zones at
$0.50/zone/month add about $2/month, for roughly **$38.50/month before
traffic charges**. A Private DNS Resolver, if hybrid/custom DNS requires it,
is separately priced and can exceed this entire target by itself. Endpoint
count and network design require independent determination.

## Targeted synthetic acceptance

After separate implementation approval, use synthetic identities and isolated
test storage to verify:

- Auth.js and existing ministry, visitor-registration, follow-up, and
  discipleship behavior is unchanged.
- Explicit CI account selection/switching and clear identification of both
  sessions; a different-account warning is advisory only. CI authorization
  is based only on the CI identity and backend checks, never browser
  comparison or UI state.
- Callback state, nonce, PKCE, exact redirect, replay, wrong tenant/issuer/
  audience/client/scope, and ID-token rejection. Verify the geographic-profile
  read succeeds only for its configured CI client, delegated `staff.access`
  scope, permitted operation, canonical active Staff, and Pastor role.
- Deny package lifecycle, source acceptance, activation, unrelated ministry
  routes, unauthorized clients, incorrect scopes, inactive Staff, and
  unauthorized roles. Verify existing API-key and designated-Pastor lifecycle
  requirements remain necessary.
- Exact cookie attributes (`__Host-` prefix, `Secure`, `HttpOnly`, `Path=/`,
  `SameSite=Lax`, no `Domain`), exact-origin credentialed CORS, independent
  server-side CSRF proof, and denial of unauthorized cross-origin requests.
- Reject untrusted or missing `Origin` on protected browser requests where
  `Origin` is required, invalid CSRF proof, and invalid callback correlation.
  Exercise OAuth top-level navigation/callback separately from ordinary
  protected API requests; do not rely on `SameSite` or CORS alone.
- Canonical Staff missing, ambiguous, inactive, wrong-role, and changed-status
  cases; denial after revocation.
- Session idle/absolute expiry, two-instance refresh races, ETag conflicts,
  stale fencing, storage/key failure, and uncertain writes.
- Independent CI/Auth.js logout; explicit incomplete-logout behavior; no
  success response when server revocation is uncertain.
- No browser, URL, log, or error disclosure of tokens or MSAL cache.
- CI identity and deployment principal cannot access Staff storage; route
  restrictions prevent the read path from accepting sources or activating
  features.
- Local-only custody remains unused and disabled.

Synthetic tests do not establish production RBAC, DNS/TLS, Entra consent,
network isolation, or billing behavior.

## Separate live infrastructure acceptance

Any future live acceptance must be a separately authorized phase. It must
verify, without using production Staff data or credentials in test evidence:

- The new app, plan, identity, storage, vault, and monitoring are isolated
  from existing ministry, staging, and recovery resources.
- The runtime identity and deployment identity have only approved, scoped
  permissions; shared-key access and secret exposure are addressed.
- The dedicated client, redirect, consent, delegated scope, and route-specific
  client restriction match the reviewed design.
- DNS/TLS, exact-origin policy, private-network decision, retention, alerting,
  and recovery behavior are configured as approved.
- Regional quota, applicable free allowances, current nonprofit credits,
  estimated monthly consumption, and owner budget controls are verified.

No live acceptance, Staff query, source acceptance, or feature activation is
authorized by this amendment.

## Documentation-only CI and deployment gate

At the trusted backend baseline, the repository is public and the automatic
`CI - Build + Regression + Smoke` pull-request workflow uses the standard
`ubuntu-22.04` hosted runner. GitHub documents standard hosted runner usage as
free for public repositories. This workflow builds and runs local/synthetic
checks; it does not deploy to Azure or publish a package.

The `Phase C Linux Package Build Only` workflow is path-filtered to source,
build, and package inputs; this documentation path does not match it. It
assembles a build artifact, not a package release. Production and staging
deployment workflows, the watchdog deployment workflow, and production OIDC
verification are `workflow_dispatch` only. No manual workflow trigger or
rerun is authorized. The automatic standard free-runner PR CI is the only
expected workflow activity for this documentation change.

## Backend-first sequence and governance

Subject to independent review and separate authorization:

1. Approve the resource boundary, cost model, delegated API scope, and
   route-specific client restrictions.
2. Implement and independently test the backend authorization contract first;
   preserve existing Pastor-only geographic read authorization.
3. Provision and accept the isolated Function App, identity, storage, Key
   Vault, monitoring, DNS/TLS, and protected deployment boundary in a separate
   infrastructure phase.
4. Implement the server-side CI session and dashboard integration as separate
   reviewed phases; keep Auth.js unchanged.
5. Keep Senior Pastor identity verification and operational Census source
   acceptance separate from the CI read path. Feature activation remains a
   further independent gate.

Request substantive Hope-2018 review of:

- Separate Function App, managed identity, storage, Key Vault, and deployment
  isolation.
- Route-specific delegated authorization, client allowlisting, and scope.
- Advisory different-account behavior, clear session identity display, and
  explicit CI account selection/switching.
- Session expiry, refresh concurrency, revocation, and logout failure.
- Residual access-token validity and required mitigation.
- Encryption, monitoring, retention, credential rotation, and recovery.
- Whether private networking is required and the resulting cost.
- Workload assumptions, shared allowances, nonprofit credits, and the
  conditional $5 planning target.
- Preservation of deferred Senior Pastor module-specific access management.

Owner approval of configuration, costs, and implementation remains separate
from architecture review. This document does not authorize application
changes, infrastructure provisioning, spending, source acceptance, or
activation.

## References

- [Azure Functions Flex Consumption plan](https://learn.microsoft.com/en-us/azure/azure-functions/flex-consumption-plan)
- [Flex Consumption deployment and custom domains](https://learn.microsoft.com/en-us/azure/azure-functions/flex-consumption-how-to)
- [Managed-identity connections in Azure Functions](https://learn.microsoft.com/en-us/azure/azure-functions/manage-connections)
- [Azure Storage encryption at rest](https://learn.microsoft.com/en-us/azure/storage/common/storage-service-encryption)
- [Azure Functions pricing](https://azure.microsoft.com/en-us/pricing/details/functions/)
- [Azure Table Storage pricing](https://azure.microsoft.com/en-us/pricing/details/storage/tables/)
- [Azure Blob Storage pricing](https://azure.microsoft.com/en-us/pricing/details/storage/blobs/)
- [Azure Key Vault pricing](https://azure.microsoft.com/en-us/pricing/details/key-vault/)
- [Azure Monitor pricing](https://azure.microsoft.com/en-us/pricing/details/monitor/)
- [Azure Private Link pricing](https://azure.microsoft.com/en-us/pricing/details/private-link/)
- [Azure DNS pricing](https://azure.microsoft.com/en-us/pricing/details/dns/)
- [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
