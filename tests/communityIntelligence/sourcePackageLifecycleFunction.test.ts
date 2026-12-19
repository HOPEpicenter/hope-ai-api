import * as assert from "node:assert/strict";
import { communityIntelligencePackageLifecycle } from "../../src/functions/communityIntelligencePackageLifecycle";

const names = [
  "HOPE_API_KEY",
  "HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE",
  "FEATURE_HOPE_COMMUNITY_INTELLIGENCE_PACKAGE_LIFECYCLE",
  "HOPE_COMMUNITY_INTELLIGENCE_ACCEPTOR_STAFF_ID",
  "HOPE_COMMUNITY_INTELLIGENCE_TABLE_NAME",
  "HOPE_ENTRA_TENANT_ID",
  "HOPE_ENTRA_API_AUDIENCE",
  "HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS",
  "HOPE_ENTRA_REQUIRED_SCOPES",
  "HOPE_ENTRA_REQUIRED_ROLES"
] as const;
const original = new Map(names.map(name => [name, process.env[name]]));

async function responseStatus(
  headers: Record<string, string> = {}
): Promise<number> {
  const context: Parameters<typeof communityIntelligencePackageLifecycle>[0] = {};
  await communityIntelligencePackageLifecycle(context, {
    method: "POST",
    headers,
    body: {}
  });
  return context.res?.status ?? 0;
}

async function main() {
  try {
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
