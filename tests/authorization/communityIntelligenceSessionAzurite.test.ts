import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { TableClient } from "@azure/data-tables";

import {
  CommunityIntelligenceSessionRepository,
  COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
  type CommunityIntelligenceSessionEntity,
  type CommunityIntelligenceSessionTablePort
} from "../../src/repositories/communityIntelligenceSessionRepository";

import {
  touchCommunityIntelligenceSession
} from "../../src/services/authorization/touchCommunityIntelligenceSession";

import {
  revokeCommunityIntelligenceSession
} from "../../src/services/authorization/revokeCommunityIntelligenceSession";

if (process.env.STORAGE_CONNECTION_STRING !== "UseDevelopmentStorage=true") {
  throw new Error("Azurite integration requires local emulator configuration");
}

const tablePort = process.env.HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT ??
  "11002";
if (tablePort !== "11002") {
  throw new Error("Unapproved Community Intelligence Azurite table port");
}

const identity = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  entraObjectId: "22222222-2222-4222-8222-222222222222",
  canonicalStaffId: "canonical-synthetic-pastor"
};
const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const connectionString = [
  "DefaultEndpointsProtocol=http",
  "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11002/devstoreaccount1"
].join(";");

async function waitLoopback(emulator: ChildProcess): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (emulator.exitCode !== null) {
      throw new Error("Azurite exited unexpectedly during startup");
    }
    try {
      await fetch("http://127.0.0.1:11002/devstoreaccount1");
      return;
    } catch {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw new Error("Local Azurite did not become ready");
}

async function reserveLoopbackPort(): Promise<void> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(11002, "127.0.0.1", () => {
      listener.close(error => error ? reject(error) : resolve());
    });
  });
}

async function assertPortOccupiedBeforeStartup(): Promise<void> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(11002, "127.0.0.1", () => resolve());
  });
  await assert.rejects(reserveLoopbackPort());
  await new Promise<void>((resolve, reject) => {
    listener.close(error => error ? reject(error) : resolve());
  });
}

function verifyListenerOwnedByEmulator(emulator: ChildProcess): void {
  if (!emulator.pid || emulator.exitCode !== null) {
    throw new Error("Azurite process ownership was not established");
  }
  if (process.platform !== "win32") {
    throw new Error("Azurite listener ownership verification is unsupported");
  }
  const result = spawnSync(
    "pwsh",
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "if ($PSVersionTable.PSVersion.Major -lt 7) { exit 1 }; (Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort 11002 -ErrorAction SilentlyContinue).OwningProcess -join ','"
    ],
    { encoding: "utf8", timeout: 10_000 }
  );
  if (result.error || result.status !== 0) {
    throw new Error("Could not verify loopback listener ownership with PowerShell 7");
  }
  const owningPids = result.stdout
    .split(",")
    .map(value => Number(value.trim()))
    .filter(Number.isSafeInteger);
  if (!owningPids.includes(emulator.pid)) {
    throw new Error("Responding loopback listener is not owned by Azurite");
  }
}

async function assertStartupRaceRejected(azuriteScript: string): Promise<void> {
  const competingListener = createServer(socket => {
    socket.once("data", () => {
      socket.end(
        "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    competingListener.once("error", reject);
    competingListener.listen(11002, "127.0.0.1", resolve);
  });

  const location = mkdtempSync(
    path.join(tmpdir(), "hope-ci-session-race-")
  );
  const emulator = spawn(
    process.execPath,
    [
      azuriteScript,
      "--silent",
      "--disableTelemetry",
      "--tableHost",
      "127.0.0.1",
      "--tablePort",
      "11002",
      "--location",
      location
    ],
    { stdio: "ignore" }
  );

  try {
    await assert.rejects(
      async () => {
        await waitLoopback(emulator);
        verifyListenerOwnedByEmulator(emulator);
      },
      /Azurite exited unexpectedly during startup|not owned by Azurite/
    );
  } finally {
    if (emulator.pid) {
      await stopAndVerifyEmulator(emulator, location);
    } else {
      rmSync(location, { recursive: true, force: true });
    }
    await new Promise<void>((resolve, reject) => {
      competingListener.close(error => error ? reject(error) : resolve());
    });
  }
}

async function stopAndVerifyEmulator(
  azurite: ChildProcess,
  location: string
): Promise<void> {
  if (azurite.exitCode !== null) {
    rmSync(location, { recursive: true, force: true });
    return;
  }
  if (!azurite.pid) {
    throw new Error("Cannot establish emulator process identity");
  }
  if (azurite.exitCode === null) {
    if (!azurite.kill("SIGTERM")) {
      throw new Error("Owned Azurite termination could not be requested");
    }
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    let exited = false;
    try {
      process.kill(azurite.pid, 0);
    } catch (error: any) {
      exited = error?.code === "ESRCH";
    }
    if (exited) {
      rmSync(location, { recursive: true, force: true });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (azurite.exitCode === null) {
    azurite.kill("SIGKILL");
  }
  for (let attempt = 0; attempt < 50; attempt++) {
    let exited = false;
    try {
      process.kill(azurite.pid, 0);
    } catch (error: any) {
      exited = error?.code === "ESRCH";
    }
    if (exited) {
      rmSync(location, { recursive: true, force: true });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Owned Azurite process did not shut down");
}

async function run(): Promise<void> {
  await assertPortOccupiedBeforeStartup();
  await reserveLoopbackPort();

  const azuriteLocation = mkdtempSync(
    path.join(tmpdir(), "hope-ci-session-")
  );
  const azuriteScript = require.resolve(
    "azurite/dist/src/table/main.js"
  );
  await assertStartupRaceRejected(azuriteScript);
  let azurite: ChildProcess | null = null;

  try {
    azurite = spawn(
      process.execPath,
      [
        azuriteScript,
        "--silent",
        "--disableTelemetry",
        "--tableHost",
        "127.0.0.1",
        "--tablePort",
        "11002",
        "--location",
        azuriteLocation
      ],
      { stdio: "ignore" }
    );

    await waitLoopback(azurite);
    verifyListenerOwnedByEmulator(azurite);

    const tableName =
      "CommunitySessionIT" + randomBytes(8).toString("hex");
    const table = TableClient.fromConnectionString(
      connectionString,
      tableName,
      { allowInsecureConnection: true }
    );
    await table.createTable();

    const port: CommunityIntelligenceSessionTablePort = {
      async getEntity(partitionKey, rowKey) {
        const entity = await table.getEntity<{
          sessionJson: string;
        }>(partitionKey, rowKey);
        return {
          partitionKey: entity.partitionKey,
          rowKey: entity.rowKey,
          sessionJson: entity.sessionJson,
          etag: entity.etag
        } as CommunityIntelligenceSessionEntity;
      },
      async createEntity(entity) {
        await table.createEntity(entity);
      },
      async updateEntity(entity, mode, options) {
        await table.updateEntity(entity, mode, options);
      }
    };

    const repository = new CommunityIntelligenceSessionRepository(
      port,
      () => NOW
    );
    const created = await repository.create(identity);
    assert.equal(created.status, "created");
    if (created.status !== "created") throw new Error("Creation failed");

    const sessionId = created.session.sessionBindingId;
    const competitors = Array.from(
      { length: 30 },
      () => new CommunityIntelligenceSessionRepository(port, () => NOW)
    );

    const touches = await Promise.all(
      competitors.map(repository =>
        touchCommunityIntelligenceSession(
          repository,
          sessionId,
          identity,
          0
        )
      )
    );
    assert.equal(
      touches.filter(result => result.touched).length,
      1,
      "Exactly one concurrent touch must win"
    );

    const stored = await table.getEntity<{
      sessionJson: string;
    }>(
      COMMUNITY_INTELLIGENCE_SESSION_PARTITION,
      sessionId
    );
    const touchedRecord = JSON.parse(stored.sessionJson);
    assert.equal(touchedRecord.revision, 1);
    assert.equal(
      Date.parse(touchedRecord.absoluteExpiresAt) -
        Date.parse(touchedRecord.createdAt),
      8 * 60 * 60 * 1000
    );

    const revocations = await Promise.all(
      competitors.map(repository =>
        revokeCommunityIntelligenceSession(
          repository,
          sessionId,
          identity,
          1
        )
      )
    );
    assert.equal(
      revocations.filter(result => result.revoked).length,
      1,
      "Exactly one concurrent revocation must win"
    );

    const mixedCreated = await repository.create(identity);
    assert.equal(mixedCreated.status, "created");
    if (mixedCreated.status !== "created") {
      throw new Error("Mixed concurrent session creation failed");
    }
    const mixedSessionId = mixedCreated.session.sessionBindingId;
    const mixedDecisions: unknown[] = await Promise.all(
      competitors.map((repositoryInstance, index): Promise<unknown> =>
        index % 2 === 0
          ? touchCommunityIntelligenceSession(
              repositoryInstance,
              mixedSessionId,
              identity,
              0
            )
          : revokeCommunityIntelligenceSession(
              repositoryInstance,
              mixedSessionId,
              identity,
              0
            )
      )
    );
    const mixedSuccesses = mixedDecisions.filter(decision =>
      typeof decision === "object" &&
      decision !== null &&
      (
        ("touched" in decision && decision.touched === true) ||
        ("revoked" in decision && decision.revoked === true)
      )
    );
    assert.equal(
      mixedSuccesses.length,
      1,
      "Exactly one simultaneous touch or revocation must win"
    );

    assert.deepEqual(
      await revokeCommunityIntelligenceSession(
        repository,
        sessionId,
        identity,
        1
      ),
      { revoked: false, reason: "session_revoked" }
    );

    assert.deepEqual(
      await touchCommunityIntelligenceSession(
        repository,
        "c".repeat(43),
        identity,
        0
      ),
      { touched: false, reason: "session_denied" }
    );

    await table.deleteTable();
  } finally {
    if (azurite) {
      await stopAndVerifyEmulator(azurite, azuriteLocation);
    } else {
      rmSync(azuriteLocation, { recursive: true, force: true });
    }
  }

  console.log(
    "communityIntelligenceSessionAzurite synthetic tests passed"
  );
}

run().catch(error => {
  console.error(
    error instanceof Error
      ? `Community Intelligence session Azurite tests failed: ${error.message}`
      : "Community Intelligence session Azurite tests failed"
  );
  process.exitCode = 1;
});
