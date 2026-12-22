import * as assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { communityIntelligencePackageLifecycle } from "../../src/functions/communityIntelligencePackageLifecycle";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const COMMUNITY_INTELLIGENCE_CLIENT =
  "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const names = [
  "HOPE_API_KEY",
  "HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE",
  "FEATURE_HOPE_COMMUNITY_INTELLIGENCE_PACKAGE_LIFECYCLE",
  "HOPE_COMMUNITY_INTELLIGENCE_ACCEPTOR_STAFF_ID",
  "HOPE_COMMUNITY_INTELLIGENCE_TABLE_NAME",
  "HOPE_ENTRA_TENANT_ID",
  "HOPE_ENTRA_API_AUDIENCE",
  "HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS",
  "HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_CLIENT_APP_ID",
  "HOPE_ENTRA_REQUIRED_SCOPES",
  "HOPE_ENTRA_REQUIRED_ROLES"
] as const;
const original = new Map(names.map(name => [name, process.env[name]]));

async function responseStatus(
  headers: Record<string, string> = {},
  body: unknown = {}
): Promise<number> {
  const context: Parameters<typeof communityIntelligencePackageLifecycle>[0] = {};
  await communityIntelligencePackageLifecycle(context, {
    method: "POST",
    headers,
    body
  });
  return context.res?.status ?? 0;
}

async function main() {
  try {
    delete process.env
      .HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_CLIENT_APP_ID;
    process.env.HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE = "production";
    process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_PACKAGE_LIFECYCLE = "true";
    assert.equal(await responseStatus(), 404);

    process.env.HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE = "isolated";
    delete process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_PACKAGE_LIFECYCLE;
    assert.equal(await responseStatus(), 404);

    process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_PACKAGE_LIFECYCLE = "true";
    assert.equal(await responseStatus(), 503);

    process.env.HOPE_API_KEY = "synthetic-test-api-key";
    process.env.HOPE_COMMUNITY_INTELLIGENCE_ACCEPTOR_STAFF_ID =
      "staff-test-pastor";
    process.env.HOPE_COMMUNITY_INTELLIGENCE_TABLE_NAME =
      "LocalTestOnlyTable";
    process.env.HOPE_ENTRA_TENANT_ID = "tenant-test";
    process.env.HOPE_ENTRA_API_AUDIENCE = "api://test";
    process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS = "client-test";
    process.env.HOPE_ENTRA_REQUIRED_SCOPES = "staff.access";
    process.env.HOPE_ENTRA_REQUIRED_ROLES = "community_intelligence.accept";
    assert.equal(await responseStatus({
      "x-api-key": "synthetic-test-api-key",
      authorization: "Bearer malformed"
    }), 401);

    const keys = await generateKeyPair("RS256");
    const keyId = "synthetic-lifecycle-denial-key";
    const jwk = { ...await exportJWK(keys.publicKey), kid: keyId, alg: "RS256", use: "sig" };
    const discoveryUrl =
      `https://login.microsoftonline.com/${TENANT}/v2.0/.well-known/openid-configuration`;
    const jwksUrl =
      `https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL ? input.href : input.url;
      if (url === discoveryUrl) {
        return new Response(JSON.stringify({
          issuer: `https://login.microsoftonline.com/${TENANT}/v2.0`,
          jwks_uri: jwksUrl
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === jwksUrl) {
        return new Response(JSON.stringify({ keys: [jwk] }), {
          status: 200,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(null, { status: 404 });
    }) as typeof fetch;
    try {
      process.env.HOPE_API_KEY = "synthetic-test-api-key";
      process.env.HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE = "isolated";
      process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_PACKAGE_LIFECYCLE = "true";
      process.env.HOPE_COMMUNITY_INTELLIGENCE_ACCEPTOR_STAFF_ID =
        "fictional-designated-pastor";
      process.env.HOPE_COMMUNITY_INTELLIGENCE_TABLE_NAME = "LocalTestOnlyTable";
      process.env.HOPE_ENTRA_TENANT_ID = TENANT;
      process.env.HOPE_ENTRA_API_AUDIENCE = "api://synthetic-community-intelligence";
      process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS =
        `cccccccc-cccc-4ccc-8ccc-cccccccccccc,${COMMUNITY_INTELLIGENCE_CLIENT}`;
      process.env.HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_CLIENT_APP_ID =
        COMMUNITY_INTELLIGENCE_CLIENT;
      process.env.HOPE_ENTRA_REQUIRED_SCOPES = "staff.access";
      process.env.HOPE_ENTRA_REQUIRED_ROLES =
        "community_intelligence.accept";
      assert.equal(await responseStatus({
        authorization: "Bearer malformed"
      }), 401);
      assert.equal(await responseStatus({
        "x-api-key": "incorrect-synthetic-api-key",
        authorization: "Bearer malformed"
      }), 401);
      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({
        ver: "2.0",
        tid: TENANT,
        oid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        azp: COMMUNITY_INTELLIGENCE_CLIENT,
        scp: "staff.access",
        roles: ["community_intelligence.accept"]
      })
        .setProtectedHeader({ alg: "RS256", kid: keyId })
        .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
        .setAudience("api://synthetic-community-intelligence")
        .setIssuedAt(now)
        .setExpirationTime(now + 3600)
        .sign(keys.privateKey);

      for (const operation of ["accept", "select", "rollback"]) {
        assert.equal(await responseStatus({
          "x-api-key": "synthetic-test-api-key",
          authorization: `Bearer ${token}`
        }, { operation }), 403, `dedicated CI client cannot ${operation} packages`);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  console.log("PASS isolated package lifecycle function gate");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
