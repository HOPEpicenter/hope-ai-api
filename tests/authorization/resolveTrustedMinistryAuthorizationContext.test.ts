import assert from "node:assert/strict";
import { requireAuthenticatedMinistryActor } from "../../src/functions/_shared/authenticatedMinistryActor";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWTVerifyGetKey
} from "jose";
import type { CanonicalMinistryArea } from "../../src/domain/ministryAreas/projectMinistryAreas";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import { resolveTrustedMinistryAuthorizationContext } from "../../src/services/authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../../src/services/authorization/verifyEntraStaffAccessToken";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OTHER_OBJECT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const AUDIENCE = "api://hope-context-test";
const CLIENT = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const OTHER_CLIENT = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;

function configuration(): EntraStaffTokenVerificationConfiguration {
  return {
    tenantId: TENANT,
    audience: AUDIENCE,
    requiredPermissions: {
      scopes: ["staff.access"],
      roles: ["Synthetic.Application"]
    },
    allowedClientApplicationIds: [CLIENT]
  };
}

function staff(
  changes: Partial<CanonicalStaffIdentity> = {}
): CanonicalStaffIdentity {
  return {
    staffId: "synthetic-staff-1",
    displayName: "Synthetic Staff",
    roleLabel: "Staff",
    status: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    lastEventId: "synthetic-event-1",
    entraTenantId: TENANT,
    entraObjectId: OBJECT,
    email: "synthetic@example.invalid",
    phone: null,
    ministryAreaId: "synthetic-area-1",
    ...changes
  };
}

async function run(): Promise<void> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  jwk.kid = "context-test-key";
  jwk.alg = "RS256";
  jwk.use = "sig";

  const keySet = createLocalJWKSet({ keys: [jwk] });
  const resolveSigningKey: JWTVerifyGetKey =
    (header, token) => keySet(header, token);

  const now = Math.floor(Date.now() / 1000);

  async function token(options: {
    objectId?: string;
    audience?: string;
    expiresAt?: number;
    roles?: string[];
    clientId?: string;
    scope?: string | null;
  } = {}): Promise<string> {
    return new SignJWT({
      ver: "2.0",
      tid: TENANT,
      oid: options.objectId ?? OBJECT,
      azp: options.clientId ?? CLIENT,
      ...(options.scope === null ? {} : { scp: options.scope ?? "staff.access" }),
      ...(options.roles ? { roles: options.roles } : {})
    })
      .setProtectedHeader({ alg: "RS256", kid: "context-test-key" })
      .setIssuer(ISSUER)
      .setAudience(options.audience ?? AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(options.expiresAt ?? now + 3600)
      .sign(privateKey);
  }

  const valid = await token();

  async function resolve(
    accessToken: string,
    records: CanonicalStaffIdentity[],
    areas: CanonicalMinistryArea[] = []
  ) {
    let reads = 0;
    const result = await resolveTrustedMinistryAuthorizationContext(
      accessToken,
      configuration(),
      {
        resolveSigningKey,
        readMinistryAreas: async () => areas,
        readStaffDirectory: async () => {
          reads++;
          return records;
        }
      }
    );
    return { result, reads };
  }

  for (const [label, expectedRole] of [
    ["Pastor", "pastor"],
    ["Ministry Leader", "ministry_leader"],
    ["Staff", "staff"],
    ["Care Team Staff", "staff"]
  ] as const) {
    const { result, reads } = await resolve(
      valid,
      [staff({ roleLabel: label })]
    );

    assert.deepEqual(result, {
      verifiedStaffId: "synthetic-staff-1",
      role: expectedRole,
      active: true,
      ledMinistryAreaIds: [],
      assignedVisitorIds: []
    });
    assert.equal(reads, 1, `${label}: exactly one directory read`);
  }

  for (const label of [
    "Administrator",
    "Admin",
    "system_administrator",
    "Youth Leader",
    "",
    "Pastor, Administrator"
  ]) {
    await assert.rejects(
      () => resolve(valid, [staff({ roleLabel: label })]),
      /not authorized/,
      `Unsupported role: ${label}`
    );
  }

  for (const staffId of [
    "",
    " ",
    " synthetic-staff-1",
    "synthetic-staff-1 "
  ]) {
    await assert.rejects(
      () => resolve(valid, [staff({ staffId })]),
      /exactly one canonical staff identity/,
      `Malformed canonical staff ID: ${JSON.stringify(staffId)}`
    );
  }
  for (const status of ["inactive", "pending"] as const) {
    await assert.rejects(
      () => resolve(valid, [staff({ status })]),
      /not active/,
      `Inactive status: ${status}`
    );
  }

  await assert.rejects(
    () => resolve(valid, []),
    /exactly one canonical staff identity/
  );

  await assert.rejects(
    () => resolve(valid, [
      staff({ staffId: "synthetic-one" }),
      staff({ staffId: "synthetic-two" })
    ]),
    /exactly one canonical staff identity/
  );

  await assert.rejects(
    () => resolve(valid, [
      staff(),
      staff({ entraObjectId: OTHER_OBJECT })
        ]),
    /Canonical staff ID is not unique/
  );

  const adminClaim = await token({
    roles: ["Global Administrator", "Pastor"]
  });

  const adminResult = await resolve(
    adminClaim,
    [staff({ roleLabel: "Staff" })]
  );

  assert.equal(adminResult.result.role, "staff");
  assert.deepEqual(adminResult.result.assignedVisitorIds, []);
  assert.deepEqual(adminResult.result.ledMinistryAreaIds, []);

  let invalidTokenDirectoryReads = 0;

  for (const invalid of [
    "not-a-token",
    await token({ audience: "api://wrong-audience" }),
    await token({ expiresAt: now - 60 }),
    await token({ clientId: OTHER_CLIENT }),
    await token({ scope: null, roles: ["Synthetic.Application"] }),
    await token({ scope: "unrelated.scope", roles: ["Synthetic.Application"] })
  ]) {
    await assert.rejects(
      () =>
        resolveTrustedMinistryAuthorizationContext(
          invalid,
          configuration(),
          {
            resolveSigningKey,
            readStaffDirectory: async () => {
              invalidTokenDirectoryReads++;
              return [staff()];
            }
          }
        )
    );
  }

  assert.equal(
    invalidTokenDirectoryReads,
    0,
    "Rejected tokens must never trigger directory access"
  );

  for (const invalidConfiguration of [
    { ...configuration(), allowedClientApplicationIds: undefined },
    { ...configuration(), allowedClientApplicationIds: [] },
    { ...configuration(), requiredPermissions: { roles: ["Synthetic.Application"] } }
  ]) {
    await assert.rejects(
      () => resolveTrustedMinistryAuthorizationContext(valid, invalidConfiguration, {
        resolveSigningKey,
        readStaffDirectory: async () => {
          throw new Error("Directory must not be read with invalid configuration");
        }
      }),
      /Delegated ministry identity configuration is required/
    );
  }

  function area(id: string, changes: Partial<CanonicalMinistryArea> = {}): CanonicalMinistryArea {
    return {
      ministryAreaId: id, displayName: "Synthetic Area", status: "active",
      leaderStaffId: "synthetic-staff-1", leaderStaffIds: ["synthetic-staff-1"],
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      lastEventId: "synthetic-area-event", ...changes
    };
  }
  const areas = [
    area("led-area"),
    area("inactive-area", { status: "inactive" }),
    area("other-area", { leaderStaffId: "other-staff", leaderStaffIds: ["other-staff"] }),
    area("ambiguous-area"), area("ambiguous-area")
  ];
  const leader = await resolve(valid, [staff({ roleLabel: "Ministry Leader" })], areas);
  assert.deepEqual(leader.result.ledMinistryAreaIds, ["led-area"]);
  for (const roleLabel of ["Pastor", "Care Team Staff"]) {
    const result = await resolve(valid, [staff({ roleLabel })], areas);
    assert.deepEqual(result.result.ledMinistryAreaIds, []);
  }
  await assert.rejects(() => resolveTrustedMinistryAuthorizationContext(valid, configuration(), {
    resolveSigningKey,
    readStaffDirectory: async () => [staff({ roleLabel: "Ministry Leader" })],
    readMinistryAreas: async () => { throw new Error("synthetic area read unavailable"); }
  }), /synthetic area read unavailable/);

  // Real signed synthetic token exercises the shared HTTP parser and
  // the existing cryptographic/canonical identity resolver together.
  const previousApiKey = process.env.HOPE_API_KEY;
  process.env.HOPE_API_KEY = "synthetic-ministry-api-key";
  try {
    let reads: number = 0;
    const dependencies = {
      resolveSigningKey,
      readStaffDirectory: async () => {
        reads++;
        return [staff({ roleLabel: "Care Team Staff" })];
      }
    };
    const headers = {
      "x-api-key": "synthetic-ministry-api-key",
      authorization: `Bearer ${valid}`
    };
    const accepted = await requireAuthenticatedMinistryActor(
      { headers, body: { role: "pastor" }, query: { role: "pastor" } },
      configuration(), dependencies
    );
    assert.deepEqual(accepted, {
      ok: true,
      actor: {
        verifiedStaffId: "synthetic-staff-1", role: "staff", active: true,
        ledMinistryAreaIds: [], assignedVisitorIds: []
      }
    });
    assert.equal(reads, 1);
    const matching = await requireAuthenticatedMinistryActor(
      { headers: { ...headers, "x-hope-staff-actor-id": "synthetic-staff-1" } },
      configuration(), dependencies
    );
    assert.equal(matching.ok, true);

    for (const request of [
      { headers: { "x-hope-staff-actor-id": "synthetic-staff-1",
          "x-api-key": headers["x-api-key"] } },
      { headers: { ...headers, "x-api-key": "wrong" } },
      { headers: { ...headers, authorization: "Basic abc" } },
      { headers: { ...headers, authorization: `Bearer ${valid}, Bearer ${valid}` } },
      { headers, rawHeaders: ["Authorization", headers.authorization,
          "authorization", headers.authorization] },
      { headers, rawHeaders: ["Authorization", "Bearer wrong.token.value"] },
      { headers: { ...headers, "x-hope-staff-actor-id": ["synthetic-staff-1"] } },
      { headers: { ...headers, "x-hope-staff-actor-id": "" } },
      { headers: { ...headers, "x-hope-staff-actor-id": "synthetic-staff-1",
          "X-HOPE-STAFF-ACTOR-ID": "synthetic-staff-1" } }
    ]) {
      const before: number = reads;
      const result = await requireAuthenticatedMinistryActor(
        request, configuration(), dependencies
      );
      assert.equal(result.ok, false);
      assert.equal(reads, before, "Malformed requests must not read staff");
    }
    for (const extra of [
      { "x-hope-staff-actor-id": "other-staff" },
      { "x-hope-admin-actor-id": "other-admin" }
    ]) {
      assert.equal((await requireAuthenticatedMinistryActor(
        { headers: { ...headers, ...extra } }, configuration(), dependencies
      )).ok, false);
    }
    const adminHeaders = await requireAuthenticatedMinistryActor(
      { headers: { ...headers, "x-admin-api-key": "synthetic-admin",
          "x-hope-admin-actor-id": "synthetic-staff-1" } },
      configuration(), dependencies
    );
    assert.deepEqual(adminHeaders, accepted, "Admin headers never grant ministry authority");
    const wrongToken = await token({ clientId: OTHER_CLIENT });
    const before: number = reads;
    assert.equal((await requireAuthenticatedMinistryActor(
      { headers: { ...headers, authorization: `Bearer ${wrongToken}` } },
      configuration(), dependencies
    )).ok, false);
    assert.equal(reads, before);
    assert.equal((await requireAuthenticatedMinistryActor(
      { headers }, configuration(),
      { resolveSigningKey, readStaffDirectory: async () => [staff({ status: "inactive" })] }
    )).ok, false);
    assert.equal((await requireAuthenticatedMinistryActor(
      { headers }, configuration(),
      { resolveSigningKey, readStaffDirectory: async () => { throw new Error("synthetic storage failure"); } }
    )).ok, false);
  } finally {
    if (previousApiKey === undefined) delete process.env.HOPE_API_KEY;
    else process.env.HOPE_API_KEY = previousApiKey;
  }

  console.log("resolveTrustedMinistryAuthorizationContext.test.ts passed");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
