import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes, constants, generateKeyPairSync, privateDecrypt, publicEncrypt } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { TableClient } from "@azure/data-tables";

import {
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES,
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS
} from "../../src/contracts/communityIntelligenceEncryptedTokenCache.v1";
import {
  CommunityIntelligenceSessionRepository,
  COMMUNITY_INTELLIGENCE_SESSION_TABLE_NAME,
  type CommunityIntelligenceSessionEntity,
  type CommunityIntelligenceSessionTablePort
} from "../../src/repositories/communityIntelligenceSessionRepository";
import {
  CommunityIntelligenceEncryptedTokenCacheRepository,
  COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
  type CommunityIntelligenceTokenCacheEntity,
  type CommunityIntelligenceTokenCacheTablePort
} from "../../src/repositories/communityIntelligenceEncryptedTokenCacheRepository";
import type {
  OAuthKeyWrapClient,
  OAuthKeyWrapPolicy
} from "../../src/services/authorization/oauthKeyVaultWrapping";

if (process.env.STORAGE_CONNECTION_STRING !== "UseDevelopmentStorage=true") {
  throw new Error("Azurite integration requires local emulator configuration");
}

if (process.env.HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT !== "11002") {
  throw new Error("Unapproved Community Intelligence Azurite table port");
}

const identity = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  entraObjectId: "22222222-2222-4222-8222-222222222222",
  canonicalStaffId: "canonical-synthetic-pastor"
};
let now = Date.parse("2026-01-01T12:00:00.000Z");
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
  if (emulator.exitCode === null) emulator.kill("SIGKILL");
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

  const location = mkdtempSync(
    path.join(tmpdir(), "hope-ci-cache-race-")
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
    await stopAndVerifyEmulator(emulator, location);
    await new Promise<void>((resolve, reject) => {
      competingListener.close(error => error ? reject(error) : resolve());
    });
  }
}

async function run(): Promise<void> {
  await assertPortOccupiedBeforeStartup();
  await reserveLoopbackPort();

  const azuriteScript = require.resolve("azurite/dist/src/table/main.js");
  await assertStartupRaceRejected(azuriteScript);
  const location = mkdtempSync(
    path.join(tmpdir(), "hope-ci-cache-")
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

  let sessionTable: TableClient | null = null;
  let cacheTable: TableClient | null = null;
  let sessionTableCreated = false;
  let cacheTableCreated = false;
  try {
    await waitLoopback(emulator);
    verifyListenerOwnedByEmulator(emulator);

    const suffix = randomBytes(8).toString("hex");
    sessionTable = TableClient.fromConnectionString(
      connectionString,
      COMMUNITY_INTELLIGENCE_SESSION_TABLE_NAME,
      { allowInsecureConnection: true }
    );
    await sessionTable.createTable();
    sessionTableCreated = true;
    const sessionPort: CommunityIntelligenceSessionTablePort = {
      async getEntity(partitionKey, rowKey) {
        const entity = await sessionTable!.getEntity<{ sessionJson: string }>(
          partitionKey,
          rowKey
        );
        return {
          partitionKey: entity.partitionKey,
          rowKey: entity.rowKey,
          sessionJson: entity.sessionJson,
          etag: entity.etag
        } as CommunityIntelligenceSessionEntity;
      },
      async createEntity(entity) {
        await sessionTable!.createEntity(entity);
      },
      async updateEntity(entity, mode, options) {
        await sessionTable!.updateEntity(entity, mode, options);
      }
    };
    const sessionRepository = new CommunityIntelligenceSessionRepository(
      sessionPort,
      () => now
    );
    const created = await sessionRepository.create(identity);
    assert.equal(created.status, "created");
    if (created.status !== "created") throw new Error("Session creation failed");

    const cacheName = `CICacheIT${suffix}`;
    cacheTable = TableClient.fromConnectionString(
      connectionString,
      cacheName,
      { allowInsecureConnection: true }
    );
    await cacheTable.createTable();
    cacheTableCreated = true;
    const cachePort: CommunityIntelligenceTokenCacheTablePort = {
      async getEntity(partitionKey, rowKey) {
        const entity = await cacheTable!.getEntity<{ recordJson: string }>(
          partitionKey,
          rowKey
        );
        return {
          partitionKey: entity.partitionKey,
          rowKey: entity.rowKey,
          recordJson: entity.recordJson,
          etag: entity.etag
        } as CommunityIntelligenceTokenCacheEntity;
      },
      async createEntity(entity) {
        await cacheTable!.createEntity(entity);
      },
      async updateEntity(entity, mode, options) {
        await cacheTable!.updateEntity(entity, mode, options);
      }
    };
    const repository = new CommunityIntelligenceEncryptedTokenCacheRepository(
      cachePort,
      sessionRepository,
      keyClient,
      keyPolicy,
      () => now
    );
    const id = "33333333-3333-4333-8333-333333333333";
    const acquired = await repository.acquireRefreshLease(
      id,
      identity,
      created.session.sessionBindingId,
      "44444444-4444-4444-8444-444444444444"
    );
    assert.equal(acquired.status, "acquired");
    if (acquired.status !== "acquired") throw new Error("Lease acquisition failed");

    now += 31_000;
    const contenders = Array.from(
      { length: 2 },
      () => new CommunityIntelligenceEncryptedTokenCacheRepository(
        cachePort,
        sessionRepository,
        keyClient,
        keyPolicy,
        () => now
      )
    );
    const leaseRace = await Promise.all(
      contenders.map((contender, index) =>
        contender.acquireRefreshLease(
          id,
          identity,
          created.session.sessionBindingId,
          index === 0
            ? "55555555-5555-4555-8555-555555555555"
            : "66666666-6666-4666-8666-666666666666"
        )
      )
    );
    assert.equal(
      leaseRace.filter(result => result.status === "acquired").length,
      1,
      "Exactly one concurrent ETag lease acquisition must win"
    );
    const winningLease = leaseRace.find(
      result => result.status === "acquired"
    );
    if (!winningLease || winningLease.status !== "acquired") {
      throw new Error("Concurrent lease acquisition had no winner");
    }
    assert.equal(winningLease.lease.lease.fencingToken, 2);

    const payload = Buffer.alloc(
      COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES,
      0x61
    );
    assert.equal(payload.length, 16 * 1024);
    assert.equal(
      (await contenders[0].saveEncryptedCache(
        id,
        identity,
        created.session.sessionBindingId,
        winningLease.lease,
        payload
      )).status,
      "saved"
    );
    const raw = await cacheTable.getEntity<{ recordJson: string }>(
      COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION,
      id
    );
    assert.ok(
      raw.recordJson.length <=
        COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_RECORD_CODE_UNITS
    );
    assert.equal(raw.recordJson.includes(payload.toString("utf8")), false);
    const read = await repository.readEncryptedCache(
      id,
      identity,
      created.session.sessionBindingId
    );
    assert.equal(read.status, "active");
    if (read.status !== "active") throw new Error("Cache read failed");
    assert.deepEqual(read.payload, payload);
    read.payload.fill(0);

    const nextLease = await contenders[0].acquireRefreshLease(
      id,
      identity,
      created.session.sessionBindingId,
      "77777777-7777-4777-8777-777777777777"
    );
    assert.equal(nextLease.status, "acquired");
    if (nextLease.status !== "acquired") {
      throw new Error("Oversize rejection lease acquisition failed");
    }
    const beforeOversizedSave = await cacheTable.getEntity<{
      recordJson: string;
    }>(COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION, id);
    const oversizedPayload = Buffer.alloc(
      COMMUNITY_INTELLIGENCE_TOKEN_CACHE_MAX_PAYLOAD_BYTES + 1,
      0x61
    );
    assert.equal(
      (await contenders[0].saveEncryptedCache(
        id,
        identity,
        created.session.sessionBindingId,
        nextLease.lease,
        oversizedPayload
      )).status,
      "malformed"
    );
    const afterOversizedSave = await cacheTable.getEntity<{
      recordJson: string;
    }>(COMMUNITY_INTELLIGENCE_TOKEN_CACHE_PARTITION, id);
    assert.equal(afterOversizedSave.etag, beforeOversizedSave.etag);
    assert.equal(afterOversizedSave.recordJson, beforeOversizedSave.recordJson);
    console.log(
      `azurite capacity: maximum payload=${payload.length} bytes persisted and retrieved; ` +
      `record=${raw.recordJson.length} UTF-16 code units; ` +
      `over-limit payload=${oversizedPayload.length} bytes rejected; stored ETag and record unchanged`
    );
    payload.fill(0);
    oversizedPayload.fill(0);

    await cacheTable.deleteTable();
    cacheTableCreated = false;
    cacheTable = null;
  } finally {
    if (cacheTable && cacheTableCreated) await cacheTable.deleteTable();
    if (sessionTable && sessionTableCreated) await sessionTable.deleteTable();
    await stopAndVerifyEmulator(emulator, location);
  }

  console.log(
    "communityIntelligenceEncryptedTokenCacheAzurite synthetic tests passed"
  );
}

run().catch((error: unknown) => {
  console.error("Encrypted token cache Azurite tests failed");
  console.error(error);
  process.exitCode = 1;
});
