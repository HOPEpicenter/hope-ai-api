import * as assert from "node:assert/strict";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import {
  APPROVED_ACS_ARCHIVES,
  APPROVED_ACS_CANONICALIZATION_VERSION,
  APPROVED_ACS_CANONICAL_MANIFEST_SHA256,
  APPROVED_ACS_PACKAGE_ID
} from "../../src/domain/communityIntelligence/acsApprovedPackage";
import {
  createGeographicSnapshotCandidate,
  INDICATOR_DEFINITIONS,
  TABLE_IDS,
  type GeographicSnapshotCandidate
} from "../../src/domain/communityIntelligence/contracts";
import { ACS_RELEASE, GEOGRAPHIES, type GeographyId } from "../../src/domain/communityIntelligence/geography";
import type { AcceptedSourcePackage } from "../../src/repositories/communityIntelligencePackageLifecycleRepository";
import {
  createGeographicCommunityIntelligenceHttpHandler,
  type GeographicCommunityIntelligenceHttpContext
} from "../../src/functions/_shared/geographicCommunityIntelligenceHttp";
import {
  createGeographicProfileVerificationConfiguration
} from "../../src/functions/communityIntelligenceGeographicProfile";
import type { ReadGeographicProfileDependencies } from "../../src/services/communityIntelligence/readGeographicProfile";

// Local synthetic signing and directory fixtures only. No credentials,
// network, environment configuration, storage or live staff data.
const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_TENANT = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLIENT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const EXISTING_CLIENT = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const AUDIENCE = "api://synthetic-community-intelligence-http";
let accessToken: string;
let resolver: JWTVerifyGetKey;
type TokenOverrides = Readonly<{
  tenant?: string | null;
  issuer?: string | null;
  audience?: string | null;
  client?: string | null;
  scopes?: string | null;
}>;
let makeAccessToken: (overrides?: TokenOverrides) => Promise<string>;

function candidate(geoId: GeographyId, evidenceKind: "acs_archive_candidate" | "synthetic_fixture" = "acs_archive_candidate") {
  const manifest = {
    schemaVersion: 1,
    packageId: APPROVED_ACS_PACKAGE_ID,
    evidenceKind,
    ...ACS_RELEASE,
    retrievedDate: "2026-12-17",
    expectedGeoIds: GEOGRAPHIES.map(geography => geography.geoId),
    archives: TABLE_IDS.map(tableId => APPROVED_ACS_ARCHIVES.find(archive => archive.tableId === tableId)!)
  };
  return createGeographicSnapshotCandidate(manifest, {
    geoId,
    indicators: INDICATOR_DEFINITIONS.map(definition => ({
      id: definition.id,
      status: "unavailable",
      estimate: null,
      countMoe: null,
      share: null,
      reason: "Synthetic read-boundary fixture"
    }))
  });
}

function acceptedPackage(snapshots: readonly GeographicSnapshotCandidate[]): AcceptedSourcePackage {
  return Object.freeze({
    recordType: "accepted-source-package",
    schemaVersion: 1,
    packageId: APPROVED_ACS_PACKAGE_ID,
    manifestSchemaVersion: 1,
    canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
    manifestSha256: APPROVED_ACS_CANONICAL_MANIFEST_SHA256,
    candidateReferences: Object.freeze(snapshots.map(snapshot => Object.freeze({
      geoId: snapshot.geography.geoId,
      snapshotKey: snapshot.snapshotKey
    }))),
    acceptanceRevision: 1,
    acceptedByStaffId: "fictional-pastor",
    acceptedAtUtc: "2026-12-18T19:00:00.000Z"
  });
}

async function initialize() {
  const keys = await generateKeyPair("RS256");
  const jwk = await exportJWK(keys.publicKey);
  jwk.kid = "fictional-community-key"; jwk.alg = "RS256";
  const keySet = createLocalJWKSet({ keys: [jwk] });
  resolver = (header, token) => keySet(header, token);
  makeAccessToken = async (overrides = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const token = new SignJWT({
      ver: "2.0",
      tid: overrides.tenant === null ? undefined : overrides.tenant ?? TENANT,
      oid: OBJECT,
      azp: overrides.client === null ? undefined : overrides.client ?? CLIENT,
      scp: overrides.scopes === null ? undefined : overrides.scopes ?? "staff.access",
      role: "Pastor"
    })
      .setProtectedHeader({ alg: "RS256", kid: "fictional-community-key" })
      .setIssuedAt(now)
      .setExpirationTime(now + 3600);
    const issuer = overrides.issuer === null
      ? undefined
      : overrides.issuer ?? `https://login.microsoftonline.com/${TENANT}/v2.0`;
    const audience = overrides.audience === null
      ? undefined
      : overrides.audience ?? AUDIENCE;
    if (issuer) token.setIssuer(issuer);
    if (audience) token.setAudience(audience);
    return token.sign(keys.privateKey);
  };
  accessToken = await makeAccessToken();
}
type Request = Parameters<ReturnType<typeof createGeographicCommunityIntelligenceHttpHandler>>[1];

function setup() {
  const staff: CanonicalStaffIdentity = {
    staffId: "fictional-pastor", displayName: "Fictional Pastor", roleLabel: "Pastor", status: "active",
    createdAt: null, updatedAt: null, lastEventId: null, entraTenantId: TENANT,
    entraObjectId: OBJECT, email: null, phone: null, ministryAreaId: null
  };
  const state: {
    staff: CanonicalStaffIdentity[];
    directoryReads: number;
    keyReads: number;
    packageReads: number;
    snapshotReads: number;
    accepted: AcceptedSourcePackage | null;
    snapshots: Map<string, GeographicSnapshotCandidate>;
  } = {
    staff: [staff],
    directoryReads: 0,
    keyReads: 0,
    packageReads: 0,
    snapshotReads: 0,
    accepted: null,
    snapshots: new Map()
  };
  const verification = createGeographicProfileVerificationConfiguration({
    HOPE_ENTRA_TENANT_ID: TENANT,
    HOPE_ENTRA_API_AUDIENCE: AUDIENCE,
    HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS: EXISTING_CLIENT,
    HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_CLIENT_APP_ID: CLIENT,
    HOPE_ENTRA_REQUIRED_SCOPES: "staff.access"
  });
  assert.ok(verification);
  const dependencies: ReadGeographicProfileDependencies = {
    verification,
    authorization: {
      resolveSigningKey: (header, token) => { state.keyReads++; return resolver(header, token); },
      readStaffDirectory: async () => { state.directoryReads++; return state.staff; }
    },
    readActiveAcceptedPackage: async () => {
      state.packageReads++;
      return state.accepted;
    },
    readSnapshot: async snapshotKey => {
      state.snapshotReads++;
      return state.snapshots.get(snapshotKey) ?? null;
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
      assert.equal(f.state.directoryReads + f.state.keyReads + f.state.packageReads + f.state.snapshotReads, 0);
    }
  });
  await check("malformed feature configuration fails closed without reads", async () => {
    for (const flag of [null, true, false, 1, "1", "yes", "true,false", {}]) {
      const f = setup();
      const response = await f.send(flag);
      assert.equal(response.status, 503);
      assert.equal(f.state.directoryReads + f.state.keyReads + f.state.packageReads + f.state.snapshotReads, 0);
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
    assert.equal(f.state.directoryReads + f.state.keyReads + f.state.packageReads + f.state.snapshotReads, 0);
  });
  await check("missing injected dependencies unavailable", async () => {
    const f = setup();
    assert.equal((await f.send("true", f.request, false)).status, 503);
    assert.equal(f.state.directoryReads + f.state.keyReads + f.state.packageReads + f.state.snapshotReads, 0);
  });
  await check("geographic route permits the dedicated client without expanding shared clients", async () => {
    const f = setup();
    assert.deepEqual(f.dependencies.verification.allowedClientApplicationIds,
      [EXISTING_CLIENT, CLIENT]);
    const existingClientToken = await makeAccessToken({ client: EXISTING_CLIENT });
    const response = await f.send("true", {
      ...f.request,
      headers: { authorization: `Bearer ${existingClientToken}` }
    });
    assert.equal(response.status, 200);
  });
  await check("tenant, issuer, audience, client, and delegated scope are required", async () => {
    const invalidTokens: Array<Readonly<{ name: string; overrides: TokenOverrides }>> = [
      { name: "wrong tenant", overrides: { tenant: OTHER_TENANT } },
      { name: "missing tenant", overrides: { tenant: null } },
      { name: "wrong issuer", overrides: { issuer: "https://issuer.invalid/tenant/v2.0" } },
      { name: "missing issuer", overrides: { issuer: null } },
      { name: "wrong audience", overrides: { audience: "api://another-resource" } },
      { name: "missing audience", overrides: { audience: null } },
      { name: "unauthorized client", overrides: { client: OTHER_TENANT } },
      { name: "missing client", overrides: { client: null } },
      { name: "wrong scope", overrides: { scopes: "profile.read" } },
      { name: "missing scope", overrides: { scopes: null } }
    ];
    for (const invalid of invalidTokens) {
      const f = setup();
      const token = await makeAccessToken(invalid.overrides);
      const response = await f.send("true", {
        ...f.request,
        headers: { authorization: `Bearer ${token}` }
      });
      assert.equal(response.status, 403, invalid.name);
      assert.equal(f.state.directoryReads, 0, invalid.name);
      assert.equal(f.state.packageReads + f.state.snapshotReads, 0, invalid.name);
    }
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
      assert.equal(f.state.packageReads + f.state.snapshotReads, 0);
    }
  });
  await check("ambiguous canonical Staff identity is denied before profile reads", async () => {
    const f = setup();
    f.state.staff.push({ ...f.state.staff[0], staffId: "fictional-second-pastor" });
    const response = await f.send("true");
    assert.equal(response.status, 403);
    assert.equal(f.state.packageReads + f.state.snapshotReads, 0);
  });
  await check("active Pastor with no selected package receives no snapshot", async () => {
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
    assert.equal(f.state.packageReads, 3);
    assert.equal(f.state.snapshotReads, 0);
    f.state.staff[0].status = "inactive";
    assert.equal((await f.send("true")).status, 403);
    assert.equal(f.state.directoryReads, 4);
    assert.equal(f.state.packageReads, 3);
  });
  await check("selected active package serves only the exact requested approved geography", async () => {
    const f = setup();
    const snapshots = GEOGRAPHIES.map(geography => candidate(geography.geoId));
    f.state.accepted = acceptedPackage(snapshots);
    for (const snapshot of snapshots) f.state.snapshots.set(snapshot.snapshotKey, snapshot);
    for (const snapshot of snapshots) {
      const response = await f.send("true", {
        ...f.request,
        params: { geoId: snapshot.geography.geoId }
      });
      assert.equal(response.status, 200);
      assert.ok(response.body && typeof response.body === "object");
      const profile = (response.body as { profile: { selectionStatus: string; snapshot: {
        availability: string; snapshotKey: string; sourcePackage: { manifestSha256: string };
      } } }).profile;
      assert.equal(profile.selectionStatus, "available");
      assert.equal(profile.snapshot.availability, "accepted_active");
      assert.equal(profile.snapshot.snapshotKey, snapshot.snapshotKey);
      assert.equal(profile.snapshot.sourcePackage.manifestSha256, APPROVED_ACS_CANONICAL_MANIFEST_SHA256);
      assert.doesNotMatch(JSON.stringify(profile), /candidate_review_only|publicationStatus|acceptedByStaffId/);
    }
    assert.equal(f.state.packageReads, 3);
    assert.equal(f.state.snapshotReads, 3);
  });
  await check("unapproved digest, mismatched reference, synthetic and missing snapshots fail closed", async () => {
    const snapshots = GEOGRAPHIES.map(geography => candidate(geography.geoId));
    const f = setup();
    f.state.accepted = {
      ...acceptedPackage(snapshots),
      manifestSha256: "a".repeat(64)
    };
    for (const snapshot of snapshots) f.state.snapshots.set(snapshot.snapshotKey, snapshot);
    assert.equal((await f.send("true")).status, 503);
    assert.equal(f.state.snapshotReads, 0);

    f.state.accepted = {
      ...acceptedPackage(snapshots),
      manifestSchemaVersion: 2
    };
    assert.equal((await f.send("true")).status, 503);
    f.state.accepted = {
      ...acceptedPackage(snapshots),
      canonicalizationVersion: "HOPE-ACS-SOURCE-MANIFEST-V2"
    };
    assert.equal((await f.send("true")).status, 503);

    f.state.accepted = acceptedPackage(snapshots);
    const packageWithMismatchedReference = acceptedPackage(snapshots);
    f.state.accepted = {
      ...packageWithMismatchedReference,
      candidateReferences: Object.freeze([
        Object.freeze({
          geoId: snapshots[0].geography.geoId,
          snapshotKey: snapshots[1].snapshotKey
        }),
        ...snapshots.slice(1).map(snapshot => Object.freeze({
          geoId: snapshot.geography.geoId,
          snapshotKey: snapshot.snapshotKey
        }))
      ])
    };
    assert.equal((await f.send("true", { ...f.request, params: { geoId: snapshots[0].geography.geoId } })).status, 503);

    const synthetic = GEOGRAPHIES.map(geography => candidate(geography.geoId, "synthetic_fixture"));
    f.state.accepted = acceptedPackage(synthetic);
    for (const snapshot of synthetic) f.state.snapshots.set(snapshot.snapshotKey, snapshot);
    assert.equal((await f.send("true")).status, 503);

    f.state.accepted = acceptedPackage(snapshots);
    f.state.snapshots.clear();
    assert.equal((await f.send("true")).status, 503);

    f.state.accepted = acceptedPackage(snapshots);
    const referenced = snapshots[0];
    f.state.snapshots.set(referenced.snapshotKey, {
      ...referenced,
      snapshotKey: "sha256:" + "f".repeat(64)
    });
    assert.equal((await f.send("true")).status, 503);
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
    assert.equal(f.state.packageReads, 0);
  });
  await check("authorization provider failure remains denied without leaking internal errors", async () => {
    const f = setup();
    f.dependencies.authorization.readStaffDirectory = async () => { throw new Error("fictional internal failure"); };
    const response = await f.send("true");
    assert.equal(response.status, 403);
    assert.deepEqual(response.body, { ok: false, error: "unauthorized" });
    assert.doesNotMatch(JSON.stringify(response.body), /fictional internal failure/);
    assert.equal(f.state.packageReads + f.state.snapshotReads, 0);
  });
  console.log("HOPE_01T_PROTECTED_READ_BOUNDARY_CASES=" + cases);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
