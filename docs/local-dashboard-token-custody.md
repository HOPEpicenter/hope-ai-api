# Local-only dashboard token custody

This is an **emulator-only integration boundary**, not production OAuth
activation. No existing authorization routes or feature flags are changed.
`FEATURE_HOPE_DASHBOARD_TOKEN_CUSTODY` defaults off. `NODE_ENV=production`
always denies all three operations before providers or storage are accessed,
even if an injected configuration attempts to override the environment.
Only `NODE_ENV=test` or `development` can use the configured local implementation.

## HTTP contract

All endpoints require **POST**, the server's exact `x-api-key: HOPE_API_KEY`,
and a JSON object with exactly the indicated field.

| Endpoint | Request | Success (200) |
| --- | --- | --- |
| `/api/dashboard-token-custody` | `{accessToken: string}` | `{ok:true,sessionReference: string}` |
| `/api/dashboard-token-custody/resolve` | `{sessionReference: string}` | `{ok:true,accessToken: string,expiresAt: string}` |
| `/api/dashboard-token-custody/revoke` | `{sessionReference: string}` | `{ok:true}` |

References contain 32 cryptographically random bytes, encoded as canonical
unpadded base64url (43 characters). Only their SHA-256 digest is the Table row
key. `expiresAt` is an ISO-8601 UTC string derived from the signed token's `exp`.
Create never returns a token. Responses use `Cache-Control: no-store`.

The caller is the **dashboard server**, never a browser. Keep the API key
and resolve response server-side and treat references as secrets; the browser must never receive
access tokens. Requests with Origin, Sec-Fetch-Site, or client-supplied Staff
actor headers are denied; there is no CORS/browser contract. Node's server-side
fetch sends Sec-Fetch-Mode, so that header alone is not rejected. These checks
are defense in depth, not proof of server identity: protecting the API secret
and keeping this local backend inaccessible to browsers remain caller duties.

Errors return `{ok:false,error:string}`: 400 invalid body, 401 API-key failure,
403 invalid/expired/revoked token, reference, or identity evidence, 405 method
failure, 409 conditional-write conflict (retry with fresh evidence), and 503
disabled mode, invalid configuration, or unavailable storage/key/directory.
Errors and tokens are not logged. A repeated revoke succeeds only when the
stored record confirms a valid revoked state with cleared token material.
Server authentication plus reference possession can revoke even expired or
inactive sessions; those sessions can never resolve.

## Local configuration

No settings are activated or production identifiers supplied by this change.
Configure synthetic/local values in your private local environment:

- `NODE_ENV=test` or `development`
- `FEATURE_HOPE_DASHBOARD_TOKEN_CUSTODY=true`
- `HOPE_API_KEY`: randomly generated server-only API secret
- `HOPE_LOCAL_CUSTODY_TABLE_ENDPOINT`: explicitly configured HTTP loopback
  Azurite URL, e.g. `http://127.0.0.1:11002/devstoreaccount1`. Only literal
  loopback/localhost hosts and this account path are accepted; credentials,
  query strings, fragments, and HTTPS/cloud endpoints are denied.
- `HOPE_LOCAL_CUSTODY_TENANT_ID`, `HOPE_LOCAL_CUSTODY_CLIENT_ID`: local fixture
  GUIDs; `HOPE_LOCAL_CUSTODY_API_AUDIENCE`: distinct API audience
- `HOPE_LOCAL_CUSTODY_ISSUER`: exactly
  `https://login.microsoftonline.com/<lowercase-local-tenant-guid>/v2.0`
- `HOPE_LOCAL_CUSTODY_PUBLIC_JWKS`: trusted local **public RSA** JWKS JSON.
  Discovery/JWKS network requests are never made.
- `HOPE_LOCAL_CUSTODY_KEY_VERSION`: nonempty local key version (1–64
  letters, digits, dots, underscores, or hyphens)
- `HOPE_LOCAL_CUSTODY_KEY_BASE64`: externally generated 32-byte AES key,
  encoded as canonical standard base64; never commit or log it.

The implementation provisions only `DashboardTokenCustodyLocal`. Canonical
`StaffEvents` must already exist on the **same guarded Azurite endpoint**.
Events are projected using the existing canonical Staff projector. It never
uses a legacy/operator fallback or the module-level cloud storage factory.
The only embedded storage credential is Azurite's public emulator credential.

Tokens undergo the existing RS256 Entra v2 access-token verifier, configured
issuer/audience/client checks, delegated `staff.access`, and exactly one active
canonical Staff identity with a unique canonical Staff ID. Resolve decrypts and
repeats token verification and canonical directory resolution; changed,
ambiguous, unavailable, or inactive evidence fails closed.

## Encryption, conditional writes, and limitations

Dedicated local AES-256-GCM records authenticate schema version, reference
hash, partition, key version, identity, and expiry as AAD. Only encrypted token
material is stored. `LocalCustodyKeyProvider` injects key/version access for
tests; configured local runtime uses the private environment key. Missing old
versions and wrong keys fail closed. An injected multi-version provider can
select a new current key version for new sessions while retaining prior keys
for old sessions; isolated tests prove this behavior and fail-closed resolution
when either version is removed. Existing sessions are not re-encrypted.
The configured environment provider remains single-version: changing its
version without retaining keys through an injected provider makes old sessions
unresolvable. No token refresh, automatic rotation, Key Vault access, or
production wrapping provider is implemented.

The existing synthetic OAuth AES-GCM/wrapping foundations informed this
dedicated local schema; their synthetic envelope contracts are not misused as
authorization. `modelTokenCustodyTransition` proposes revoke metadata only.
Real revocation authorization is the server API key plus reference possession,
and real persistence uses a non-wildcard Table ETag conditional replacement
that clears encrypted token material. Create is insert-only. Resolve uses an
ETag-conditional update to linearize against concurrent revocation. A 412
conflict retries at most three times (four total attempts), rereading the
record and repeating decryption, token verification, active canonical identity
resolution, and expiry checks before each CAS. This accommodates concurrent
dashboard reads without bypassing a revoke. Sustained contention still returns
409; no unconditional write or stale-token response is used. Revocation also
retries at most three 412 conflicts, rereading and validating the record on
each attempt. Exhaustion or an unavailable store is not reported as success.

An already-linearized resolve can complete while a subsequent revoke occurs;
if revocation cannot be confirmed because of a storage or network outage, the
dashboard sign-out event logs a generic error but Auth.js can still clear the
browser session. The custody record may remain active until revocation or token
expiry, and a copied session cookie may still resolve it in the meantime.
There is no automatic retry after sign-out. There is no cross-table atomic
Staff deactivation fence, global revocation
protocol, replay-resistant production custody journal, or production key
management. Local public JWKS are provisioned out of band, not live Entra key
discovery. This is not a production-ready token vault and cannot be enabled
under `NODE_ENV=production`.

## Validation

`npm run test:dashboard-token-custody` runs in backend CI and starts its own isolated loopback Azurite
Table process on an available port, uses synthetic signed tokens/random keys
and canonical Staff fixtures, exercises the actual Function entry points and
Table persistence, then stops the exact child process and removes its
repository-local emulator files. No cloud/production calls are made.

Coverage includes create/resolve/revoke, no plaintext/reference persistence,
expiry, re-verification, inactive/ambiguous/unavailable identity evidence,
malformed requests/references/tokens, unauthorized callers and browser/actor
headers, encryption/key/version/schema tampering, ETag races, and all-route
default-off/production/non-loopback/test-hook guards.

For the local cross-worktree acceptance, with both repositories' locked
dependencies installed, run from the backend worktree:

```powershell
$dashboard = (Resolve-Path '..\hope-dashboard-completion').Path
node tests\authorization\dashboardLocalIntegration.test.cjs $dashboard
```

The test starts a disposable loopback HTTP adapter and Azurite. It invokes the
dashboard's actual callback and request-helper bodies, Auth.js cookie codec,
custody client, backend Function handlers, canonical Staff repository and
local custody storage. It injects a synthetic signing key and request context;
the public registration bridge uses a synthetic upstream. It is not a real
Microsoft Entra sign-in or a complete Next.js/Azure Functions host test.

Build with `tsc -p tsconfig.json` and `tsc -p tsconfig.functions.json`.
Bindings follow the existing v3 Function layout. No new dependencies are needed.
