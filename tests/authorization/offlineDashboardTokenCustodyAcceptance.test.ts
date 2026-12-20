import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

type AcceptanceCase = {
  name: string;
  file: string;
  passMarker: string;
};

const cases: readonly AcceptanceCase[] = [
  {
    name: "Local custody create, resolve, revoke and fail-closed acceptance",
    file: "tests/authorization/dashboardTokenCustodyLocal.test.ts",
    passMarker: "PASS local dashboard custody",
  },
  {
    name: "Verified Entra and canonical active Staff acceptance",
    file: "tests/authorization/resolveVerifiedEntraStaffIdentity.test.ts",
    passMarker: "resolveVerifiedEntraStaffIdentity.test.ts passed",
  },
  {
    name: "Community Intelligence exact-head authorization and Pastor boundary",
    file: "tests/communityIntelligence/communityIntelligenceActivePackageReadAzurite.test.ts",
    passMarker: "PASS isolated loopback HTTP authorization",
  },
  {
    name: "Community Intelligence registered Function isolation",
    file: "tests/communityIntelligence/communityIntelligenceGeographicProfileFunction.test.ts",
    passMarker: "PASS isolated geographic profile Function",
  },
];

function runAcceptance(testCase: AcceptanceCase, extraEnvironment: Record<string, string> = {}): void {
  const tsNode = require.resolve("ts-node/dist/bin.js");
  const result = spawnSync(
    process.execPath,
    [tsNode, path.resolve(testCase.file)],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "test",
        STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
        ...extraEnvironment,
      },
      timeout: 120_000,
    },
  );

  assert.equal(
    result.error,
    undefined,
    `${testCase.name}: runner error: ${result.error?.message ?? "unknown"}`,
  );
  assert.equal(
    result.status,
    0,
    `${testCase.name}: exit ${String(result.status)}\n${result.stdout}\n${result.stderr}`,
  );
  assert.ok(
    `${result.stdout}\n${result.stderr}`.includes(testCase.passMarker),
    `${testCase.name}: missing PASS marker ${testCase.passMarker}`,
  );
  console.log(`PASS offline synthetic acceptance: ${testCase.name}`);
}

async function waitForTableEmulator(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await fetch(`http://127.0.0.1:${port}/devstoreaccount1`);
      return;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw new Error("Dedicated isolated Table emulator did not become ready");
}

async function main(): Promise<void> {
  const location = mkdtempSync(path.join(os.tmpdir(), "hope-offline-custody-"));
  const emulator = spawn(
    process.execPath,
    [
      require.resolve("azurite/dist/src/table/main.js"),
      "--silent",
      "--tableHost",
      "127.0.0.1",
      "--tablePort",
      "11202",
      "--location",
      location,
    ],
    { stdio: "ignore" },
  );

  try {
    await waitForTableEmulator(11202);
    for (const testCase of cases) {
      runAcceptance(
        testCase,
        testCase.file.includes("communityIntelligenceActivePackageReadAzurite")
          ? { HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT: "11202" }
          : {},
      );
    }
  } finally {
    emulator.kill("SIGTERM");
    rmSync(location, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
