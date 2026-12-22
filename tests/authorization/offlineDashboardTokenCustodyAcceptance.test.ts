import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";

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

function syntheticChildEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const allowedNames = [
    "PATH",
    "PATHEXT",
    "ComSpec",
    "SystemRoot",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "NO_PROXY",
    "no_proxy",
  ];
  const environment: NodeJS.ProcessEnv = { NODE_ENV: "test" };
  for (const name of allowedNames) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  return {
    ...environment,
    STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    ...extra,
  };
}

function runAcceptance(testCase: AcceptanceCase, extraEnvironment: Record<string, string> = {}): void {
  const tsNode = require.resolve("ts-node/dist/bin.js");
  const result = spawnSync(
    process.execPath,
    [tsNode, path.resolve(testCase.file)],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: syntheticChildEnvironment(extraEnvironment),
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

type OwnedEmulator = {
  process: ChildProcess;
  location: string;
  port: number;
  exited: boolean;
};

async function reserveLoopbackPort(port: number): Promise<void> {
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid dedicated emulator port");
  }
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(port, "127.0.0.1", () => {
      listener.close(error => error ? reject(error) : resolve());
    });
  });
}

async function waitForProcessOwnedEmulator(
  emulator: ChildProcess,
  port: number,
  startupOutput: () => string,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (emulator.exitCode !== null) {
      throw new Error(`Dedicated emulator exited during startup: ${String(emulator.exitCode)}`);
    }
    const output = startupOutput();
    if (output.includes(`Azurite Table service successfully listens on http://127.0.0.1:${port}`) &&
        emulator.exitCode === null &&
        emulator.pid) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(
    `Dedicated emulator did not become process-owned and ready. Startup output: ${startupOutput()}`,
  );
}

async function startOwnedEmulator(
  port: number,
  onBeforeSpawn?: () => Promise<void>,
): Promise<OwnedEmulator> {
  await reserveLoopbackPort(port);
  const location = mkdtempSync(path.join(os.tmpdir(), "hope-offline-custody-"));
  if (onBeforeSpawn) await onBeforeSpawn();
  let startupOutput = "";
  const emulator = spawn(
    process.execPath,
    [
      require.resolve("azurite/dist/src/table/main.js"),
      "--silent",
      "--disableTelemetry",
      "--tableHost",
      "127.0.0.1",
      "--tablePort",
      String(port),
      "--location",
      location,
    ],
    { stdio: ["ignore", "pipe", "pipe"], env: syntheticChildEnvironment() },
  );
  emulator.stdout?.setEncoding("utf8");
  emulator.stderr?.setEncoding("utf8");
  emulator.stdout?.on("data", chunk => { startupOutput += String(chunk); });
  emulator.stderr?.on("data", chunk => { startupOutput += String(chunk); });
  const owned = { process: emulator, location, port, exited: false };
  try {
    await waitForProcessOwnedEmulator(emulator, port, () => startupOutput);
  } catch (error) {
    let cleanupError: unknown | null = null;
    try {
      await cleanupOwnedEmulator(owned);
    } catch (caughtCleanupError) {
      cleanupError = caughtCleanupError;
    }
    throw reportStartupAndCleanupFailure(error, cleanupError);
  }
  if (!emulator.pid || emulator.exitCode !== null) {
    throw new Error("Dedicated emulator ownership was not established");
  }
  return owned;
}

async function pidExited(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error: any) {
    return error?.code === "ESRCH";
  }
}

async function waitForOwnedPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pidExited(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return pidExited(pid);
}

async function stopOwnedEmulator(owned: OwnedEmulator): Promise<void> {
  const emulator = owned.process;
  if (!emulator.pid) {
    throw new Error("Cannot establish emulator process identity");
  }
  if (emulator.exitCode !== null) {
    owned.exited = true;
    return;
  }
  if (!emulator.kill("SIGTERM")) {
    throw new Error("Owned emulator termination could not be requested");
  }
  await Promise.race([
    new Promise<void>(resolve => {
      if (emulator.exitCode !== null) resolve();
      else emulator.once("exit", () => resolve());
    }),
    new Promise<void>(resolve => setTimeout(resolve, 5_000)),
  ]);
  if (emulator.exitCode === null) {
    emulator.kill("SIGKILL");
  }
  if (!await waitForOwnedPidExit(emulator.pid, 5_000)) {
    throw new Error("Owned emulator process exit was not confirmed");
  }
  owned.exited = true;
}

async function cleanupOwnedEmulator(owned: OwnedEmulator): Promise<void> {
  await stopOwnedEmulator(owned);
  if (!owned.exited) {
    throw new Error("Temporary storage removed before emulator exit");
  }
  rmSync(owned.location, { recursive: true, force: true });
}

class StartupAndCleanupError extends Error {
  readonly startupError: Error;
  readonly cleanupError: Error;

  constructor(startupError: Error, cleanupError: Error) {
    super(
      `Dedicated emulator startup failed (${startupError.message}); cleanup also failed (${cleanupError.message})`,
    );
    this.name = "StartupAndCleanupError";
    this.startupError = startupError;
    this.cleanupError = cleanupError;
  }
}

function reportStartupAndCleanupFailure(
  startupError: unknown,
  cleanupError: unknown | null,
): Error {
  if (cleanupError === null) {
    return startupError instanceof Error
      ? startupError
      : new Error("Dedicated emulator startup failed");
  }
  const startup = startupError instanceof Error
    ? startupError
    : new Error("Dedicated emulator startup failed");
  const cleanup = cleanupError instanceof Error
    ? cleanupError
    : new Error("Dedicated emulator cleanup failed");
  return new StartupAndCleanupError(startup, cleanup);
}

async function assertOccupiedPortSafe(port: number): Promise<void> {
  const listener = createHttpServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("existing-listener");
  });
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(port, "127.0.0.1", resolve);
  });
  try {
    await assert.rejects(
      reserveLoopbackPort(port),
      /EADDRINUSE|address already in use/,
    );
    const response = await fetch(
      `http://127.0.0.1:${port}/existing-listener`,
      { signal: AbortSignal.timeout(500) },
    );
    assert.equal(response.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) =>
      listener.close(error => error ? reject(error) : resolve()),
    );
  }
  console.log("PASS occupied dedicated emulator port rejected; existing listener preserved");
}

async function assertFailedStartupSafe(port: number): Promise<void> {
  await reserveLoopbackPort(port);
  const badDirectory = mkdtempSync(path.join(os.tmpdir(), "hope-offline-custody-failed-"));
  const badLocation = path.join(badDirectory, "not-a-directory");
  writeFileSync(badLocation, "synthetic blocked location", "utf8");
  const emulator = spawn(
    process.execPath,
    [
      require.resolve("azurite/dist/src/table/main.js"),
      "--silent",
      "--disableTelemetry",
      "--tableHost",
      "127.0.0.1",
      "--tablePort",
      "not-a-port",
      "--location",
      badLocation,
    ],
    { stdio: "ignore", env: syntheticChildEnvironment() },
  );
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(async () => {
      if (emulator.exitCode === null) emulator.kill("SIGTERM");
      await new Promise<void>(exitResolve => {
        if (emulator.exitCode !== null) {
          exitResolve();
          return;
        }
        const killTimeout = setTimeout(() => {
          if (emulator.exitCode === null) emulator.kill("SIGKILL");
        }, 1_000);
        emulator.once("exit", () => {
          clearTimeout(killTimeout);
          exitResolve();
        });
      });
      if (emulator.exitCode === null) {
        reject(new Error("Failed startup process exit could not be confirmed"));
      } else {
        reject(new Error("Failed startup process did not exit promptly"));
      }
    }, 5_000);
    emulator.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
    emulator.once("error", error => {
      clearTimeout(timeout);
      reject(error);
    });
  }).catch(error => {
    if (emulator.exitCode === null) {
      throw error;
    }
  });
  assert.notEqual(emulator.exitCode, null);
  rmSync(badDirectory, { recursive: true, force: true });
  console.log("PASS emulator failed startup rejected and owned process exited");
}

async function assertStartupRaceSafe(port: number): Promise<void> {
  const listener = createHttpServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("foreign-startup-race-listener");
  });
  await assert.rejects(
    startOwnedEmulator(port, async () => {
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject);
        listener.listen(port, "127.0.0.1", resolve);
      });
    }),
    /exited during startup|did not become process-owned/,
  );
  try {
    const response = await fetch(
      `http://127.0.0.1:${port}/startup-race`,
      { signal: AbortSignal.timeout(500) },
    );
    assert.equal(response.status, 200);
  } finally {
    await new Promise<void>((resolve, reject) =>
      listener.close(error => error ? reject(error) : resolve()),
    );
  }
  console.log("PASS startup race rejected foreign listener and preserved unrelated listener");
}

async function assertStartupCleanupReporting(): Promise<void> {
  const startup = new Error("synthetic emulator startup failure");
  const startupOnly = reportStartupAndCleanupFailure(startup, null);
  assert.equal(startupOnly, startup);

  const cleanup = new Error("synthetic emulator cleanup failure");
  const combined = reportStartupAndCleanupFailure(startup, cleanup);
  assert.ok(combined instanceof StartupAndCleanupError);
  assert.equal(combined.startupError, startup);
  assert.equal(combined.cleanupError, cleanup);
  assert.match(combined.message, /startup failure.*cleanup failure/i);
  console.log("PASS startup-only and startup-plus-cleanup diagnostics preserved");
}

async function main(): Promise<void> {
  await assertOccupiedPortSafe(11203);
  await assertFailedStartupSafe(11204);
  await assertStartupRaceSafe(11205);
  await assertStartupCleanupReporting();

  const owned = await startOwnedEmulator(11202);
  try {
    for (const testCase of cases) {
      runAcceptance(
        testCase,
        testCase.file.includes("communityIntelligenceActivePackageReadAzurite")
          ? { HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT: "11202" }
          : {},
      );
    }
  } finally {
    await cleanupOwnedEmulator(owned);
  }
  console.log("PASS owned emulator process exited before temporary storage cleanup");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
