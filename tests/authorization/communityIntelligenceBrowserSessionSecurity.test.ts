import assert from "node:assert/strict";

import {
  COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
  COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE,
  browserSessionNoStoreHeaders,
  clearBrowserSessionCookie,
  createBrowserCsrfProof,
  decideBrowserCors,
  isApprovedBrowserOrigin,
  parseBrowserSessionCookie,
  revokeBrowserCsrfVerificationEvidence,
  serializeBrowserSessionCookie,
  verifyBrowserCsrfProof
} from "../../src/services/communityIntelligence/browserSessionSecurity";

const NOW = Date.parse("2026-01-01T12:05:00.000Z");
const SESSION_ID = Buffer.alloc(32, 7).toString("base64url");
const OTHER_SESSION_ID = Buffer.alloc(32, 8).toString("base64url");

function syntheticSession(
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    purpose: "community-intelligence",
    sessionBindingId: SESSION_ID,
    tenantId: "11111111-1111-4111-8111-111111111111",
    entraObjectId: "22222222-2222-4222-8222-222222222222",
    canonicalStaffId: "synthetic-pastor",
    status: "active",
    createdAt: "2026-01-01T12:00:00.000Z",
    lastActivityAt: "2026-01-01T12:00:00.000Z",
    idleExpiresAt: "2026-01-01T12:30:00.000Z",
    absoluteExpiresAt: "2026-01-01T20:00:00.000Z",
    revokedAt: null,
    revision: 0,
    ...overrides
  };
}

function main(): void {
  const session = syntheticSession();
  const cookie = serializeBrowserSessionCookie(session, NOW);
  const lastActivityAt = Date.parse("2026-01-01T12:04:00.000Z");
  const beforeLastActivity = syntheticSession({
    lastActivityAt: "2026-01-01T12:04:00.000Z",
    idleExpiresAt: "2026-01-01T12:34:00.000Z"
  });
  assert.equal(
    serializeBrowserSessionCookie(beforeLastActivity, lastActivityAt - 1),
    null
  );
  assert.equal(
    createBrowserCsrfProof(beforeLastActivity, lastActivityAt - 1),
    null
  );
  assert.ok(cookie);
  assert.ok(cookie.startsWith(`${COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE}=`));
  assert.match(cookie, /;\sSecure;/);
  assert.match(cookie, /;\sHttpOnly;/);
  assert.match(cookie, /;\sSameSite=Lax(?:;|$)/);
  assert.match(cookie, /;\sPath=\/(?:;|$)/);
  assert.match(cookie, /;\sMax-Age=1500;/);
  assert.doesNotMatch(cookie, /;\sDomain=/i);
  assert.equal(
    serializeBrowserSessionCookie(
      syntheticSession({ status: "revoked", revokedAt: "2026-01-01T12:04:00.000Z" }),
      NOW
    ),
    null
  );
  assert.equal(
    serializeBrowserSessionCookie(session, Date.parse("2026-01-01T12:30:00.000Z")),
    null
  );
  const absoluteExpirySession = syntheticSession({
    lastActivityAt: "2026-01-01T19:45:00.000Z",
    idleExpiresAt: "2026-01-01T20:15:00.000Z"
  });
  const absoluteBoundCookie = serializeBrowserSessionCookie(
    absoluteExpirySession,
    Date.parse("2026-01-01T19:50:00.000Z")
  );
  assert.ok(absoluteBoundCookie);
  assert.match(absoluteBoundCookie, /Max-Age=600;/);
  assert.match(absoluteBoundCookie, /Expires=Thu, 01 Jan 2026 20:00:00 GMT;/);
  assert.match(clearBrowserSessionCookie(), /Max-Age=0/);
  assert.match(
    clearBrowserSessionCookie(),
    /Expires=Thu, 01 Jan 1970 00:00:00 GMT;/
  );
  assert.match(clearBrowserSessionCookie(), /Path=\/; Secure; HttpOnly; SameSite=Lax$/);
  assert.doesNotMatch(clearBrowserSessionCookie(), /;\sDomain=/i);

  assert.deepEqual(
    parseBrowserSessionCookie(`other=value; ${COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE}=${SESSION_ID}`),
    { status: "valid", sessionBindingId: SESSION_ID }
  );
  assert.deepEqual(parseBrowserSessionCookie(undefined), { status: "missing" });
  assert.deepEqual(
    parseBrowserSessionCookie(
      `${COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE}=${SESSION_ID}; ${COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE}=${SESSION_ID}`
    ),
    { status: "duplicate" }
  );
  for (const malformed of [
    `${COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE}=short`,
    `${COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE}=${"A".repeat(42)}B`,
    `${COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE}=${SESSION_ID.slice(0, -1)}B`,
    `${COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE}=${SESSION_ID}, other=x`,
    "not-a-cookie-pair",
    42
  ]) {
    assert.deepEqual(parseBrowserSessionCookie(malformed), { status: "malformed" });
  }

  assert.equal(isApprovedBrowserOrigin(COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN), true);
  for (const origin of [
    undefined,
    null,
    "null",
    "https://app.hopepicenter.org.evil.example",
    "https://hopepicenter.org",
    `${COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN}, https://evil.example`,
    ["https://app.hopepicenter.org"]
  ]) {
    assert.equal(isApprovedBrowserOrigin(origin), false);
  }

  const preflight = decideBrowserCors({
    origin: COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
    method: "OPTIONS",
    accessControlRequestMethod: "POST",
    accessControlRequestHeaders: "content-type, x-hope-ci-csrf-proof"
  });
  assert.equal(preflight.corsAllowed, true);
  assert.equal(preflight.authorizationGranted, false);
  assert.equal(preflight.preflight, true);
  assert.equal(
    preflight.headers["Access-Control-Allow-Origin"],
    COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN
  );
  assert.equal(preflight.headers["Access-Control-Allow-Credentials"], "true");
  assert.equal(preflight.headers["Access-Control-Allow-Methods"], "GET, POST");
  assert.equal(
    preflight.headers["Vary"],
    "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
  );
  assert.equal(preflight.headers["Cache-Control"], "no-store");

  for (const request of [
    {
      origin: "https://evil.example",
      method: "OPTIONS",
      accessControlRequestMethod: "POST"
    },
    {
      origin: COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
      method: "OPTIONS",
      accessControlRequestMethod: "DELETE"
    },
    {
      origin: COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
      method: "OPTIONS",
      accessControlRequestMethod: "POST",
      accessControlRequestHeaders: "authorization"
    },
    {
      origin: COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
      method: "OPTIONS",
      accessControlRequestMethod: "POST",
      accessControlRequestHeaders: "content-type, content-type"
    },
    {
      origin: COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
      method: "OPTIONS"
    },
    {
      origin: COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
      method: "DELETE"
    }
  ]) {
    assert.equal(decideBrowserCors(request).corsAllowed, false);
    assert.equal(decideBrowserCors(request).authorizationGranted, false);
  }
  assert.equal(
    decideBrowserCors({
      origin: COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
      method: "GET"
    }).corsAllowed,
    true
  );
  assert.equal(decideBrowserCors(null).corsAllowed, false);
  assert.equal(
    decideBrowserCors({
      origin: COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
      method: "GET"
    }).headers["Vary"],
    "Origin"
  );
  assert.deepEqual(browserSessionNoStoreHeaders(), { "Cache-Control": "no-store" });

  const issued = createBrowserCsrfProof(session, NOW);
  assert.ok(issued);
  assert.equal(issued.proof.length, 43);
  assert.deepEqual(Object.keys(issued.verificationEvidence), []);
  assert.notEqual(issued.proof, createBrowserCsrfProof(session, NOW)?.proof);
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      issued.proof,
      issued.verificationEvidence,
      NOW
    ),
    true
  );
  const issuedBeforeActivity = createBrowserCsrfProof(session, NOW - 180_000);
  assert.ok(issuedBeforeActivity);
  const updatedActivitySession = syntheticSession({
    lastActivityAt: "2026-01-01T12:04:00.000Z",
    idleExpiresAt: "2026-01-01T12:34:00.000Z",
    revision: 1
  });
  assert.equal(
    verifyBrowserCsrfProof(
      updatedActivitySession,
      issuedBeforeActivity.proof,
      issuedBeforeActivity.verificationEvidence,
      lastActivityAt - 1
    ),
    false
  );
  assert.equal(
    verifyBrowserCsrfProof(
      updatedActivitySession,
      issuedBeforeActivity.proof,
      issuedBeforeActivity.verificationEvidence,
      lastActivityAt
    ),
    true
  );

  const proofIssuedAt = Date.parse("2026-01-01T12:10:00.000Z");
  const proofIssuedLater = createBrowserCsrfProof(session, proofIssuedAt);
  assert.ok(proofIssuedLater);
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      proofIssuedLater.proof,
      proofIssuedLater.verificationEvidence,
      proofIssuedAt - 1
    ),
    false
  );
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      proofIssuedLater.proof,
      proofIssuedLater.verificationEvidence,
      proofIssuedAt
    ),
    true
  );
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      proofIssuedLater.proof,
      proofIssuedLater.verificationEvidence,
      proofIssuedAt + 1
    ),
    true
  );
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      null,
      issued.verificationEvidence,
      NOW
    ),
    false
  );
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      "malformed",
      issued.verificationEvidence,
      NOW
    ),
    false
  );
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      Buffer.alloc(32, 9).toString("base64url"),
      issued.verificationEvidence,
      NOW
    ),
    false
  );
  assert.equal(
    verifyBrowserCsrfProof(
      syntheticSession({ sessionBindingId: OTHER_SESSION_ID }),
      issued.proof,
      issued.verificationEvidence,
      NOW
    ),
    false
  );
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      issued.proof,
      {},
      NOW
    ),
    false
  );
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      issued.proof,
      issued.verificationEvidence,
      Date.parse("2026-01-01T12:30:00.000Z")
    ),
    false
  );
  assert.equal(
    verifyBrowserCsrfProof(
      syntheticSession({
        status: "revoked",
        revokedAt: "2026-01-01T12:04:00.000Z"
      }),
      issued.proof,
      issued.verificationEvidence,
      NOW
    ),
    false
  );

  const revokedEvidence = createBrowserCsrfProof(session, NOW);
  assert.ok(revokedEvidence);
  assert.equal(
    revokeBrowserCsrfVerificationEvidence(
      revokedEvidence.verificationEvidence
    ),
    true
  );
  assert.equal(
    verifyBrowserCsrfProof(
      session,
      revokedEvidence.proof,
      revokedEvidence.verificationEvidence,
      NOW
    ),
    false
  );
  assert.equal(revokeBrowserCsrfVerificationEvidence({}), false);

  console.log(
    "Community Intelligence browser session security tests passed."
  );
}

main();
