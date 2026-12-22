import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { communityIntelligenceGeographicProfile } from "../../src/functions/communityIntelligenceGeographicProfile";

const names = [
  "HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE",
  "FEATURE_HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_READ",
  "HOPE_COMMUNITY_INTELLIGENCE_TABLE_NAME",
  "HOPE_ENTRA_TENANT_ID",
  "HOPE_ENTRA_API_AUDIENCE",
  "HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS",
  "HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_CLIENT_APP_ID",
  "HOPE_ENTRA_REQUIRED_SCOPES",
  "HOPE_TABLE_AUTH_MODE"
] as const;
const original = new Map(names.map(name => [name, process.env[name]]));

async function invoke(method: string, headers: Record<string, string> = {}) {
  const context: Parameters<typeof communityIntelligenceGeographicProfile>[0] = {};
  await communityIntelligenceGeographicProfile(context, {
    method,
    headers,
    params: { geoId: "1600000US3428680" }
  });
  assert.ok(context.res);
  return context.res;
}

function configureRuntime() {
  process.env.HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE = "isolated";
  process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_READ = "true";
  process.env.HOPE_COMMUNITY_INTELLIGENCE_TABLE_NAME = "LocalTestOnlyTable";
  process.env.HOPE_ENTRA_TENANT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  process.env.HOPE_ENTRA_API_AUDIENCE = "api://synthetic-community-intelligence";
  process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  process.env.HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_CLIENT_APP_ID =
    "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  process.env.HOPE_ENTRA_REQUIRED_SCOPES = "staff.access";
  process.env.HOPE_TABLE_AUTH_MODE = "invalid";
}

async function main() {
  try {
    const readFunction = JSON.parse(await readFile(
      resolve(process.cwd(), "src/functions/communityIntelligenceGeographicProfile/function.json"),
      "utf8"
    )) as { bindings: Array<{ type: string; methods?: string[]; route?: string }> };
    const lifecycleFunction = JSON.parse(await readFile(
      resolve(process.cwd(), "src/functions/communityIntelligencePackageLifecycle/function.json"),
      "utf8"
    )) as { bindings: Array<{ type: string; methods?: string[]; route?: string }> };
    const readTrigger = readFunction.bindings.find(binding => binding.type === "httpTrigger");
    const lifecycleTrigger = lifecycleFunction.bindings.find(binding => binding.type === "httpTrigger");
    assert.deepEqual(readTrigger?.methods, ["get"]);
    assert.equal(readTrigger?.route, "community-intelligence/geographic-profile/{geoId}");
    assert.deepEqual(lifecycleTrigger?.methods, ["post"]);
    assert.equal(lifecycleTrigger?.route, "community-intelligence/package-lifecycle");

    delete process.env.HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE;
    delete process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_READ;
    assert.equal((await invoke("GET")).status, 404);

    process.env.HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE = "production";
    process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_READ = "true";
    assert.equal((await invoke("GET")).status, 404);

    configureRuntime();
    delete process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_READ;
    assert.equal((await invoke("GET")).status, 404);

    process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_READ = "enabled";
    assert.equal((await invoke("GET")).status, 503);

    configureRuntime();
    const invalidConfigurations: Array<() => void> = [
      () => delete process.env.HOPE_ENTRA_TENANT_ID,
      () => delete process.env.HOPE_ENTRA_API_AUDIENCE,
      () => delete process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS,
      () => delete process.env.HOPE_ENTRA_REQUIRED_SCOPES,
      () => delete process.env.HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_CLIENT_APP_ID,
      () => { process.env.HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_CLIENT_APP_ID = "not-a-client-id"; },
      () => { process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS = "invalid-client"; },
      () => { process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS =
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc,dddddddd-dddd-4ddd-8ddd-dddddddddddd"; },
      () => { process.env.HOPE_ENTRA_REQUIRED_SCOPES = "profile.read"; }
    ];
    for (const invalidate of invalidConfigurations) {
      configureRuntime();
      invalidate();
      assert.equal((await invoke("GET")).status, 503);
    }

    configureRuntime();
    assert.equal(process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS,
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc");
    assert.equal((await invoke("POST")).status, 405);
    assert.equal((await invoke("GET")).status, 401);
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  console.log("PASS isolated geographic profile Function gates and route isolation");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
