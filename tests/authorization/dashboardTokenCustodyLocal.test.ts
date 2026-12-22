import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { dashboardTokenCustodyHttp, readLocalCustodyStaffDirectory, type LocalCustodyAction, type LocalCustodyProvider } from "../../src/functions/_shared/dashboardTokenCustodyLocal";
import { localCustodyTable } from "../../src/config/dashboardTokenCustodyLocal";
import { postDashboardTokenCustody } from "../../src/functions/postDashboardTokenCustody";
import { postDashboardTokenCustodyResolve } from "../../src/functions/postDashboardTokenCustodyResolve";
import { postDashboardTokenCustodyRevoke } from "../../src/functions/postDashboardTokenCustodyRevoke";

async function run() {
  const originalEnvironment = { ...process.env };
  process.env.NODE_ENV = "test";
  const listener = createServer();
  await new Promise<void>(resolve => listener.listen(0, "127.0.0.1", resolve));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>(resolve => listener.close(() => resolve()));
  const location = mkdtempSync(path.join(process.cwd(), ".custody-azurite-"));
  const emulator = spawn(process.execPath, [
    require.resolve("azurite/dist/src/table/main.js"), "--silent", "--disableTelemetry",
    "--tableHost", "127.0.0.1", "--tablePort", String(port), "--location", location
  ], { stdio: "ignore" });
  const endpoint = `http://127.0.0.1:${port}/devstoreaccount1`;
  const table = localCustodyTable(endpoint, "DashboardCustodyTest");
  const staffTable = localCustodyTable(endpoint, "StaffEvents");
  const tenantId = "11111111-1111-4111-8111-111111111111";
  const objectId = "22222222-2222-4222-8222-222222222222";
  const clientId = "33333333-3333-4333-8333-333333333333";
  const issuer = `https://login.microsoftonline.com/${tenantId}/v2.0`;
  const audience = "api://local-custody-test";
  const environment = {
    NODE_ENV: "test", FEATURE_HOPE_DASHBOARD_TOKEN_CUSTODY: "true",
    HOPE_LOCAL_CUSTODY_TABLE_ENDPOINT: endpoint, HOPE_API_KEY: randomBytes(32).toString("hex")
  };
  const originalNow = Date.now;
  const originalFetch = globalThis.fetch;
  let externalCalls = 0;
  globalThis.fetch = async () => { externalCalls++; throw new Error("Network forbidden"); };
  try {
    for (let attempt = 0; ; attempt++) {
      try { await table.createTable(); break; }
      catch (error) {
        if (attempt >= 100 || emulator.exitCode !== null) throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    await staffTable.createTable();
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    jwk.kid = "local-test";
    const resolveSigningKey = createLocalJWKSet({ keys: [jwk] });
    const key = randomBytes(32);
    const retainedKeys = new Map<string, Buffer>([["v1", key]]);
    let currentKeyVersion = "v1";
    let failKey = false;
    let wrongKey = false;
    let invalidKeyLength = false;
    let keyAvailable = true;
    let directoryUnavailable = false;
    let denySigning = false;
    const provider: LocalCustodyProvider = async () => ({
      table, resolveSigningKey: async (header, jwt) => {
        if (denySigning) throw new Error("Untrusted signing key");
        return resolveSigningKey(header, jwt);
      },
      verification: { tenantId, audience, requiredPermissions: { scopes: ["staff.access"], roles: [] },
        allowedClientApplicationIds: [clientId] },
      readStaffDirectory: async () => {
        if (directoryUnavailable) throw new Error("Unavailable");
        return readLocalCustodyStaffDirectory(staffTable);
      },
      keys: {
        async currentVersion() { if (failKey) throw new Error("Unavailable"); return currentKeyVersion; },
        async getKey(version) {
          const versionedKey = retainedKeys.get(version);
          if (failKey || !keyAvailable || !versionedKey) throw new Error("Unavailable");
          return invalidKeyLength ? Buffer.alloc(31) : wrongKey ? Buffer.alloc(32) : versionedKey;
        }
      }
    });
    let eventIndex = 0;
    async function staffEvent(staffId: string, type: string, data: Record<string, unknown>) {
      eventIndex++;
      await staffTable.createEntity({
        partitionKey: staffId, rowKey: String(eventIndex).padStart(5, "0"),
        eventId: `event-${eventIndex}`, staffId, type,
        occurredAt: new Date(originalNow() + eventIndex * 1000).toISOString(),
        actorId: "local-fixture", dataJson: JSON.stringify(data)
      });
    }
    await staffEvent("local-staff", "staff.created", {
      displayName: "Local fixture", status: "active", entraTenantId: tenantId, entraObjectId: objectId
    });
    async function token(overrides: Record<string, unknown> = {}) {
      const now = Math.floor(originalNow() / 1000);
      return new SignJWT({
        tid: tenantId, oid: objectId, ver: "2.0", azp: clientId, scp: "staff.access",
        iss: issuer, aud: audience, iat: now, exp: now + 300, ...overrides
      }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).sign(privateKey);
    }
    const logCalls: unknown[] = [];
    async function request(
      action: LocalCustodyAction, body: unknown,
      headers: Record<string, unknown> = {}, env = environment,
      dependencyProvider = provider
    ) {
      const log = (...values: unknown[]) => logCalls.push(values);
      const context: any = { log: Object.assign(log, { error: log, warn: log, info: log }) };
      await dashboardTokenCustodyHttp(action, context, {
        method: "POST", body, headers: { "x-api-key": environment.HOPE_API_KEY, ...headers }
      }, dependencyProvider, env);
      assert.equal(context.res.headers["cache-control"], "no-store");
      return context.res;
    }
    const accessToken = await token();
    // Exercise the unmodified Function entry points with configured local
    // providers too, not just the injectable test boundary.
    const runtimeEnvironment = {
      ...environment, HOPE_LOCAL_CUSTODY_TENANT_ID: tenantId,
      HOPE_LOCAL_CUSTODY_CLIENT_ID: clientId, HOPE_LOCAL_CUSTODY_API_AUDIENCE: audience,
      HOPE_LOCAL_CUSTODY_ISSUER: issuer, HOPE_LOCAL_CUSTODY_PUBLIC_JWKS: JSON.stringify({ keys: [jwk] }),
      HOPE_LOCAL_CUSTODY_KEY_VERSION: "v1", HOPE_LOCAL_CUSTODY_KEY_BASE64: key.toString("base64")
    };
    Object.assign(process.env, runtimeEnvironment);
    async function entryPoint(handler: (context: any, req: any) => Promise<void>, body: unknown) {
      const context: any = {};
      await handler(context, { method: "POST", body, headers: { "x-api-key": environment.HOPE_API_KEY } });
      return context.res;
    }
    const defaultCreated = await entryPoint(postDashboardTokenCustody, { accessToken });
    assert.equal(defaultCreated.status, 200);
    const defaultResolved = await entryPoint(postDashboardTokenCustodyResolve, {
      sessionReference: defaultCreated.body.sessionReference
    });
    assert.equal(defaultResolved.status, 200);
    assert.equal(defaultResolved.body.accessToken, accessToken);
    assert.equal((await entryPoint(postDashboardTokenCustodyRevoke, {
      sessionReference: defaultCreated.body.sessionReference
    })).status, 200);
    const created = await request("create", { accessToken });
    assert.equal(created.status, 200);
    assert.deepEqual(Object.keys(created.body).sort(), ["ok", "sessionReference"]);
    const reference = created.body.sessionReference;
    assert.match(reference, /^[A-Za-z0-9_-]{43}$/);
    const rowKey = createHash("sha256").update(reference).digest("hex");
    const partition = "dashboard-local-v1";
    const stored = await table.getEntity<any>(partition, rowKey);
    assert.equal(JSON.stringify(stored).includes(accessToken), false);
    assert.equal(JSON.stringify(stored).includes(reference), false);
    assert.equal(stored.expiresAtMs, JSON.parse(Buffer.from(accessToken.split(".")[1], "base64url").toString()).exp * 1000);
    const resolved = await request("resolve", { sessionReference: reference });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.accessToken, accessToken);
    assert.equal(resolved.body.expiresAt, new Date(stored.expiresAtMs).toISOString());
    const fresh = await table.getEntity<any>(partition, rowKey);
    await assert.rejects(table.updateEntity({
      partitionKey: partition, rowKey, state: "revoked"
    }, "Merge", { etag: stored.etag }), (error: any) => error.statusCode === 412);
    assert.notEqual(stored.etag, fresh.etag);
    denySigning = true;
    assert.equal((await request("resolve", { sessionReference: reference })).status, 403);
    denySigning = false;
    const raceCreated = await request("create", { accessToken });
    const raceProvider: LocalCustodyProvider = async (url, env) => ({
      ...await provider(url, env),
      table: new Proxy(table, {
        get(target, property) {
          if (property === "updateEntity") return async (entity: any, mode: any, options: any) => {
            await target.updateEntity({
              partitionKey: entity.partitionKey, rowKey: entity.rowKey, state: "revoked"
            }, "Merge");
            return target.updateEntity(entity, mode, options);
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      })
    });
    assert.equal((await request("resolve", {
      sessionReference: raceCreated.body.sessionReference
    }, {}, environment, raceProvider)).status, 403);
    assert.equal((await request("resolve", {
      sessionReference: raceCreated.body.sessionReference
    })).status, 403);
    const concurrent = await Promise.all(Array.from({ length: 3 }, () =>
      request("resolve", { sessionReference: reference })));
    for (const response of concurrent) {
      assert.equal(response.status, 200);
      assert.equal(response.body.accessToken, accessToken);
    }
    let retryDirectoryReads = 0;
    let retryUpdates = 0;
    const retryProvider: LocalCustodyProvider = async (url, env) => {
      const dependencies = await provider(url, env);
      return {
        ...dependencies,
        readStaffDirectory: async () => {
          retryDirectoryReads++;
          return dependencies.readStaffDirectory();
        },
        table: new Proxy(table, {
          get(target, property) {
            if (property === "updateEntity") return async (entity: any, mode: any, options: any) => {
              retryUpdates++;
              if (retryUpdates === 1) await target.updateEntity({
                partitionKey: entity.partitionKey, rowKey: entity.rowKey,
                lastResolvedAt: new Date().toISOString()
              }, "Merge");
              return target.updateEntity(entity, mode, options);
            };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          }
        })
      };
    };
    assert.equal((await request("resolve", { sessionReference: reference }, {}, environment, retryProvider)).status, 200);
    assert.equal(retryUpdates, 2);
    assert.equal(retryDirectoryReads, 2);
    let exhaustedUpdates = 0;
    const exhaustedProvider: LocalCustodyProvider = async (url, env) => ({
      ...await provider(url, env),
      table: new Proxy(table, {
        get(target, property) {
          if (property === "updateEntity") return async (entity: any, mode: any, options: any) => {
            exhaustedUpdates++;
            await target.updateEntity({
              partitionKey: entity.partitionKey, rowKey: entity.rowKey,
              lastResolvedAt: new Date().toISOString()
            }, "Merge");
            return target.updateEntity(entity, mode, options);
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      })
    });
    const exhaustedResponse = await request("resolve", { sessionReference: reference }, {}, environment, exhaustedProvider);
    assert.equal(exhaustedResponse.status, 409);
    assert.deepEqual(exhaustedResponse.body, { ok: false, error: "Custody conflict" });
    assert.equal(exhaustedUpdates, 4);
    console.log("PASS concurrent resolution: parallel readers succeed, CAS retries revalidate, exhaustion is bounded, concurrent revoke fails closed");

    const signOutCreated = await request("create", { accessToken });
    const signOutReference = signOutCreated.body.sessionReference;
    const signOutRowKey = createHash("sha256").update(signOutReference).digest("hex");
    let revokeUpdates = 0;
    let revokeReads = 0;
    const signOutRaceProvider: LocalCustodyProvider = async (url, env) => ({
      ...await provider(url, env),
      table: new Proxy(table, {
        get(target, property) {
          if (property === "getEntity") return async (...args: Parameters<typeof table.getEntity>) => {
            revokeReads++;
            return target.getEntity(...args);
          };
          if (property === "updateEntity") return async (entity: any, mode: any, options: any) => {
            revokeUpdates++;
            if (revokeUpdates === 1) {
              const protectedRequest = await request("resolve", { sessionReference: signOutReference });
              assert.equal(protectedRequest.status, 200);
            }
            return target.updateEntity(entity, mode, options);
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      })
    });
    assert.equal((await request("revoke", { sessionReference: signOutReference }, {}, environment, signOutRaceProvider)).status, 200);
    assert.equal(revokeUpdates, 2);
    assert.equal(revokeReads, 2);
    const revokedRow = await table.getEntity<any>(partition, signOutRowKey);
    assert.equal(revokedRow.state, "revoked");
    assert.equal(revokedRow.ciphertext, "");
    assert.equal((await request("resolve", { sessionReference: signOutReference })).status, 403);
    assert.equal((await request("revoke", { sessionReference: signOutReference })).status, 200);
    assert.equal((await table.getEntity<any>(partition, signOutRowKey)).etag, revokedRow.etag);
    const winnerCreated = await request("create", { accessToken });
    const winnerReference = winnerCreated.body.sessionReference;
    let winnerUpdates = 0;
    const winnerProvider: LocalCustodyProvider = async (url, env) => ({
      ...await provider(url, env),
      table: new Proxy(table, {
        get(target, property) {
          if (property === "updateEntity") return async (entity: any, mode: any, options: any) => {
            winnerUpdates++;
            if (winnerUpdates === 1) {
              assert.equal((await request("revoke", { sessionReference: winnerReference })).status, 200);
            }
            return target.updateEntity(entity, mode, options);
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      })
    });
    assert.equal((await request("revoke", { sessionReference: winnerReference }, {}, environment, winnerProvider)).status, 200);
    assert.equal(winnerUpdates, 1);
    assert.equal((await request("resolve", { sessionReference: winnerReference })).status, 403);
    const parallelCreated = await request("create", { accessToken });
    const parallelReference = parallelCreated.body.sessionReference;
    const parallelResults = await Promise.all([
      request("revoke", { sessionReference: parallelReference }),
      request("revoke", { sessionReference: parallelReference })
    ]);
    assert.deepEqual(parallelResults.map(result => result.status), [200, 200]);
    assert.equal((await request("resolve", { sessionReference: parallelReference })).status, 403);

    const conflictCreated = await request("create", { accessToken });
    const conflictReference = conflictCreated.body.sessionReference;
    const conflictRowKey = createHash("sha256").update(conflictReference).digest("hex");
    let revokeConflicts = 0;
    const revokeConflictProvider: LocalCustodyProvider = async (url, env) => ({
      ...await provider(url, env),
      table: new Proxy(table, {
        get(target, property) {
          if (property === "updateEntity") return async (entity: any, mode: any, options: any) => {
            revokeConflicts++;
            await target.updateEntity({
              partitionKey: entity.partitionKey, rowKey: entity.rowKey,
              lastResolvedAt: new Date().toISOString()
            }, "Merge");
            return target.updateEntity(entity, mode, options);
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      })
    });
    const conflict = await request("revoke", { sessionReference: conflictReference }, {}, environment, revokeConflictProvider);
    assert.equal(conflict.status, 409);
    assert.deepEqual(conflict.body, { ok: false, error: "Custody conflict" });
    assert.equal(revokeConflicts, 4);
    assert.equal((await table.getEntity<any>(partition, conflictRowKey)).state, "active");
    const unavailableProvider: LocalCustodyProvider = async (url, env) => ({
      ...await provider(url, env),
      table: new Proxy(table, {
        get(target, property) {
          if (property === "getEntity") return async () => { throw new Error("Storage unavailable"); };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      })
    });
    assert.equal((await request("revoke", { sessionReference: conflictReference }, {}, environment, unavailableProvider)).status, 503);
    assert.equal((await table.getEntity<any>(partition, conflictRowKey)).state, "active");
    const uncertainCreated = await request("create", { accessToken });
    const uncertainReference = uncertainCreated.body.sessionReference;
    const uncertainProvider: LocalCustodyProvider = async (url, env) => ({
      ...await provider(url, env),
      table: new Proxy(table, {
        get(target, property) {
          if (property === "updateEntity") return async (entity: any, mode: any, options: any) => {
            await target.updateEntity(entity, mode, options);
            throw new Error("Write acknowledgement unavailable");
          };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        }
      })
    });
    assert.equal((await request("revoke", { sessionReference: uncertainReference }, {}, environment, uncertainProvider)).status, 503);
    assert.equal((await request("revoke", { sessionReference: uncertainReference })).status, 200);
    await table.updateEntity({ partitionKey: partition, rowKey: conflictRowKey, state: "revoked" }, "Merge");
    assert.equal((await request("revoke", { sessionReference: conflictReference })).status, 403);
    await table.updateEntity({ partitionKey: partition, rowKey: signOutRowKey, revocationRevision: 0 }, "Merge");
    assert.equal((await request("revoke", { sessionReference: signOutReference })).status, 403);
    console.log("PASS concurrent sign-out: ETag retry, idempotent revocation, conflict exhaustion and unavailable or corrupt authority");

    for (const headers of [
      { "x-api-key": "wrong" }, { "x-api-key": [environment.HOPE_API_KEY] },
      { "x-api-key": `${environment.HOPE_API_KEY},extra` }
    ]) assert.equal((await request("resolve", { sessionReference: reference }, headers)).status, 401);
    for (const headers of [
      { origin: "http://localhost" }, { "sec-fetch-site": "same-origin" },
      { "x-hope-staff-actor-id": "unauthorized" }, { "x-hope-admin-actor-id": "unauthorized" }
    ]) assert.equal((await request("resolve", { sessionReference: reference }, headers)).status, 403);
    for (const body of [null, {}, { accessToken, extra: true }, "{bad"]) {
      assert.equal((await request("create", body)).status, 400);
    }
    for (const sessionReference of ["a", "../bad", "a".repeat(44), "a".repeat(42) + "B"]) {
      assert.notEqual((await request("resolve", { sessionReference })).status, 200);
      assert.notEqual((await request("revoke", { sessionReference })).status, 200);
    }
    assert.equal((await request("resolve", { sessionReference: randomBytes(32).toString("base64url") })).status, 403);
    for (const overrides of [
      { exp: Math.floor(originalNow() / 1000) - 1 }, { scp: "unrelated" },
      { scp: undefined, roles: ["staff.access"] }, { azp: objectId },
      { aud: clientId }, { iss: "https://invalid.example" },
      { nonce: "id-token-marker" }, { oid: clientId }
    ]) assert.equal((await request("create", { accessToken: await token(overrides) })).status, 403);
    assert.equal((await request("create", { accessToken: "bad" })).status, 403);
    const parts = accessToken.split(".");
    parts[2] = randomBytes(256).toString("base64url");
    assert.equal((await request("create", { accessToken: parts.join(".") })).status, 403);

    failKey = true;
    assert.equal((await request("create", { accessToken })).status, 503);
    assert.equal((await request("resolve", { sessionReference: reference })).status, 503);
    failKey = false;
    wrongKey = true;
    assert.equal((await request("resolve", { sessionReference: reference })).status, 403);
    wrongKey = false;
    invalidKeyLength = true;
    assert.equal((await request("create", { accessToken })).status, 503);
    invalidKeyLength = false;
    keyAvailable = false;
    assert.equal((await request("resolve", { sessionReference: reference })).status, 503);
    keyAvailable = true;
    const beforeTamper = await table.getEntity<any>(partition, rowKey);
    await table.updateEntity({ partitionKey: partition, rowKey, keyVersion: "v2" }, "Merge", { etag: beforeTamper.etag });
    assert.equal((await request("resolve", { sessionReference: reference })).status, 503);
    await table.updateEntity({ partitionKey: partition, rowKey, keyVersion: "v1", expiresAtMs: stored.expiresAtMs + 1000 }, "Merge");
    assert.equal((await request("resolve", { sessionReference: reference })).status, 403);
    await table.updateEntity({ partitionKey: partition, rowKey, expiresAtMs: stored.expiresAtMs }, "Merge");
    await table.updateEntity({ partitionKey: partition, rowKey, tag: randomBytes(16).toString("base64url") }, "Merge");
    assert.equal((await request("resolve", { sessionReference: reference })).status, 403);
    await table.updateEntity({ partitionKey: partition, rowKey, tag: stored.tag, schemaVersion: 2 }, "Merge");
    assert.equal((await request("resolve", { sessionReference: reference })).status, 403);
    await table.updateEntity({ partitionKey: partition, rowKey, schemaVersion: 1 }, "Merge");
    const nextKey = randomBytes(32);
    retainedKeys.set("v2", nextKey);
    currentKeyVersion = "v2";
    const rotatedCreated = await request("create", { accessToken });
    assert.equal(rotatedCreated.status, 200);
    const rotatedReference = rotatedCreated.body.sessionReference;
    const rotatedRowKey = createHash("sha256").update(rotatedReference).digest("hex");
    assert.equal((await table.getEntity<any>(partition, rotatedRowKey)).keyVersion, "v2");
    assert.equal((await table.getEntity<any>(partition, rowKey)).keyVersion, "v1");
    for (const sessionReference of [reference, rotatedReference]) {
      const response = await request("resolve", { sessionReference });
      assert.equal(response.status, 200);
      assert.equal(response.body.accessToken, accessToken);
    }
    retainedKeys.delete("v1");
    const beforeMissingKey = await table.getEntity<any>(partition, rowKey);
    const missingOldKey = await request("resolve", { sessionReference: reference });
    assert.equal(missingOldKey.status, 503);
    assert.deepEqual(missingOldKey.body, { ok: false, error: "Local token custody unavailable" });
    assert.equal((await table.getEntity<any>(partition, rowKey)).etag, beforeMissingKey.etag);
    assert.equal((await request("resolve", { sessionReference: rotatedReference })).status, 200);
    retainedKeys.set("v1", key);
    assert.equal((await request("resolve", { sessionReference: reference })).status, 200);
    retainedKeys.delete("v2");
    assert.equal((await request("resolve", { sessionReference: rotatedReference })).status, 503);
    assert.equal((await request("resolve", { sessionReference: reference })).status, 200);
    retainedKeys.set("v2", nextKey);
    assert.equal((await request("resolve", { sessionReference: rotatedReference })).status, 200);
    console.log("PASS local key version rotation: new v2 sessions, retained v1 resolution, missing versions fail closed, restoration recovers resolution");
    const short = await request("create", {
      accessToken: await token({ exp: Math.floor(originalNow() / 1000) + 5 })
    });
    assert.equal(short.status, 200);
    Date.now = () => originalNow() + 6000;
    assert.equal((await request("resolve", { sessionReference: short.body.sessionReference })).status, 403);
    Date.now = originalNow;
    directoryUnavailable = true;
    assert.equal((await request("create", { accessToken })).status, 503);
    assert.equal((await request("resolve", { sessionReference: reference })).status, 503);
    directoryUnavailable = false;
    await staffEvent("local-staff", "staff.deactivated", { reason: "local-test" });
    assert.equal((await request("create", { accessToken })).status, 403);
    assert.equal((await request("resolve", { sessionReference: reference })).status, 403);
    // Possession + server authentication can revoke even after staff deactivation.
    assert.equal((await request("revoke", { sessionReference: reference })).status, 200);
    assert.equal((await request("resolve", { sessionReference: reference })).status, 403);
    assert.equal((await request("revoke", { sessionReference: reference })).status, 200);
    assert.equal((await table.getEntity<any>(partition, rowKey)).ciphertext, "");
    await staffEvent("duplicate", "staff.created", {
      displayName: "Ambiguous fixture", status: "active", entraTenantId: tenantId, entraObjectId: objectId
    });
    assert.equal((await request("create", { accessToken })).status, 403);

    let providerCalls = 0;
    const forbidden: LocalCustodyProvider = async () => { providerCalls++; throw new Error("Must not run"); };
    for (const action of ["create", "resolve", "revoke"] as const) {
      for (const env of [
        { ...environment, NODE_ENV: "production" },
        { ...environment, FEATURE_HOPE_DASHBOARD_TOKEN_CUSTODY: "false" },
        { ...environment, HOPE_LOCAL_CUSTODY_TABLE_ENDPOINT: "https://not-loopback.invalid/devstoreaccount1" }
      ]) assert.equal((await request(action, action === "create" ? { accessToken } :
        { sessionReference: reference }, {}, env, forbidden)).status, 503);
    }
    assert.equal(providerCalls, 0);
    process.env.NODE_ENV = "production";
    assert.equal((await request("resolve", { sessionReference: reference }, {}, environment, forbidden)).status, 503);
    process.env.NODE_ENV = "development";
    assert.equal((await request("resolve", { sessionReference: reference }, {}, environment, forbidden)).status, 503);
    process.env.NODE_ENV = "test";
    assert.equal(providerCalls, 0);
    assert.equal(externalCalls, 0);
    assert.deepEqual(logCalls, []);
    console.log("PASS local dashboard custody: encrypted Table create/resolve/revoke, CAS, expiry, identity, input/key failures, server-only and production guards");
  } finally {
    Date.now = originalNow;
    for (const name of Object.keys(process.env)) {
      if (!(name in originalEnvironment)) delete process.env[name];
    }
    Object.assign(process.env, originalEnvironment);
    globalThis.fetch = originalFetch;
    const exited = new Promise<void>(resolve => emulator.once("exit", () => resolve()));
    if (emulator.exitCode === null) { emulator.kill(); await exited; }
    rmSync(location, { recursive: true, force: true });
  }
}

run().catch(error => {
  console.error("FAIL local dashboard custody:", error?.name ?? "Error",
    String(error?.stack ?? "").split("\n").find((line: string) => line.trim().startsWith("at ")) ?? "");
  process.exitCode = 1;
});
