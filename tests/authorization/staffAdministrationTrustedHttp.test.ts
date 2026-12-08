import assert from "node:assert/strict";
import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWTVerifyGetKey
} from "jose";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";

const tenant = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const adminObject = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const staffObject = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const client = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const audience = "api://hope-staff-test";
const adminId = "synthetic-admin";

function identity(
  changes: Partial<CanonicalStaffIdentity> = {}
): CanonicalStaffIdentity {
  return {
    staffId: adminId,
    displayName: "Synthetic Administrator",
    roleLabel: "Administrator",
    status: "active",
    createdAt: null,
    updatedAt: null,
    lastEventId: null,
    entraTenantId: tenant,
    entraObjectId: adminObject,
    email: "private@example.invalid",
    phone: "private-phone",
    ministryAreaId: null,
    ...changes
  };
}

async function run(): Promise<void> {
  const settings: Record<string, string> = {
    HOPE_API_KEY: "synthetic-api-key",
    HOPE_ADMIN_API_KEY: "synthetic-admin-key",
    HOPE_ADMIN_STAFF_IDS: adminId,
    FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION: "true",
    FEATURE_ENTRA_ADMIN_AUTHORIZATION: "false",
    HOPE_ENTRA_TENANT_ID: tenant,
    HOPE_ENTRA_API_AUDIENCE: audience,
    AUTH_MICROSOFT_ENTRA_ID_ID: client,
    HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS: client,
    HOPE_ENTRA_REQUIRED_SCOPES: "staff.access",
    HOPE_ENTRA_REQUIRED_ROLES: "",
    HOPE_STAFF_WRITER_TRANSITION_MODE: "legacy",
    HOPE_TABLE_AUTH_MODE: "connection-string",
    STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    AzureWebJobsStorage: "UseDevelopmentStorage=true"
  };
  const previous = Object.fromEntries(
    Object.keys(settings).map(key => [key, process.env[key]])
  );
  Object.assign(process.env, settings);

  const net = require("node:net");
  const originalConnect = net.Socket.prototype.connect;
  let networkAttempts = 0;
  net.Socket.prototype.connect = function () {
    networkAttempts++;
    throw new Error("Network access is forbidden in this synthetic test");
  };
  const directoryModule = require("../../src/services/staff/readCanonicalStaffDirectory");
  const verifier = require("../../src/services/authorization/verifyEntraStaffAccessToken");
  const commands = require("../../src/services/staff/staffCommands");
  const audit = require("../../src/services/staff/readStaffIdentityAudit");
  const areas = require("../../src/services/ministryAreas/ministryAreaCommands");
  const originals = {
    directory: directoryModule.readCanonicalStaffDirectory,
    identity: directoryModule.readCanonicalStaffIdentity,
    binding: directoryModule.readCanonicalStaffIdentityByEntraBinding,
    verify: verifier.verifyEntraStaffAccessToken,
    create: commands.createStaffIdentity,
    audit: audit.readStaffIdentityAudit,
    createArea: areas.createMinistryArea,
    readAreas: areas.readMinistryAreas
  };

  try {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const { privateKey: forgedKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    Object.assign(jwk, { kid: "synthetic-key", alg: "RS256", use: "sig" });
    const keySet = createLocalJWKSet({ keys: [jwk] });
    const resolveSigningKey: JWTVerifyGetKey = (header, token) => keySet(header, token);
    const now = Math.floor(Date.now() / 1000);
    async function token(objectId: string, key = privateKey,
      scope = "staff.access", roles: string[] = []): Promise<string> {
      return new SignJWT({
        ver: "2.0", tid: tenant, oid: objectId, azp: client, scp: scope, roles
      })
        .setProtectedHeader({ alg: "RS256", kid: "synthetic-key" })
        .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
        .setAudience(audience)
        .setIssuedAt(now)
        .setExpirationTime(now + 3600)
        .sign(key);
    }

    let records = [
      identity(),
      identity({
        staffId: "synthetic-staff",
        displayName: "Synthetic Staff",
        roleLabel: "Staff",
        entraObjectId: staffObject
      }),
      identity({
        staffId: "synthetic-inactive",
        status: "inactive",
        entraObjectId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
      })
    ];
    let directoryReads = 0;
    let bindingReads = 0;
    let creates = 0;
    let areaCreates = 0;
    let auditReads = 0;
    let lastActor = "";
    directoryModule.readCanonicalStaffDirectory = async () => {
      directoryReads++;
      return records;
    };
    directoryModule.readCanonicalStaffIdentity = async (id: string) =>
      records.find(record => record.staffId === id) ?? null;
    directoryModule.readCanonicalStaffIdentityByEntraBinding = async () => {
      bindingReads++;
      return records[0];
    };
    verifier.verifyEntraStaffAccessToken = (accessToken: string, config: unknown) =>
      originals.verify(accessToken, config, resolveSigningKey);
    commands.createStaffIdentity = async (input: { actorId: string }) => {
      creates++;
      lastActor = input.actorId;
      return { accepted: true, eventId: "event", staffId: "new", type: "staff.created" };
    };
    audit.readStaffIdentityAudit = async () => {
      auditReads++;
      return [{ eventId: "synthetic-audit" }];
    };
    areas.createMinistryArea = async (input: { actorId: string }) => {
      areaCreates++;
      lastActor = input.actorId;
      return { accepted: true, eventId: "event", ministryAreaId: "area", type: "created" };
    };
    areas.readMinistryAreas = async () => [];

    const { getStaffIdentities } = require("../../src/functions/getStaffIdentities");
    const { getStaffIdentityByEntraBinding } = require("../../src/functions/getStaffIdentityByEntraBinding");
    const { postStaffIdentity } = require("../../src/functions/postStaffIdentity");
    const { postMinistryArea } = require("../../src/functions/postMinistryArea");
    const { getStaffIdentityAudit } = require("../../src/functions/getStaffIdentityAudit");
    const adminToken = await token(adminObject);
    const staffToken = await token(staffObject);
    const pendingToken = await token("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
    const forgedToken = await token(adminObject, forgedKey);
    const base = { "x-api-key": settings.HOPE_API_KEY };
    const adminHeaders = {
      ...base,
      "x-admin-api-key": settings.HOPE_ADMIN_API_KEY,
      authorization: `Bearer ${adminToken}`
    };
    const staffTarget = { params: { entraTenantId: tenant, entraObjectId: staffObject } };
    const adminTarget = { params: { entraTenantId: tenant, entraObjectId: adminObject } };
    const pendingTarget = { params: {
      entraTenantId: tenant, entraObjectId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
    } };
    async function invoke(handler: (context: any, request: any) => Promise<void>,
      headers: Record<string, string>, extra: Record<string, unknown> = {}) {
      const context: any = { log: { warn() {}, error() {} } };
      await handler(context, { headers, body: { displayName: "New" }, ...extra });
      return context.res;
    }

    assert.equal((await invoke(getStaffIdentities, base)).status, 401);
    assert.equal(directoryReads, 0, "missing bearer must not read the directory");
    assert.equal((await invoke(postStaffIdentity, {
      "x-admin-api-key": settings.HOPE_ADMIN_API_KEY,
      "x-hope-admin-actor-id": adminId
    })).status, 401);
    assert.equal(creates, 0, "missing bearer must not mutate Staff");
    assert.equal((await invoke(postMinistryArea, {
      "x-admin-api-key": settings.HOPE_ADMIN_API_KEY,
      "x-hope-admin-actor-id": adminId
    })).status, 401);
    assert.equal(areaCreates, 0, "missing bearer must not mutate Ministry Areas");
    assert.equal(directoryReads, 0, "missing administrator bearer must not resolve identity");
    assert.equal((await invoke(getStaffIdentityByEntraBinding, base)).status, 401);
    assert.equal(bindingReads, 0);

    const beforeForged = directoryReads;
    assert.notEqual((await invoke(getStaffIdentities, {
      ...base, authorization: `Bearer ${forgedToken}`
    })).status, 200);
    assert.equal(directoryReads, beforeForged, "forged bearer must not read the directory");
    assert.notEqual((await invoke(postStaffIdentity, {
      ...adminHeaders, authorization: `Bearer ${forgedToken}`
    })).status, 202);
    assert.equal(creates, 0);

    const minimal = await invoke(getStaffIdentities, {
      ...base, authorization: `Bearer ${staffToken}`
    });
    assert.equal(minimal.status, 200);
    assert.deepEqual(minimal.body.items, [
      { staffId: adminId, displayName: "Synthetic Administrator", roleLabel: "Administrator", status: "active" },
      { staffId: "synthetic-staff", displayName: "Synthetic Staff", roleLabel: "Staff", status: "active" }
    ]);
    assert.equal((await invoke(getStaffIdentities, {
      ...base, authorization: `Bearer ${staffToken}`,
      "x-hope-staff-actor-id": adminId
    })).status, 403);
    records[1] = identity({
      staffId: "synthetic-staff", roleLabel: "Unknown", entraObjectId: staffObject
    });
    assert.equal((await invoke(getStaffIdentities, {
      ...base, authorization: `Bearer ${staffToken}`
    })).status, 403);
    records[1] = identity({
      staffId: "synthetic-staff", roleLabel: "Staff", status: "inactive",
      entraObjectId: staffObject
    });
    assert.equal((await invoke(getStaffIdentities, {
      ...base, authorization: `Bearer ${staffToken}`
    })).status, 403);
    for (const roleLabel of ["Pastor", "Ministry Leader"]) {
      records[1] = identity({
        staffId: "synthetic-staff", roleLabel, entraObjectId: staffObject
      });
      const result = await invoke(getStaffIdentities, {
        ...base, authorization: `Bearer ${staffToken}`
      });
      assert.equal(result.status, 200);
      assert.equal(result.body.items[0].email, undefined);
      const self = await invoke(getStaffIdentityByEntraBinding, {
        ...base, authorization: `Bearer ${staffToken}`
      }, staffTarget);
      assert.equal(self.status, 200);
      assert.deepEqual(self.body.item, {
        staffId: "synthetic-staff", displayName: "Synthetic Administrator",
        roleLabel, status: "active"
      });
    }
    records[1] = identity({
      staffId: "synthetic-staff", displayName: "Synthetic Staff",
      roleLabel: "Staff", entraObjectId: staffObject
    });
    const staffSelf = await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${staffToken}`
    }, staffTarget);
    assert.equal(staffSelf.status, 200);
    assert.deepEqual(staffSelf.body.item, {
      staffId: "synthetic-staff", displayName: "Synthetic Staff",
      roleLabel: "Staff", status: "active"
    });
    const beforeCross = directoryReads;
    assert.equal((await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${staffToken}`
    }, adminTarget)).status, 403);
    assert.equal(directoryReads, beforeCross);
    assert.notEqual((await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${forgedToken}`
    }, adminTarget)).status, 200);
    assert.equal(directoryReads, beforeCross, "forged self-lookup must not read the directory");
    assert.equal((await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${staffToken}`,
      "x-hope-staff-actor-id": adminId
    }, staffTarget)).status, 403);
    assert.equal((await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${staffToken}`,
      "x-hope-admin-actor-id": adminId
    }, staffTarget)).status, 403);
    assert.equal((await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${staffToken}`,
      "x-hope-staff-actor-id": "synthetic-staff",
      "X-HOPE-STAFF-ACTOR-ID": "synthetic-staff"
    }, staffTarget)).status, 403);
    records.push(identity({ staffId: "duplicate-binding", entraObjectId: staffObject }));
    assert.equal((await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${staffToken}`
    }, staffTarget)).status, 403);
    assert.equal((await invoke(getStaffIdentityByEntraBinding, adminHeaders, staffTarget)).status, 403);
    records.pop();
    records.push(identity({ staffId: "synthetic-staff", entraObjectId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }));
    assert.equal((await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${staffToken}`
    }, staffTarget)).status, 403);
    records.pop();
    records[1].status = "inactive";
    const inactiveSelf = await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${staffToken}`
    }, staffTarget);
    assert.equal(inactiveSelf.status, 200);
    assert.equal(inactiveSelf.body.item.status, "inactive");
    assert.equal((await invoke(getStaffIdentities, {
      ...base, authorization: `Bearer ${staffToken}`
    })).status, 403);
    records[1].status = "active";
    records[2] = identity({
      staffId: "synthetic-pending", displayName: "Synthetic Pending",
      status: "pending", entraObjectId: pendingTarget.params.entraObjectId
    });
    const pending = await invoke(getStaffIdentityByEntraBinding, {
      ...base, authorization: `Bearer ${pendingToken}`
    }, pendingTarget);
    assert.equal(pending.status, 200);
    assert.deepEqual(pending.body.item, {
      staffId: "synthetic-pending", displayName: "Synthetic Pending",
      roleLabel: "Administrator", status: "pending"
    });
    assert.equal((await invoke(getStaffIdentities, {
      ...base, authorization: `Bearer ${pendingToken}`
    })).status, 403, "pending lookup must not grant ministry access");
    assert.equal(bindingReads, 0);
    assert.equal((await invoke(getStaffIdentities, adminHeaders)).body.items[0].email, "private@example.invalid");
    const adminLookup = await invoke(getStaffIdentityByEntraBinding, adminHeaders, staffTarget);
    assert.equal(adminLookup.status, 200);
    assert.equal(adminLookup.body.item.email, "private@example.invalid");
    assert.equal(bindingReads, 0);
    assert.equal((await invoke(postStaffIdentity, adminHeaders)).status, 202);
    assert.equal(lastActor, adminId);
    assert.equal((await invoke(postMinistryArea, adminHeaders)).status, 202);
    assert.equal(lastActor, adminId);
    assert.equal(creates, 1);
    assert.equal(areaCreates, 1);

    for (const headers of [
      { ...adminHeaders, authorization: `Bearer ${staffToken}` },
      { ...adminHeaders, "x-hope-admin-actor-id": "synthetic-staff" },
      { ...adminHeaders, "x-hope-staff-actor-id": "synthetic-staff" },
      { ...adminHeaders, "x-admin-api-key": "wrong" }
    ]) {
      assert.notEqual((await invoke(postStaffIdentity, headers)).status, 202);
    }
    assert.equal(creates, 1);

    records[0] = identity({ status: "inactive" });
    assert.notEqual((await invoke(postStaffIdentity, adminHeaders)).status, 202);
    assert.notEqual((await invoke(getStaffIdentities, adminHeaders)).status, 200);
    records[0] = identity();
    records.push(identity({ entraObjectId: "ffffffff-ffff-4fff-8fff-ffffffffffff" }));
    assert.notEqual((await invoke(postStaffIdentity, adminHeaders)).status, 202);
    records.pop();

    process.env.HOPE_STAFF_WRITER_TRANSITION_MODE = "migration_hold";
    assert.equal((await invoke(postStaffIdentity, adminHeaders)).status, 503);
    assert.equal(creates, 1);
    process.env.HOPE_STAFF_WRITER_TRANSITION_MODE = "legacy";
    process.env.FEATURE_ENTRA_ADMIN_AUTHORIZATION = "true";
    process.env.HOPE_ENTRA_REQUIRED_ROLES = "Synthetic.Admin";
    const auditTarget = { params: { staffId: adminId } };
    assert.equal((await invoke(getStaffIdentityAudit, adminHeaders, auditTarget)).status, 200);
    assert.equal(auditReads, 1);
    assert.equal((await invoke(postStaffIdentity, {
      "x-admin-api-key": settings.HOPE_ADMIN_API_KEY
    })).status, 401);
    assert.equal((await invoke(postStaffIdentity, adminHeaders)).status, 202);
    assert.equal(creates, 2);
    const roleOnlyToken = await token(adminObject, privateKey, "", ["Synthetic.Admin"]);
    assert.notEqual((await invoke(postStaffIdentity, {
      ...adminHeaders, authorization: `Bearer ${roleOnlyToken}`
    })).status, 202, "both gates must enforce delegated ministry scope");
    assert.notEqual((await invoke(getStaffIdentityAudit, {
      ...adminHeaders, authorization: `Bearer ${roleOnlyToken}`
    }, auditTarget)).status, 200);
    assert.equal(auditReads, 1, "audit must enforce both gates before reading");
    process.env.HOPE_ADMIN_STAFF_IDS = `${adminId},${adminId}`;
    assert.equal((await invoke(postStaffIdentity, adminHeaders)).status, 500);
    process.env.HOPE_ADMIN_STAFF_IDS = adminId;
    process.env.FEATURE_ENTRA_ADMIN_AUTHORIZATION = "malformed";
    assert.equal((await invoke(postStaffIdentity, adminHeaders)).status, 500);
    assert.equal((await invoke(getStaffIdentities, adminHeaders)).status, 500);
    process.env.FEATURE_ENTRA_ADMIN_AUTHORIZATION = "true";
    process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "malformed";
    assert.equal((await invoke(postStaffIdentity, adminHeaders)).status, 500);
    process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "false";
    assert.equal((await invoke(getStaffIdentities, base)).status, 401);
    assert.equal((await invoke(getStaffIdentities, {
      ...base, authorization: `Bearer ${staffToken}`
    })).status, 200);
    assert.equal((await invoke(getStaffIdentityByEntraBinding, base)).status, 401);
    assert.equal((await invoke(postStaffIdentity, {
      "x-admin-api-key": settings.HOPE_ADMIN_API_KEY,
      "x-hope-admin-actor-id": adminId
    })).status, 401);
    assert.equal((await invoke(postStaffIdentity, adminHeaders)).status, 202);
    assert.equal(creates, 3);
    assert.equal((await invoke(postStaffIdentity, {
      ...adminHeaders, authorization: `Bearer ${roleOnlyToken}`
    })).status, 202);
    assert.equal(creates, 4);
    process.env.FEATURE_ENTRA_ADMIN_AUTHORIZATION = "false";
    const legacyDirectory = await invoke(getStaffIdentities, base);
    assert.equal(legacyDirectory.status, 200);
    assert.equal(legacyDirectory.body.items[0].email, "private@example.invalid");
    assert.equal((await invoke(postStaffIdentity, {
      "x-admin-api-key": settings.HOPE_ADMIN_API_KEY,
      "x-hope-admin-actor-id": adminId
    })).status, 202);
    assert.equal(creates, 5);
    assert.equal((await invoke(getStaffIdentityByEntraBinding, base)).status, 200);

    assert.equal(networkAttempts, 0, "no network storage or discovery operations");
    console.log("staffAdministrationTrustedHttp.test.ts passed; NETWORK_ATTEMPTS=0");
  } finally {
    net.Socket.prototype.connect = originalConnect;
    directoryModule.readCanonicalStaffDirectory = originals.directory;
    directoryModule.readCanonicalStaffIdentity = originals.identity;
    directoryModule.readCanonicalStaffIdentityByEntraBinding = originals.binding;
    verifier.verifyEntraStaffAccessToken = originals.verify;
    commands.createStaffIdentity = originals.create;
    audit.readStaffIdentityAudit = originals.audit;
    areas.createMinistryArea = originals.createArea;
    areas.readMinistryAreas = originals.readAreas;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
