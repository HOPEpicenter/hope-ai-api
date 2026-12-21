# Community Intelligence production authorization architecture

## Status

Proposed for independent Hope-2018 security review. This document records an architecture candidate only; it is not an approval to implement, configure, activate, or operationally accept a source package.

## Scope and evidence basis

This proposal addresses a production-supported authorization lifecycle for Community 360, a separate read-only Senior Pastor identity-verification capability, and the later operational acceptance of the already validated 2024 ACS source package.

It reuses the accepted findings from 01Z5A through 01Z5D, the accepted Census source provenance, validation and integrity evidence, and the merged Community Intelligence backend and dashboard work. The trusted backend baseline is `171e0c220787adf97a978e679f8719885cf72500`; the trusted dashboard baseline is `5991abbc1e1e43d8acc4febce9fb09c3f0de155a`.

The existing offline custody implementation remains a separate, local-only capability. This proposal does not change its browser, production, or loopback restrictions. Community 360 feature activation, source acceptance, and offline custody activation are distinct decisions.

## Proposed architecture

Use the existing Microsoft Entra staff sign-in as the identity provider and evaluate MSAL Node as the server-side confidential-client token lifecycle. The dashboard server would keep OAuth tokens server-side, associate them with an opaque, high-entropy session reference, and use the access token only for authorized calls to the existing HOPE backend. The browser would receive only a protected session cookie, never an access or refresh token.

Before implementation, independently confirm that the current hosting, managed identity, storage, and key-management resources support this lifecycle. Prefer existing resources and supported libraries; do not create infrastructure or change configuration as part of this proposal. If the required encrypted distributed cache, key wrapping, or session controls cannot be supported by existing resources, stop for a separate owner decision and cost review rather than weakening a security boundary.

### Production authorization lifecycle

1. Authenticate through the existing production-supported Entra staff sign-in. Use a standard server-side authorization-code lifecycle with protocol protections supported by the selected library and provider configuration.
2. Keep MSAL token-cache material and session state on the server in an encrypted, access-controlled store. Use managed identity and the existing approved key-management service for storage access and key wrapping, subject to security review.
3. Give the browser only a `Secure`, `HttpOnly`, appropriately `SameSite` session cookie containing an opaque reference. Do not put credentials or tokens in browser storage, URLs, logs, or client-visible error payloads.
4. On each protected backend request, validate the token for the expected issuer and API audience, then resolve authorization through the canonical backend Staff and ministry-authorization services. Entra claims establish the authenticated principal; they do not grant HOPE ministry roles.
5. Fail closed on missing, expired, invalid, ambiguous, inactive, or revoked identity/authorization state. Logout, session expiration, key/cache failures, and authorization revocation must prevent further protected access. Define and test cache invalidation and concurrent refresh behavior before release.

No email or display-name matching, client-supplied role, static administrator identity, or long-lived role claim may substitute for backend authorization.

## Community 360 and Senior Pastor verification

Community 360 remains a read-only dashboard view backed by the existing geographic-profile endpoint. The dashboard server should call that endpoint through the production authorization lifecycle; the backend remains authoritative for access checks and returned ministry data. Keep the feature default-disabled until separately approved and configured.

Provide a separate, narrowly scoped read-only verification page. It must use the authenticated server-side actor and existing backend checks to establish, without exposing Staff identifiers or unrelated records, whether the current identity resolves to exactly one active canonical Staff record, has the Pastor role, and matches the server-designated Senior Pastor acceptor. Return only the verification outcome needed by the owner. The page must not accept a source, activate a feature, change an identity binding, or grant permissions.

This verification capability is not currently established as an available user-facing procedure. Its implementation and availability require separate owner approval and independent security review.

## Census source acceptance and activation

Keep the validated 2024 ACS package's documented provenance, manifest, and SHA-256 integrity evidence as the source evidence; do not repeat or alter that validation. Governance approval and identity verification do not themselves constitute operational source acceptance.

After the identity-verification capability is independently approved and available, a future isolated source-acceptance exercise must:

1. Recheck the approved package identity against the retained manifest and integrity evidence without acquiring a new source or changing the package.
2. Require the authenticated designated Senior Pastor acceptor and the approved governance decision.
3. Record an auditable acceptance decision bound to the exact package/version and its integrity digest, actor, time, and outcome, while limiting exposed personal data.
4. Keep acceptance separate from feature activation. Any activation remains default-disabled and requires a distinct owner authorization and operational readiness decision.

No operational acceptance or activation is authorized by this proposal.

## Security boundaries and failure handling

- The backend is authoritative for canonical Staff identity, active status, Pastor role, designated-acceptor matching, and all ministry permissions.
- Tokens and cache contents remain server-side, encrypted at rest, access-controlled, and excluded from logs and browser responses. Key access and rotation use the existing approved managed identity and key-management boundary, subject to feasibility review.
- Session identifiers must be opaque, protected against fixation and cross-site request forgery, and revocable. Expiration, logout, staff deactivation, permission revocation, provider failure, and storage/key failure must deny access safely.
- Protected operations must re-evaluate backend authorization rather than relying on stale client state. Future permission revocation must take effect within a security-reviewed, explicitly bounded interval.
- The read-only verification path must not disclose Staff IDs, tokens, unrelated records, or source details beyond the owner's decision context.
- No local custody restriction is relaxed. The browser and production paths must not call or emulate the loopback-only custody interface.
- Production, staging, permanent visitor registration, six-week follow-up, discipleship, and recovery resources remain outside this change and must retain their current configuration and behavior.

## Future Senior Pastor Access Management

Senior Pastor module-specific access assignment and revocation is required on the future roadmap but is explicitly deferred from this Community Intelligence work and from the proposed verification page.

The architecture must not preclude a later, separately approved interface that lets the Senior Pastor grant or revoke module-specific access for active canonical Staff. Such changes must be enforced by the backend on every protected operation, use least privilege, support prompt revocation, and produce auditable decisions that identify the authorized actor, target Staff identity, module, action, timestamp, and result. The dashboard must not write permissions or become the authorization source of truth.

## Minimum backend-first implementation sequence

This sequence is conditional on independent security review and separate implementation approval:

1. **Backend authorization contract:** establish the production Entra token-validation and canonical Staff authorization path, including active Staff, Pastor, and designated-acceptor checks. Reuse existing backend services where approved; do not add a competing identity store.
2. **Read-only verification capability:** expose the minimum protected backend contract needed to return a non-disclosing verification outcome. Keep source acceptance and activation out of this contract.
3. **Server-side dashboard lifecycle:** integrate MSAL Node with supported server-side session and encrypted-cache storage, then route Community 360 reads through the existing geographic-profile endpoint.
4. **Separate verification UI:** add only the read-only owner verification interaction and denial-safe result presentation.
5. **Isolated source-acceptance exercise:** after identity verification and governance prerequisites are satisfied, perform the separately authorized package-bound acceptance. Do not activate the feature in that exercise.

Each step requires an explicit scope review before work begins. No step is approved by this document.

## Targeted acceptance requirements

An eventual implementation review should cover, at minimum:

- Authorization-code callback state, nonce/PKCE protections as applicable, session fixation prevention, CSRF, cookie flags, logout, timeout, token refresh, cache concurrency, encryption/key access, and fail-closed storage/provider failures.
- Proof that tokens and cache data never reach the browser, URLs, logs, or user-facing errors.
- Backend rejection for invalid issuer/audience/signature, missing or ambiguous canonical Staff resolution, inactive Staff, wrong role, non-designated acceptor, and revoked permissions.
- Verification results that reveal no Staff identifiers or unrelated records and cannot accept a source or activate a feature.
- Community 360 reads use the existing backend geographic-profile endpoint and remain disabled unless separately enabled.
- Package acceptance is bound to the approved package/version and digest, records a minimal auditable decision, and has no activation side effect.
- Existing local-only custody restrictions remain intact; production/browser custody requests continue to be rejected.
- Regression evidence confirms no changes to visitor registration, six-week follow-up, discipleship, staging, production, or recovery behavior.
- Future module permissions are evaluated by the backend, least-privilege by default, auditable, and revocable without trusting stale browser claims.

Do not rerun already accepted tests solely for this proposal. Any implementation-specific tests should be narrowly scoped and separately authorized.

## Infrastructure and cost exposure

The preferred path reuses existing Entra staff authentication, the current dashboard hosting, backend authorization services, managed identity, and existing approved storage/key-management resources. Their suitability for a production MSAL cache and session lifecycle is not yet established; this proposal makes no claim that the necessary configuration or capacity is already present.

No Azure mutation, new infrastructure, paid API call, paid runner, or feature activation is authorized. Existing infrastructure may still incur storage, key-management, logging, or hosting charges if usage or configuration changes; assess marginal and recurring costs against actual resources before any implementation approval. MSAL Node itself is an application library, not authorization to provision or pay for another service.

The documentation-only PR may run the repository's existing pull-request CI on a standard public-repository hosted runner. That runner is free for this public repository; no manual workflow dispatch is needed. The docs-only path does not match the package workflow, and deployment workflows are manual-dispatch only.

## Review and approval gates

Before implementation, Hope-2018 must independently review the production token lifecycle, cache encryption and key management, session revocation, failure handling, backend authorization enforcement, verification non-disclosure, future permission-revocation compatibility, existing-resource feasibility, and cost exposure.

The accountable owner must separately approve implementation scope and any required configuration or cost. Senior Pastor identity verification, operational source acceptance, Community 360 activation, and offline custody activation each remain distinct gates. No review response is assumed or represented here.
