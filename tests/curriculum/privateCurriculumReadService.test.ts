import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { before, test } from "node:test";
import { TableClient } from "@azure/data-tables";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import type { EntraStaffTokenVerificationConfiguration } from "../../src/services/authorization/verifyEntraStaffAccessToken";
import type { HopeTableClientConfig } from "../../src/shared/storage/createHopeTableClient";
import {
  createPrivateCurriculumReadService,
  PrivateCurriculumError,
  type PrivateCurriculumReadConfiguration
} from "../../src/services/curriculum/privateCurriculumReadService";
import {
  createPrivateCurriculumTableReadService,
  type PrivateCurriculumTableReadConfiguration
} from "../../src/services/curriculum/privateCurriculumTableReadService";
import {
  createPrivateCurriculumHandler,
  getPrivateCurriculum,
  type PrivateCurriculumContext
} from "../../src/functions/getPrivateCurriculum";
import { fixture } from "./syntheticCreationPathway";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OBJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_OBJECT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const CLIENT = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const OTHER_CLIENT = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const ADMIN = "fictional-administrator";
const AUDIENCE = "api://fictional-backend";
const PRIVATE_SENTINEL = "fictional-sensitive-provider-detail";
let signingKey: CryptoKey;
let signingKeyResolver: JWTVerifyGetKey;
let validToken: string;

function staff(overrides: Partial<CanonicalStaffIdentity> = {}): CanonicalStaffIdentity {
  return {
    staffId: ADMIN,
    displayName: "Fictional Staff",
    roleLabel: "Staff",
    status: "active",
    createdAt: null,
    updatedAt: null,
    lastEventId: null,
    entraTenantId: TENANT,
    entraObjectId: OBJECT,
    email: null,
    phone: null,
    ministryAreaId: null,
    ...overrides
  };
}

function verification(): EntraStaffTokenVerificationConfiguration {
  return {
    tenantId: TENANT,
    audience: AUDIENCE,
    requiredPermissions: { scopes: ["staff.access"], roles: ["test.role"] },
    allowedClientApplicationIds: [CLIENT]
  };
}

async function token(options: { client?: string; scope?: string; roles?: string[]; expiration?: number } = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    ver: "2.0",
    tid: TENANT,
    oid: OBJECT,
    azp: options.client ?? CLIENT,
    scp: options.scope ?? "staff.access",
    roles: options.roles ?? []
  })
    .setProtectedHeader({ alg: "RS256", kid: "fictional-test-key" })
    .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
    .setAudience(AUDIENCE)
    .setIssuedAt(now)
    .setExpirationTime(options.expiration ?? now + 3600)
    .sign(signingKey);
}

before(async () => {
  const keys = await generateKeyPair("RS256");
  signingKey = keys.privateKey;
  const publicJwk = await exportJWK(keys.publicKey);
  publicJwk.kid = "fictional-test-key";
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";
  const keySet = createLocalJWKSet({ keys: [publicJwk] });
  signingKeyResolver = (header, jwt) => keySet(header, jwt);
  validToken = await token();
});

function setup() {
  const original = fixture();
  const bytes = Buffer.from(JSON.stringify(original), "utf8");
  const trustedSha256 = createHash("sha256").update(bytes).digest("hex");
  const state = {
    reads: 0,
    bytes,
    error: false,
    directory: [staff()],
    canonical: staff() as CanonicalStaffIdentity | null
  };
  const configuration: PrivateCurriculumReadConfiguration = {
    reader: {
      async read() {
        state.reads++;
        if (state.error) throw new Error(PRIVATE_SENTINEL);
        return Buffer.from(state.bytes);
      }
    },
    trustedSha256,
    administratorAuthorization: {
      enforcementEnabled: true,
      verificationConfiguration: verification(),
      administratorStaffIds: [ADMIN]
    },
    authorizationDependencies: {
      resolveSigningKey: signingKeyResolver,
      readStaffDirectory: async () => state.directory,
      readCanonicalStaffIdentity: async () => state.canonical
    }
  };
  return { original, bytes, state, configuration };
}

function hasCode(code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof PrivateCurriculumError);
    assert.equal(error.code, code);
    assert.equal(error.message, code);
    assert.doesNotMatch(error.stack ?? "", new RegExp(PRIVATE_SENTINEL));
    return true;
  };
}

test("authorized administrators can read the complete catalog and every week", async () => {
  const { original, state, configuration } = setup();
  const service = createPrivateCurriculumReadService(configuration);
  const catalog = await service.readCatalog(validToken);
  assert.deepEqual(catalog.source, original);
  assert.equal(catalog.catalog.publicationStatus, "draft_not_published");
  assert.equal(catalog.catalog.modules.length, 52);
  assert.ok(Object.isFrozen(catalog.source));
  for (let week = 1; week <= 52; week++) {
    const result = await service.readWeek(validToken, week);
    assert.equal(result.module.week, week);
    assert.deepEqual(result.sourceModule, original.modules[week - 1]);
    assert.equal(result.publicationStatus, "draft_not_published");
    assert.equal(result.editorialReview.length, week === 42 ? 1 : 0);
    if (week === 42) assert.deepEqual(result.editorialReview[0], original.editorialReview[0]);
    assert.ok(Object.isFrozen(result));
    assert.ok(Object.isFrozen(result.editorialReview));
  }
  assert.equal(state.reads, 53);
});

test("denies missing, invalid, wrong-client and role-only credentials before retrieval", async () => {
  const { state, configuration } = setup();
  const service = createPrivateCurriculumReadService(configuration);
  for (const candidate of ["", "not-a-token", await token({ client: OTHER_CLIENT }),
    await token({ scope: "", roles: ["test.role"] }), await token({ expiration: 1 })]) {
    await assert.rejects(service.readCatalog(candidate), hasCode("ACCESS_DENIED"));
  }
  await assert.rejects(service.readWeek("not-a-token", 0), hasCode("ACCESS_DENIED"));
  assert.equal(state.reads, 0);
});

test("denies non-administrators, inactive, unlinked, ambiguous and rebound staff", async () => {
  const scenarios: Array<(value: ReturnType<typeof setup>) => PrivateCurriculumReadConfiguration> = [
    value => ({
      ...value.configuration,
      administratorAuthorization: { ...value.configuration.administratorAuthorization, administratorStaffIds: ["someone-else"] }
    }),
    value => { value.state.directory = [staff({ status: "inactive" })]; return value.configuration; },
    value => { value.state.canonical = staff({ status: "inactive" }); return value.configuration; },
    value => { value.state.directory = []; return value.configuration; },
    value => { value.state.directory = [staff(), staff({ staffId: "duplicate" })]; return value.configuration; },
    value => { value.state.canonical = staff({ entraObjectId: OTHER_OBJECT }); return value.configuration; }
  ];
  for (const scenario of scenarios) {
    const value = setup();
    const service = createPrivateCurriculumReadService(scenario(value));
    await assert.rejects(service.readCatalog(validToken), hasCode("ACCESS_DENIED"));
    assert.equal(value.state.reads, 0);
  }
});

test("requires enabled trusted administrator, delegated scope, clients, reader and checksum", () => {
  const { configuration } = setup();
  const admin = configuration.administratorAuthorization;
  const verify = verification();
  const variants: PrivateCurriculumReadConfiguration[] = [
    { ...configuration, administratorAuthorization: {} },
    { ...configuration, administratorAuthorization: { ...admin, enforcementEnabled: false } },
    { ...configuration, administratorAuthorization: { ...admin, administratorStaffIds: [] } },
    { ...configuration, administratorAuthorization: { ...admin, verificationConfiguration: { ...verify, requiredPermissions: { roles: ["test.role"] } } } },
    { ...configuration, administratorAuthorization: { ...admin, verificationConfiguration: { ...verify, allowedClientApplicationIds: [] } } },
    { ...configuration, administratorAuthorization: { ...admin, verificationConfiguration: { ...verify, audience: `api://${CLIENT}` } } },
    { ...configuration, administratorAuthorization: { ...admin, verificationConfiguration: { ...verify, tenantId: "" } } },
    { ...configuration, administratorAuthorization: { ...admin, verificationConfiguration: { ...verify, audience: " " } } },
    { ...configuration, trustedSha256: "invalid" }
  ];
  const missingReader = { ...configuration };
  Reflect.set(missingReader, "reader", undefined);
  const missingDigest = { ...configuration };
  Reflect.set(missingDigest, "trustedSha256", undefined);
  variants.push(missingReader, missingDigest);
  for (const variant of variants) {
    assert.throws(() => createPrivateCurriculumReadService(variant), hasCode("CONFIGURATION_INVALID"));
  }
});

test("sanitizes unexpected authorization failures before retrieval", async () => {
  const { state, configuration } = setup();
  const canonical = staff();
  Object.defineProperty(canonical, "entraTenantId", {
    get() { throw new Error(PRIVATE_SENTINEL); }
  });
  state.canonical = canonical;
  const service = createPrivateCurriculumReadService(configuration);
  await assert.rejects(service.readCatalog(validToken), hasCode("ACCESS_DENIED"));
  assert.equal(state.reads, 0);
});

test("rejects invalid weeks without retrieving private content", async () => {
  const { state, configuration } = setup();
  const service = createPrivateCurriculumReadService(configuration);
  for (const week of [0, 53, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(service.readWeek(validToken, week), hasCode("INVALID_WEEK"));
  }
  assert.equal(state.reads, 0);
});

test("does not reuse cached data after retrieval failure, tampering or staff revocation", async () => {
  const { bytes, state, configuration } = setup();
  const service = createPrivateCurriculumReadService(configuration);
  await service.readCatalog(validToken);
  state.error = true;
  await assert.rejects(service.readCatalog(validToken), hasCode("RETRIEVAL_FAILED"));
  state.error = false;
  state.bytes = Buffer.from(bytes);
  state.bytes[0] ^= 1;
  await assert.rejects(service.readCatalog(validToken), hasCode("CATALOG_INVALID"));
  const readsBeforeRevocation = state.reads;
  state.canonical = staff({ status: "inactive" });
  await assert.rejects(service.readCatalog(validToken), hasCode("ACCESS_DENIED"));
  assert.equal(state.reads, readsBeforeRevocation);
});

test("rejects malformed or published catalogs even with a matching trusted checksum", async () => {
  for (const bytes of [
    Buffer.from("{", "utf8"),
    Buffer.from(JSON.stringify({ ...fixture(), publicationStatus: "published" }), "utf8")
  ]) {
    const { configuration } = setup();
    const service = createPrivateCurriculumReadService({
      ...configuration,
      trustedSha256: createHash("sha256").update(bytes).digest("hex"),
      reader: { read: async () => bytes }
    });
    await assert.rejects(service.readCatalog(validToken), hasCode("CATALOG_INVALID"));
  }
  const { configuration } = setup();
  const invalidReader = { ...configuration.reader };
  Reflect.set(invalidReader, "read", async () => undefined);
  const service = createPrivateCurriculumReadService({ ...configuration, reader: invalidReader });
  await assert.rejects(service.readCatalog(validToken), hasCode("CATALOG_INVALID"));
});

function tableSetup() {
  const { configuration, state } = setup();
  const bytes = Buffer.from(JSON.stringify(fixture()).padEnd(34803, " "), "utf8");
  const tableState = {
    requests: 0,
    status: 200,
    body: {
      PartitionKey: "fictional-partition",
      RowKey: "fictional-version",
      "catalogBytes@odata.type": "Edm.Binary",
      catalogBytes: bytes.toString("base64")
    } as Record<string, unknown>
  };
  const tableConfiguration: PrivateCurriculumTableReadConfiguration = {
    trustedSha256: createHash("sha256").update(bytes).digest("hex"),
    administratorAuthorization: configuration.administratorAuthorization,
    authorizationDependencies: configuration.authorizationDependencies,
    table: {
      endpoint: "https://fictionaltable.table.core.windows.net",
      managedIdentityClientId: CLIENT,
      tableName: "FictionalCatalog",
      partitionKey: "fictional-partition",
      rowKey: "fictional-version"
    }
  };
  function createTableClient(tableName: string, config: HopeTableClientConfig): TableClient {
    assert.equal(config.mode, "managed-identity");
    assert.equal(config.connectionString, undefined);
    assert.equal(config.managedIdentityClientId, CLIENT);
    assert.equal(tableName, tableConfiguration.table.tableName);
    return new TableClient(tableConfiguration.table.endpoint, tableName, {
      retryOptions: { maxRetries: 0 },
      httpClient: {
        async sendRequest(request) {
          tableState.requests++;
          assert.equal(request.method, "GET");
          assert.match(request.url, /fictional-partition/);
          assert.match(request.url, /fictional-version/);
          const headers = request.headers;
          headers.set("content-type", "application/json;odata=minimalmetadata");
          return {
            request,
            status: tableState.status,
            headers,
            bodyAsText: JSON.stringify(tableState.body)
          };
        }
      }
    });
  }
  return { bytes, state, tableState, tableConfiguration, createTableClient };
}

test("Table point reads decode synthetic Edm.Binary and retain verified draft provenance", async () => {
  const value = tableSetup();
  const service = createPrivateCurriculumTableReadService(value.tableConfiguration, value);
  const catalog = await service.readCatalog(validToken);
  assert.equal(value.bytes.length, 34803);
  assert.equal(catalog.sourceSha256, value.tableConfiguration.trustedSha256);
  assert.deepEqual(catalog.source, fixture());
  const week = await service.readWeek(validToken, 42);
  assert.equal(week.publicationStatus, "draft_not_published");
  assert.deepEqual(week.editorialReview[0], fixture().editorialReview[0]);
  assert.equal(value.tableState.requests, 2);
});

test("Table reads authorize before retrieval and recheck active administrator status", async () => {
  const value = tableSetup();
  const service = createPrivateCurriculumTableReadService(value.tableConfiguration, value);
  await assert.rejects(service.readCatalog("not-a-token"), hasCode("ACCESS_DENIED"));
  assert.equal(value.tableState.requests, 0);
  await service.readCatalog(validToken);
  value.state.canonical = staff({ status: "inactive" });
  await assert.rejects(service.readWeek(validToken, 42), hasCode("ACCESS_DENIED"));
  assert.equal(value.tableState.requests, 1);
});

test("Table read failures, malformed properties and tampering fail without fallback", async () => {
  const value = tableSetup();
  const service = createPrivateCurriculumTableReadService(value.tableConfiguration, value);
  await service.readCatalog(validToken);
  value.tableState.status = 403;
  value.tableState.body = { error: { code: "Forbidden", message: PRIVATE_SENTINEL } };
  await assert.rejects(service.readCatalog(validToken), hasCode("RETRIEVAL_FAILED"));
  value.tableState.status = 404;
  await assert.rejects(service.readCatalog(validToken), hasCode("RETRIEVAL_FAILED"));
  value.tableState.status = 200;
  for (const body of [
    {},
    { catalogBytes: value.bytes.toString("base64") },
    { "catalogBytes@odata.type": "Edm.Binary", catalogBytes: "" },
    { "catalogBytes@odata.type": "Edm.Binary", catalogBytes: Buffer.alloc(65537).toString("base64") }
  ]) {
    value.tableState.body = body;
    await assert.rejects(service.readCatalog(validToken), hasCode("RETRIEVAL_FAILED"));
  }
  const altered = Buffer.from(value.bytes);
  altered[0] ^= 1;
  value.tableState.body = {
    "catalogBytes@odata.type": "Edm.Binary",
    catalogBytes: altered.toString("base64")
  };
  await assert.rejects(service.readCatalog(validToken), hasCode("CATALOG_INVALID"));
});

test("Table reads reject a published catalog even with its independently configured checksum", async () => {
  const value = tableSetup();
  const bytes = Buffer.from(JSON.stringify({ ...fixture(), publicationStatus: "published" }));
  value.tableState.body = {
    "catalogBytes@odata.type": "Edm.Binary",
    catalogBytes: bytes.toString("base64")
  };
  const configuration = {
    ...value.tableConfiguration,
    trustedSha256: createHash("sha256").update(bytes).digest("hex")
  };
  const service = createPrivateCurriculumTableReadService(configuration, value);
  await assert.rejects(service.readCatalog(validToken), hasCode("CATALOG_INVALID"));
});

test("Table configuration rejects invalid keys, table names and managed identity settings", () => {
  const value = tableSetup();
  const base = value.tableConfiguration;
  const variants = [
    { ...base.table, tableName: "not-valid" },
    { ...base.table, partitionKey: "" },
    { ...base.table, rowKey: "unsafe/key" },
    { ...base.table, partitionKey: "x".repeat(1025) }
  ];
  for (const table of variants) {
    assert.throws(() => createPrivateCurriculumTableReadService({ ...base, table }, value), hasCode("CONFIGURATION_INVALID"));
  }
  for (const table of [
    { ...base.table, endpoint: "http://invalid" },
    { ...base.table, managedIdentityClientId: "" }
  ]) {
    assert.throws(() => createPrivateCurriculumTableReadService({ ...base, table }), hasCode("CONFIGURATION_INVALID"));
  }
  assert.throws(() => createPrivateCurriculumTableReadService(
    { ...base, trustedSha256: "" }, value
  ), hasCode("CONFIGURATION_INVALID"));
  assert.throws(() => createPrivateCurriculumTableReadService(
    { ...base, administratorAuthorization: {} }, value
  ), hasCode("CONFIGURATION_INVALID"));
  assert.equal(value.tableState.requests, 0);
});

async function withHttpEnvironment(run: () => Promise<void>): Promise<void> {
  const previousFlag = process.env.FEATURE_PRIVATE_CURRICULUM_READ;
  const previousKey = process.env.HOPE_ADMIN_API_KEY;
  process.env.FEATURE_PRIVATE_CURRICULUM_READ = "true";
  process.env.HOPE_ADMIN_API_KEY = "fictional-admin-api-key";
  try {
    await run();
  } finally {
    if (previousFlag === undefined) delete process.env.FEATURE_PRIVATE_CURRICULUM_READ;
    else process.env.FEATURE_PRIVATE_CURRICULUM_READ = previousFlag;
    if (previousKey === undefined) delete process.env.HOPE_ADMIN_API_KEY;
    else process.env.HOPE_ADMIN_API_KEY = previousKey;
  }
}

function httpRequest(accessToken = validToken, week?: string) {
  return {
    method: "GET",
    headers: {
      "x-admin-api-key": "fictional-admin-api-key",
      authorization: `Bearer ${accessToken}`
    },
    params: week === undefined ? {} : { week }
  };
}

function assertPrivateResponse(context: PrivateCurriculumContext, status: number): void {
  assert.equal(context.res?.status, status);
  assert.equal(context.res?.headers["cache-control"], "no-store");
  assert.doesNotMatch(JSON.stringify(context.res?.body), new RegExp(PRIVATE_SENTINEL));
}

test("private GET returns the synthetic complete draft and all 52 authorized weeks", async () => {
  await withHttpEnvironment(async () => {
    const value = setup();
    const handler = createPrivateCurriculumHandler({ getConfiguration: () => value.configuration });
    const context: PrivateCurriculumContext = {};
    await handler(context, httpRequest());
    assertPrivateResponse(context, 200);
    const catalogBody = context.res?.body;
    assert.ok(catalogBody && typeof catalogBody === "object" && "curriculum" in catalogBody);
    assert.ok(catalogBody.curriculum && typeof catalogBody.curriculum === "object" &&
      "source" in catalogBody.curriculum);
    assert.deepEqual(catalogBody.curriculum.source, value.original);

    for (let week = 1; week <= 52; week++) {
      await handler(context, httpRequest(validToken, String(week)));
      assertPrivateResponse(context, 200);
      const body = context.res?.body;
      assert.ok(body && typeof body === "object" && "week" in body);
      assert.ok(body.week && typeof body.week === "object" &&
        "publicationStatus" in body.week && "sourceModule" in body.week &&
        "editorialReview" in body.week);
      assert.equal(body.week.publicationStatus, "draft_not_published");
      assert.deepEqual(body.week.sourceModule, value.original.modules[week - 1]);
      assert.deepEqual(body.week.editorialReview,
        value.original.editorialReview.filter(review => review.week === week));
    }
    assert.equal(value.state.reads, 53);
  });
});

test("private GET rejects disabled or unconfigured runtime without reading", async () => {
  await withHttpEnvironment(async () => {
    const value = setup();
    let configurationReads = 0;
    const handler = createPrivateCurriculumHandler({
      getConfiguration: () => { configurationReads++; return value.configuration; }
    });
    const context: PrivateCurriculumContext = {};
    delete process.env.FEATURE_PRIVATE_CURRICULUM_READ;
    await handler(context, httpRequest());
    assertPrivateResponse(context, 404);
    process.env.FEATURE_PRIVATE_CURRICULUM_READ = "false";
    await handler(context, httpRequest());
    assertPrivateResponse(context, 404);
    process.env.FEATURE_PRIVATE_CURRICULUM_READ = "invalid";
    await handler(context, httpRequest());
    assertPrivateResponse(context, 503);
    assert.equal(configurationReads, 0);
    assert.equal(value.state.reads, 0);
    process.env.FEATURE_PRIVATE_CURRICULUM_READ = "true";
    await getPrivateCurriculum(context, httpRequest());
    assertPrivateResponse(context, 503);
    const failingHandler = createPrivateCurriculumHandler({
      getConfiguration: () => { throw new Error(PRIVATE_SENTINEL); }
    });
    await failingHandler(context, httpRequest());
    assertPrivateResponse(context, 503);
  });
});

test("private GET denies public, ambiguous and non-administrator requests before storage", async () => {
  await withHttpEnvironment(async () => {
    const value = setup();
    const handler = createPrivateCurriculumHandler({ getConfiguration: () => value.configuration });
    const context: PrivateCurriculumContext = {};
    const request = httpRequest();
    await handler(context, { ...request, headers: {} });
    assertPrivateResponse(context, 401);
    await handler(context, { ...request, headers: { ...request.headers, "x-admin-api-key": "invalid" } });
    assertPrivateResponse(context, 401);
    await handler(context, { ...request, headers: { "x-admin-api-key": "fictional-admin-api-key" } });
    assertPrivateResponse(context, 401);
    await handler(context, httpRequest("not-a-token"));
    assertPrivateResponse(context, 401);
    await handler(context, {
      ...request,
      rawHeaders: ["authorization", `Bearer ${validToken}`, "Authorization", `Bearer ${validToken}`]
    });
    assertPrivateResponse(context, 401);
    await handler(context, httpRequest(await token({ client: OTHER_CLIENT })));
    assertPrivateResponse(context, 403);
    const nonAdminHandler = createPrivateCurriculumHandler({
      getConfiguration: () => ({
        ...value.configuration,
        administratorAuthorization: {
          ...value.configuration.administratorAuthorization,
          administratorStaffIds: ["fictional-other-administrator"]
        }
      })
    });
    await nonAdminHandler(context, request);
    assertPrivateResponse(context, 403);
    value.state.canonical = staff({ status: "inactive" });
    await handler(context, request);
    assertPrivateResponse(context, 403);
    assert.equal(value.state.reads, 0);
  });
});

test("private GET rejects invalid methods and weeks without leaking storage errors", async () => {
  await withHttpEnvironment(async () => {
    const value = setup();
    const handler = createPrivateCurriculumHandler({ getConfiguration: () => value.configuration });
    const context: PrivateCurriculumContext = {};
    await handler(context, { ...httpRequest(), method: "POST" });
    assertPrivateResponse(context, 405);
    for (const week of ["0", "53", "01", "1.5"]) {
      await handler(context, httpRequest(validToken, week));
      assertPrivateResponse(context, 400);
    }
    assert.equal(value.state.reads, 0);
    value.state.error = true;
    await handler(context, httpRequest());
    assertPrivateResponse(context, 503);
    value.state.error = false;
    value.state.bytes = Buffer.from(value.bytes);
    value.state.bytes[0] ^= 1;
    await handler(context, httpRequest());
    assertPrivateResponse(context, 503);
  });
});

test("private GET rejects published synthetic content even with a matching checksum", async () => {
  await withHttpEnvironment(async () => {
    const value = setup();
    value.state.bytes = Buffer.from(JSON.stringify({ ...fixture(), publicationStatus: "published" }));
    const configuration = {
      ...value.configuration,
      trustedSha256: createHash("sha256").update(value.state.bytes).digest("hex")
    };
    const handler = createPrivateCurriculumHandler({ getConfiguration: () => configuration });
    const context: PrivateCurriculumContext = {};
    await handler(context, httpRequest());
    assertPrivateResponse(context, 503);
  });
});
