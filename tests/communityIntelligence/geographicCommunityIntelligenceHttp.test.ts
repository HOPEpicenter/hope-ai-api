import * as assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { GEOGRAPHIES } from "../../src/domain/communityIntelligence/geography";
import {
  createGeographicCommunityIntelligenceHttpHandler,
  type GeographicCommunityIntelligenceHttpContext
} from "../../src/functions/_shared/geographicCommunityIntelligenceHttp";
import type { ReadGeographicProfileDependencies } from "../../src/services/communityIntelligence/readGeographicProfile";

// Local synthetic signing and directory fixtures only. No credentials,
// network, environment configuration, storage or live staff data.
const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLIENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AUDIENCE = "api://synthetic-community-intelligence-http";
let accessToken: string;
let resolver: JWTVerifyGetKey;

async function initialize() {
  const keys = await generateKeyPair("RS256");
  const jwk = await exportJWK(keys.publicKey);
  jwk.kid = "fictional-community-key"; jwk.alg = "RS256";
  const keySet = createLocalJWKSet({ keys: [jwk] });
  resolver = (header, token) => keySet(header, token);
  const now = Math.floor(Date.now() / 1000);
  accessToken = await new SignJWT({ ver: "2.0", tid: TENANT, oid: OBJECT, azp: CLIENT,
    scp: "staff.access", role: "Pastor" })
    .setProtectedHeader({ alg: "RS256", kid: "fictional-community-key" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(AUDIENCE).setIssuedAt(now).setExpirationTime(now + 3600).sign(keys.privateKey);
}
type Request = Parameters<ReturnType<typeof createGeographicCommunityIntelligenceHttpHandler>>[1];

function setup() {
  const staff: CanonicalStaffIdentity = {
    staffId: "fictional-pastor", displayName: "Fictional Pastor", roleLabel: "Pastor", status: "active",
    createdAt: null, updatedAt: null, lastEventId: null, entraTenantId: TENANT,
    entraObjectId: OBJECT, email: null, phone: null, ministryAreaId: null
  };
  const state = { staff: [staff], directoryReads: 0, keyReads: 0 };
  const dependencies: ReadGeographicProfileDependencies = {
    verification: { tenantId: TENANT, audience: AUDIENCE,
      requiredPermissions: { scopes: ["staff.access"] }, allowedClientApplicationIds: [CLIENT] },
    authorization: {
      resolveSigningKey: (header, token) => { state.keyReads++; return resolver(header, token); },
      readStaffDirectory: async () => { state.directoryReads++; return state.staff; }
    }
  };
  const request: Request = { method: "GET", headers: { authorization: `Bearer ${accessToken}` },
    params: { geoId: GEOGRAPHIES[0].geoId } };
  async function send(feature: unknown, req: Request = request, withDependencies = true) {
    const context: GeographicCommunityIntelligenceHttpContext = {};
    await createGeographicCommunityIntelligenceHttpHandler({
      feature, dependencies: withDependencies ? dependencies : undefined
    })(context, req);
    assert.ok(context.res);
    assert.equal(context.res.headers["cache-control"], "no-store");
    assert.equal(context.res.headers["x-content-type-options"], "nosniff");
    return context.res;
  }
  return { state, dependencies, request, send };
}
let cases = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn(); cases++; console.log("PASS " + name);
}
async function main() {
  await initialize();
  await check("default-off feature returns not found without authorization or data reads", async () => {
    for (const flag of [undefined, "", "  ", "false", " FALSE "]) {
      const f = setup();
      const response = await f.send(flag);
      assert.equal(response.status, 404);
      assert.deepEqual(response.body, { ok: false, error: "not_found" });
      assert.equal(f.state.directoryReads + f.state.keyReads, 0);
    }
  });
  await check("malformed feature configuration fails closed without reads", async () => {
    for (const flag of [null, true, false, 1, "1", "yes", "true,false", {}]) {
      const f = setup();
      const response = await f.send(flag);
      assert.equal(response.status, 503);
      assert.equal(f.state.directoryReads + f.state.keyReads, 0);
    }
  });
  await check("GET-only and existing unambiguous bounded bearer parsing", async () => {
    const f = setup();
    for (const method of ["POST", "PUT", "DELETE", "get", undefined]) {
      assert.equal((await f.send("true", { ...f.request, method })).status, 405);
    }
    for (const headers of [
      {}, { authorization: "" }, { authorization: "Bearer invalid" },
      { authorization: `Bearer ${"a".repeat(16401)}.b.c` },
      { authorization: `Bearer ${accessToken}, Bearer ${accessToken}` },
      { authorization: `Bearer ${accessToken}`, Authorization: `Bearer ${accessToken}` }
    ]) {
      assert.equal((await f.send("true", { ...f.request, headers })).status, 401);
    }
    assert.equal((await f.send("true", { ...f.request, rawHeaders: [
      "authorization", `Bearer ${accessToken}`, "Authorization", `Bearer ${accessToken}`
    ] })).status, 401);
    assert.equal(f.state.directoryReads + f.state.keyReads, 0);
  });
  await check("missing injected dependencies unavailable", async () => {
    const f = setup();
    assert.equal((await f.send("true", f.request, false)).status, 503);
    assert.equal(f.state.directoryReads + f.state.keyReads, 0);
  });
  await check("invalid, inactive, unlinked, and non-Pastor identity denied", async () => {
    for (const actor of [
      { role: "Pastor", status: "active", token: "a.b.c", linked: true },
      { role: "Pastor", status: "inactive", token: accessToken, linked: true },
      { role: "Pastor", status: "active", token: accessToken, linked: false },
      { role: "Administrator", status: "active", token: accessToken, linked: true },
      { role: "Ministry Leader", status: "active", token: accessToken, linked: true },
      { role: "Staff", status: "active", token: accessToken, linked: true }
    ] as const) {
      const f = setup();
      f.state.staff[0].roleLabel = actor.role;
      f.state.staff[0].status = actor.status;
      if (!actor.linked) f.state.staff[0].entraObjectId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
      const response = await f.send("true", { ...f.request,
        headers: { authorization: `Bearer ${actor.token}`, "x-role": "Pastor" } });
      assert.equal(response.status, 403);
      assert.deepEqual(response.body, { ok: false, error: "unauthorized" });
    }
  });
  await check("fresh Pastor identity resolves each exact geography but never serves a snapshot", async () => {
    const f = setup();
    for (const geography of GEOGRAPHIES) {
      const response = await f.send(" TRUE ", { ...f.request, params: { geoId: geography.geoId } });
      assert.equal(response.status, 200);
      assert.deepEqual(response.body, { ok: true, profile: {
        selectionStatus: "unavailable", geography, snapshot: null, reason: "NO_ACCEPTED_SNAPSHOT"
      } });
      const serialized = JSON.stringify(response.body);
      assert.doesNotMatch(serialized, /fictional-pastor|Fictional Pastor|Bearer|sourceVersionKey|indicators|simulatedSelection/);
      assert.equal(serialized.includes(accessToken), false);
    }
    assert.equal(f.state.directoryReads, 3);
    f.state.staff[0].status = "inactive";
    assert.equal((await f.send("true")).status, 403);
    assert.equal(f.state.directoryReads, 4);
  });
  await check("exact selection validation happens after authorization; no ZIP coercion or fallback", async () => {
    const f = setup();
    for (const geoId of [null, undefined, "", 7601, { geoId: GEOGRAPHIES[0].geoId, accepted: true }]) {
      assert.equal((await f.send("true", { ...f.request, params: { geoId } })).status, 400);
    }
    for (const geoId of ["07601", "1600000us3428680", " 1600000US3428680", "8600000US07601"]) {
      assert.equal((await f.send("true", { ...f.request, params: { geoId } })).status, 404);
    }
    f.state.staff[0].status = "inactive";
    assert.equal((await f.send("true", { ...f.request, params: { geoId: 7601 } })).status, 403);
  });
  await check("authorization provider failure remains denied without leaking internal errors", async () => {
    const f = setup();
    f.dependencies.authorization.readStaffDirectory = async () => { throw new Error("fictional internal failure"); };
    const response = await f.send("true");
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { ok: false, error: "unauthorized" });
    assert.doesNotMatch(JSON.stringify(response.body), /fictional internal failure/);
  });
  console.log("HOPE_01T_PROTECTED_READ_BOUNDARY_CASES=" + cases);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
