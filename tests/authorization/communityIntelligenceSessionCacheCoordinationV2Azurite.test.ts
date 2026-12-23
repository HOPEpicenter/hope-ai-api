import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import {
  constants,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes
} from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { TableClient } from "@azure/data-tables";

import {
  COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW,
  COMMUNITY_INTELLIGENCE_COORDINATION_V2_SESSION_ROW,
  COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS,
  COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES,
  deriveBrowserPossessionDigest,
  deriveCoordinationPartitionKey
} from "../../src/contracts/communityIntelligenceSessionCacheCoordination.v2";
import {
  CommunityIntelligenceSessionCacheCoordinationV2Repository
} from "../../src/repositories/communityIntelligenceSessionCacheCoordinationV2Repository";
import {
  CommunityIntelligenceSessionCacheCoordinationV2,
  type SessionCacheCoordinationV2Dependencies,
  type VerifiedMsalAccountV2
} from "../../src/services/communityIntelligence/sessionCacheCoordinationV2";
import type {
  OAuthKeyWrapClient,
  OAuthKeyWrapPolicy
} from "../../src/services/authorization/oauthKeyVaultWrapping";

if (process.env.STORAGE_CONNECTION_STRING !== "UseDevelopmentStorage=true") {
  throw new Error("V2 Azurite acceptance requires local emulator configuration");
}
if (process.env.HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT !== "11002") {
  throw new Error("Unapproved Community Intelligence Azurite table port");
}

const identity = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  entraObjectId: "22222222-2222-4222-8222-222222222222",
  canonicalStaffId: "canonical-synthetic-pastor"
};
const account: VerifiedMsalAccountV2 = {
  tenantId: identity.tenantId,
  localAccountId: identity.entraObjectId,
  homeAccountId: "synthetic-home-account"
};
const connectionString = [
  "DefaultEndpointsProtocol=http",
  "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11002/devstoreaccount1"
].join(";");
const keyReference =
  "https://hope-test-vault.vault.azure.net/keys/oauth-key/" +
  "0123456789abcdef0123456789abcdef";
const keyPair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keyClient: OAuthKeyWrapClient = {
  async wrapKey(reference, algorithm, dataKey) {
    return {
      keyReference: reference,
      algorithm,
      result: publicEncrypt({
        key: keyPair.publicKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256"
      }, dataKey)
    };
  },
  async unwrapKey(reference, algorithm, wrappedKey) {
    return {
      keyReference: reference,
      algorithm,
      result: privateDecrypt({
        key: keyPair.privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256"
      }, wrappedKey)
    };
  }
};
const keyPolicy: OAuthKeyWrapPolicy = {
  currentKeyReference: keyReference,
  permittedKeyReferences: [keyReference]
};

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
    throw new Error("Listener ownership verification requires Windows PowerShell");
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

async function stopAndVerifyEmulator(
  emulator: ChildProcess,
  location: string
): Promise<void> {
  if (emulator.exitCode !== null) {
    rmSync(location, { recursive: true, force: true });
    return;
  }
  if (!emulator.pid) {
    rmSync(location, { recursive: true, force: true });
    throw new Error("Cannot establish emulator process identity");
  }
  if (!emulator.kill("SIGTERM") && emulator.exitCode === null) {
    throw new Error("Owned Azurite termination could not be requested");
  }
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let exited = false;
    try {
      process.kill(emulator.pid, 0);
    } catch (error: unknown) {
      exited = (error as NodeJS.ErrnoException).code === "ESRCH";
    }
    if (exited) {
      rmSync(location, { recursive: true, force: true });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error("Owned Azurite process did not shut down");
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

  const location = mkdtempSync(path.join(tmpdir(), "hope-ci-v2-race-"));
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
    await stopAndVerifyEmulator(emulator, location);
    await new Promise<void>((resolve, reject) => {
      competingListener.close(error => error ? reject(error) : resolve());
    });
  }
}

async function createCoordinator(
  table: TableClient,
  now: () => number,
  monotonic: () => number
): Promise<CommunityIntelligenceSessionCacheCoordinationV2> {
  const repository = new CommunityIntelligenceSessionCacheCoordinationV2Repository(
    table
  );
  const clock = {
    sample: () => ({
      utcEpochMs: now(),
      monotonicMs: monotonic(),
      confidence: "trusted" as const
    })
  };
  const dependencies: SessionCacheCoordinationV2Dependencies = {
    repository,
    keyClient,
    keyPolicy,
    clock,
    resolveCanonicalBinding: async currentAccount => ({
      status: "authorized",
      tenantId: currentAccount.tenantId,
      entraObjectId: currentAccount.localAccountId,
      canonicalStaffId: identity.canonicalStaffId,
      active: true,
      role: "pastor"
    })
  };
  return new CommunityIntelligenceSessionCacheCoordinationV2(dependencies);
}

async function runAcceptance(table: TableClient): Promise<void> {
  let now = Date.parse("2026-01-01T12:00:00.000Z");
  let monotonic = 0;
  const repository = new CommunityIntelligenceSessionCacheCoordinationV2Repository(
    table
  );
  const firstCoordinator = await createCoordinator(
    table,
    () => now,
    () => monotonic
  );
  const secondCoordinator = await createCoordinator(
    table,
    () => now,
    () => monotonic
  );
  const maximumPayload = Buffer.alloc(
    COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES,
    0x61
  );
  const issued = await firstCoordinator.issueSession({
    account,
    initialCachePayload: maximumPayload
  });
  if (issued.status !== "issued") {
    throw new Error(`Maximum payload issue failed: ${issued.status}`);
  }

  const partitionKey = deriveCoordinationPartitionKey(
    deriveBrowserPossessionDigest(issued.credential)
  );
  const stored = await table.getEntity<{ recordJson: string }>(
    partitionKey,
    COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW
  );
  assert.ok(
    stored.recordJson.length <= COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS
  );
  assert.equal(stored.recordJson.includes(maximumPayload.toString("utf8")), false);

  const probeKey = `atomic_${randomBytes(6).toString("hex")}`;
  const collisionKey = `collision_${randomBytes(6).toString("hex")}`;
  await table.createEntity({
    partitionKey,
    rowKey: collisionKey,
    recordJson: "synthetic-existing-row"
  });
  await assert.rejects(table.submitTransaction([
    ["create", { partitionKey, rowKey: probeKey, recordJson: "synthetic-new-row" }],
    ["create", { partitionKey, rowKey: collisionKey, recordJson: "synthetic-conflict-row" }]
  ]));
  await assert.rejects(table.getEntity(partitionKey, probeKey));
  const collision = await table.getEntity<{ recordJson: string }>(
    partitionKey,
    collisionKey
  );
  assert.equal(collision.recordJson, "synthetic-existing-row");
  await table.deleteEntity(partitionKey, collisionKey);

  const acquisitions = await Promise.all([
    firstCoordinator.acquire(issued.credential, account),
    secondCoordinator.acquire(issued.credential, account)
  ]);
  const winners = acquisitions.filter(result => result.status === "acquired");
  assert.equal(winners.length, 1);
  const winnerIndex = acquisitions.findIndex(result => result.status === "acquired");
  const winning = acquisitions[winnerIndex];
  if (winning.status !== "acquired") throw new Error("No transaction winner");
  const winningCoordinator = winnerIndex === 0
    ? firstCoordinator
    : secondCoordinator;
  const loaded = await winningCoordinator.loadForLease(
    winning.operation,
    issued.credential,
    account
  );
  assert.equal(loaded.status, "loaded");
  if (loaded.status !== "loaded") throw new Error("Maximum payload load failed");
  assert.equal(loaded.payload.length, COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES);
  assert.deepEqual(loaded.payload, maximumPayload);
  loaded.payload.fill(0);

  assert.equal(
    (await winningCoordinator.markExternalIntent(
      winning.operation,
      issued.credential,
      account
    )).status,
    "acquired"
  );
  const beforeOversize = {
    session: await table.getEntity<{ sessionJson: string }>(
      partitionKey,
      COMMUNITY_INTELLIGENCE_COORDINATION_V2_SESSION_ROW
    ),
    cache: await table.getEntity<{ recordJson: string }>(
      partitionKey,
      COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW
    ),
    receipt: await table.getEntity<{ receiptJson: string }>(
      partitionKey,
      `op_${winning.operation.operationId}`
    )
  };
  const oversizedPayload = Buffer.alloc(
    COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES + 1,
    0x61
  );
  assert.equal(
    (await winningCoordinator.saveChanged(
      winning.operation,
      issued.credential,
      account,
      oversizedPayload,
      "known_success"
    )).status,
    "malformed"
  );
  const afterOversize = {
    session: await table.getEntity<{ sessionJson: string }>(
      partitionKey,
      COMMUNITY_INTELLIGENCE_COORDINATION_V2_SESSION_ROW
    ),
    cache: await table.getEntity<{ recordJson: string }>(
      partitionKey,
      COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW
    ),
    receipt: await table.getEntity<{ receiptJson: string }>(
      partitionKey,
      `op_${winning.operation.operationId}`
    )
  };
  assert.equal(afterOversize.session.etag, beforeOversize.session.etag);
  assert.equal(afterOversize.cache.etag, beforeOversize.cache.etag);
  assert.equal(afterOversize.receipt.etag, beforeOversize.receipt.etag);
  assert.equal(afterOversize.cache.recordJson, beforeOversize.cache.recordJson);

  now += 1;
  monotonic += 1;
  assert.equal(
    (await winningCoordinator.reconcileUnknownExternalOutcome(
      winning.operation,
      issued.credential,
      account
    )).status,
    "terminalized"
  );
  maximumPayload.fill(0);
  oversizedPayload.fill(0);
  console.log(
    `V2 Azurite: ${maximumPayload.length} byte payload persisted and retrieved; ` +
    `record=${stored.recordJson.length} UTF-16 code units; ` +
    `${oversizedPayload.length} byte payload rejected with session/cache/receipt ETags unchanged`
  );
}

async function run(): Promise<void> {
  await assertPortOccupiedBeforeStartup();
  await reserveLoopbackPort();
  const azuriteScript = require.resolve("azurite/dist/src/table/main.js");
  await assertStartupRaceRejected(azuriteScript);

  const location = mkdtempSync(path.join(tmpdir(), "hope-ci-v2-"));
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
  let table: TableClient | null = null;
  let tableCreated = false;
  try {
    await waitLoopback(emulator);
    verifyListenerOwnedByEmulator(emulator);
    const tableName = `CIV2IT${randomBytes(8).toString("hex")}`;
    table = TableClient.fromConnectionString(
      connectionString,
      tableName,
      { allowInsecureConnection: true }
    );
    await table.createTable();
    tableCreated = true;
    await runAcceptance(table);
    await table.deleteTable();
    tableCreated = false;
    table = null;
  } finally {
    if (table && tableCreated) await table.deleteTable();
    await stopAndVerifyEmulator(emulator, location);
  }
  console.log("communityIntelligenceSessionCacheCoordinationV2 Azurite tests passed");
}

run().catch((error: unknown) => {
  console.error("V2 session/cache coordination Azurite tests failed");
  console.error(error);
  process.exitCode = 1;
});
