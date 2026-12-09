import assert from "node:assert/strict";
import { postCareCandidateAssign } from "../../src/functions/postCareCandidateAssign";
import { postFormationEvent } from "../../src/functions/postFormationEvent";
import { postEngagementEvent } from "../../src/functions/postEngagementEvent";
import { postCareCandidateUnassign } from "../../src/functions/postCareCandidateUnassign";
import { postCareCandidateAssignBulk } from "../../src/functions/postCareCandidateAssignBulk";
import { postCareCandidateUnassignBulk } from "../../src/functions/postCareCandidateUnassignBulk";
import { getCareCandidates } from "../../src/functions/getCareCandidates";
import { getCareCandidate } from "../../src/functions/getCareCandidate";
import { getCareSummary } from "../../src/functions/getCareSummary";
import { getCareExport } from "../../src/functions/getCareExport";
import { authorizeCareRead } from "../../src/functions/_shared/authorizeCareRead";
import type { FunctionFormationProfileEntity } from "../../src/functions/_shared/formation";
import { getVisitorRegistrationHistory } from "../../src/functions/getVisitorRegistrationHistory";
import type { VisitorRegistrationFamilyHistoryResult } from "../../src/services/visitors/readCanonicalVisitorRegistrationFamilyHistory";
import { authorizeCompositePersonRead } from "../../src/functions/_shared/authorizeCompositePersonRead";
import { handlePhase4AggregationRead } from "../../src/functions/_shared/phase4Aggregation";
import { getVisitorSummary } from "../../src/functions/getVisitorSummary";
import { getVisitorDashboardCard } from "../../src/functions/getVisitorDashboardCard";
import { getVisitorFormationProfile } from "../../src/functions/getVisitorFormationProfile";
import { getVisitorActivityInsights } from "../../src/functions/getVisitorActivityInsights";
import { createGetVisitorSummaryAdapter } from "../../src/routes/visitors/createGetVisitorSummaryAdapter";
import { createGetVisitorDashboardCardAdapter } from "../../src/routes/visitors/createGetVisitorDashboardCardAdapter";
import { createGetVisitorFormationProfileAdapter } from "../../src/routes/visitors/createGetVisitorFormationProfileAdapter";
import { respondWithPhase4Aggregate } from "../../src/routes/integration";
import { listVisitors } from "../../src/functions/listVisitors";
import { getVisitor } from "../../src/functions/getVisitor";
import { createListVisitorsAdapter } from "../../src/routes/visitors/listVisitorsAdapter";
import { createGetVisitorAdapter } from "../../src/routes/visitors/getVisitorAdapter";
import type { VisitorsRepository } from "../../src/repositories";
import { postSixWeekVisitorFollowup } from "../../src/functions/postSixWeekVisitorFollowup";
import { postSixWeekVisitorFollowupStatus } from "../../src/functions/postSixWeekVisitorFollowupStatus";
import { postSixWeekVisitorFollowupHistoricalCareOutcome } from "../../src/functions/postSixWeekVisitorFollowupHistoricalCareOutcome";
import { startSixWeekVisitorFollowup, changeSixWeekFollowupStatus, confirmHistoricalSixWeekCareOutcome, assignSixWeekFollowupOwner, readSixWeekTaskCapability } from "../../src/services/followups/sixWeekVisitorFollowupCommands";
import { postSixWeekVisitorFollowupTaskOutcome } from "../../src/functions/postSixWeekVisitorFollowupTaskOutcome";
import { recordSixWeekTaskOutcome } from "../../src/services/followups/sixWeekVisitorFollowupCommands";
import { applyActivityIntelligenceResolution } from "../../src/services/followups/applyActivityIntelligenceResolution";
import { getSixWeekVisitorFollowup } from "../../src/functions/getSixWeekVisitorFollowup";
import { getMinistryAreas } from "../../src/functions/getMinistryAreas";
import { readPastoralMinistryAreas } from "../../src/services/ministryAreas/readPastoralMinistryAreas";
import { postSixWeekVisitorFollowupOwner } from "../../src/functions/postSixWeekVisitorFollowupOwner";
import { readSixWeekVisitorFollowup } from "../../src/services/followups/readSixWeekVisitorFollowups";
import { readSixWeekOwnerOptions } from "../../src/services/followups/sixWeekVisitorFollowupCommands";
import { getSixWeekVisitorFollowupQueue } from "../../src/functions/getSixWeekVisitorFollowupQueue";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../src/config/entraSixWeekQueueAuthorization";
import { readSixWeekVisitorFollowupQueue } from "../../src/services/followups/readSixWeekVisitorFollowups";
import type { SixWeekFollowupEvent } from "../../src/domain/followups/projectSixWeekVisitorFollowup";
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

  // Exercise the real guarded HTTP queue with signed synthetic Entra
  // tokens and injected canonical records; no Azure or visitor data.
  const settings = {
    HOPE_API_KEY: "synthetic-ministry-api-key",
    FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION: "true",
    FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY: "true",
    HOPE_ENTRA_TENANT_ID: TENANT,
    HOPE_ENTRA_API_AUDIENCE: AUDIENCE,
    AUTH_MICROSOFT_ENTRA_ID_ID: CLIENT,
    HOPE_ENTRA_REQUIRED_SCOPES: "staff.access",
    HOPE_ENTRA_REQUIRED_ROLES: "",
    HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS: CLIENT
  };
  const previous = new Map(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  try {
    assert.equal(getEntraSixWeekQueueAuthorizationConfiguration({}), null);
    assert.throws(() => getEntraSixWeekQueueAuthorizationConfiguration({
      ...settings, FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION: "invalid"
    }));
    assert.throws(() => getEntraSixWeekQueueAuthorizationConfiguration({
      ...settings, HOPE_ENTRA_REQUIRED_SCOPES: "other.scope"
    }));
    assert.throws(() => getEntraSixWeekQueueAuthorizationConfiguration({
      ...settings, HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS: OTHER_CLIENT
    }));
    for (const roleLabel of ["Staff", "Ministry Leader", "Pastor"]) {
      const verified = await resolve(valid, [staff({ roleLabel })], areas);
      assert.equal(verified.result.active, true);
      for (const type of ["FOLLOWUP_ASSIGNED", "FOLLOWUP_UNASSIGNED"]) {
        const request = { headers: { "x-api-key": settings.HOPE_API_KEY, authorization: `Bearer ${valid}` },
          body: { v: 1, eventId: "evt-" + "c".repeat(32),
            visitorId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", type,
            occurredAt: new Date().toISOString(), source: { system: "synthetic", actorId: verified.result.verifiedStaffId },
            data: { assigneeId: "synthetic-staff-1" } } };
        const fail = async (): Promise<never> => { throw new Error("Ownership guard must run before dependencies"); };
        for (const handle of [postFormationEvent, postEngagementEvent]) {
          const context: any = { log: { warn() {}, error() {} } };
          await handle(context, request, { authorizeActor: fail, ensureTables: fail,
            recordFormation: fail, appendEngagement: fail, readRegistrationConsent: fail });
          assert.equal(context.res.status, 403, `${roleLabel}: ${type}`);
        }
      }
    }
    const events: SixWeekFollowupEvent[] = [];
    for (const [visitorId, ownerStaffId, areaId] of [
      ["queue-own", "synthetic-staff-1", "led-area"],
      ["queue-team", "another-staff", "led-area"],
      ["queue-other", "another-staff", "other-area"],
      ["queue-unscoped", null, null],
      ["queue-restricted", "another-staff", "other-area"],
      ["queue-unverified", "another-staff", "other-area"],
      ["queue-own-restricted", "synthetic-staff-1", "led-area"]
    ] as const) {
      events.push({
        visitorId, eventId: visitorId + "-start", actorId: "synthetic-system",
        occurredAt: "2026-11-01T12:00:00.000Z", type: "six_week_followup.plan_started",
        data: { firstVisitDate: "2026-11-01", ownerStaffId: null, contactConsent: true }
      });
      if (ownerStaffId && areaId) events.push({
        visitorId, eventId: visitorId + "-owner", actorId: "synthetic-pastor",
        occurredAt: "2026-11-01T13:00:00.000Z", type: "six_week_followup.owner_assigned",
        data: { ownerStaffId, responsibleMinistryAreaId: areaId }
      });
    }

    async function queueRequest(roleLabel: string, accessToken: string | null, extra = {},
        status: CanonicalStaffIdentity["status"] = "active") {
      const consentReads: string[] = [];
      const visitorReads: string[] = [];
      let planReads: number = 0;
      const context: any = { log: { error: () => undefined } };
      await getSixWeekVisitorFollowupQueue(context, {
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}), ...extra },
        query: { asOf: "2026-12-07", role: "pastor", staffId: "another-staff" },
        body: { role: "pastor" }
      }, {
        identity: {
          resolveSigningKey,
          readStaffDirectory: async () => [staff({ roleLabel, status })],
          readMinistryAreas: async () => areas
        },
        readQueue: (asOf, dependencies) => readSixWeekVisitorFollowupQueue(asOf, {
          ...dependencies,
          repository: {
            listAll: async () => { planReads++; return events; },
            listByVisitor: async () => []
          },
          readRegistrationConsent: async id => {
            consentReads.push(id);
            return id.endsWith("restricted") ? "declined" :
              id.endsWith("unverified") ? "unknown" : "granted";
          },
          getVisitor: async id => {
            visitorReads.push(id);
            return { visitorId: id, name: "Synthetic visitor", email: "synthetic@example.invalid",
              phone: "5550100", createdAt: "2026-11-01", updatedAt: "2026-11-01" };
          }
        })
      });
      return { response: context.res, consentReads, visitorReads, planReads };
    }

    const own = await queueRequest("Care Team Staff", valid);
    assert.equal(own.response.status, 200);
    assert.equal(own.response.body.count, 1);
    assert.equal(own.response.body.needsOwner, 0);
    assert.deepEqual(own.response.body.consentReview, { restrictedCount: 1, unverifiedCount: 0 });
    assert.deepEqual(own.visitorReads, ["queue-own"]);
    assert.deepEqual([...own.consentReads].sort(), ["queue-own", "queue-own-restricted"]);
    const led = await queueRequest("Ministry Leader", valid);
    assert.equal(led.response.status, 200);
    assert.equal(led.response.body.count, 2);
    assert.deepEqual([...led.visitorReads].sort(), ["queue-own", "queue-team"]);
    assert.deepEqual([...led.consentReads].sort(), ["queue-own", "queue-own-restricted", "queue-team"]);
    const all = await queueRequest("Pastor", valid);
    assert.equal(all.response.status, 200);
    assert.equal(all.response.body.count, 4);
    assert.equal(all.response.body.needsOwner, 1);
    assert.deepEqual(all.response.body.consentReview, { restrictedCount: 2, unverifiedCount: 1 });
    for (const denied of [
      await queueRequest("Admin", valid),
      await queueRequest("Pastor", null),
      await queueRequest("Pastor", valid, {}, "inactive"),
      await queueRequest("Care Team Staff", valid, { "x-hope-staff-actor-id": "another-staff" }),
      await queueRequest("Pastor", await token({ clientId: OTHER_CLIENT }))
    ]) {
      assert([401, 403].includes(denied.response.status));
      assert.equal(denied.planReads, 0);
      assert.equal(denied.visitorReads.length, 0);
      assert.equal(denied.consentReads.length, 0);
    }
    async function detail(roleLabel: string, visitorId: string, accessToken: string | null,
        options: { ownerFailure?: boolean; areaFailure?: boolean; consent?: "granted" | "declined" | "unknown" | "pending_verification" | "unavailable";
          status?: CanonicalStaffIdentity["status"] } = {}) {
      const context: any = { log: { error: () => undefined } };
      let consentReads = 0;
      let planReads = 0;
      let optionReads = 0;
      await getSixWeekVisitorFollowup(context, {
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
        params: { visitorId }, query: { includeOwnerOptions: "true", role: "pastor" }
      }, {
        identity: { resolveSigningKey,
          readStaffDirectory: async () => [staff({ roleLabel, status: options.status ?? "active" })],
          readMinistryAreas: async () => areas },
        resolveAdmin: async () => { throw new Error("Legacy admin resolver must not run"); },
        readPlan: (id, asOf, dependencies) => readSixWeekVisitorFollowup(id, asOf, {
          ...dependencies,
          repository: {
            listAll: async () => events,
            listByVisitor: async id => { planReads++; return events.filter(event => event.visitorId === id); }
          },
          readRegistrationConsent: async () => { consentReads++; return options.consent ?? "granted"; }
        }),
        readTaskCapability: (plan, actor) => readSixWeekTaskCapability(plan, actor, {
          readActor: async () => ({ staffId: actor.verifiedStaffId, status: "active", roleLabel }),
          readRegistrationConsent: async () => options.consent ?? "granted",
          readConsentAuthority: async () => ({
            status: "ready", state: { version: 1, revision: 1, effective: "granted", pending: null, evidenceId: "synthetic" }
          }),
          repository: {
            listByVisitor: async () => [], append: async () => false,
            recordConsentProtectedTaskOutcome: async () => "recorded"
          }
        }),
        readOwnerOptions: (plan, actorId, override, dependencies) => {
          optionReads++;
          if (options.ownerFailure) throw new Error("Synthetic owner authority unavailable");
          assert.equal(override, undefined);
          return readSixWeekOwnerOptions(plan, actorId, override, {
            ...dependencies, readRegistrationConsent: async () => "granted",
            readMinistryAreas: async () => areas,
            readStaffDirectory: async () => [
              staff({ roleLabel }),
              staff({ staffId: "team-staff", ministryAreaId: "led-area" }),
              staff({ staffId: "other-staff", ministryAreaId: "other-area" })
            ]
          });
        },
        readPastoralAreas: async () => {
          if (options.areaFailure) throw new Error("Synthetic area authority unavailable");
          return readPastoralMinistryAreas({
            readAreas: async () => areas.slice(0, 3),
            readStaff: async () => [staff({ roleLabel, ministryAreaId: "led-area" })]
          });
        }
      });
      return { response: context.res, consentReads, planReads, optionReads };
    }
    const ownDetail = await detail("Care Team Staff", "queue-own", valid);
    assert.equal(ownDetail.response.status, 200);
    assert.deepEqual(ownDetail.response.body.ownerOptions, []);
    assert.deepEqual(ownDetail.response.body.taskCapability, {
      expectedLastEventId: "queue-own-owner", expectedConsentRevision: 1,
      weekNumbers: [1, 2, 3, 4, 5, 6]
    });
    assert.equal(ownDetail.optionReads, 0);
    for (const denied of [
      await detail("Care Team Staff", "queue-other", valid),
      await detail("Ministry Leader", "queue-other", valid),
      await detail("Ministry Leader", "queue-unscoped", valid)
    ]) {
      assert.equal(denied.response.status, 404);
      assert.equal(denied.consentReads, 0);
      assert.equal(denied.optionReads, 0);
    }
    const ledDetail = await detail("Ministry Leader", "queue-own", valid);
    assert.equal(ledDetail.response.status, 200);
    assert.ok(ledDetail.response.body.taskCapability);
    assert.deepEqual(ledDetail.response.body.ownerOptions.map((x: { staffId: string }) => x.staffId), ["team-staff"]);
    const pastorDetail = await detail("Pastor", "queue-unscoped", valid);
    assert.equal(pastorDetail.response.status, 200);
    assert.equal(pastorDetail.response.body.ownerOptions.length, 3);
    assert.equal(pastorDetail.response.body.pastoralOversight, true);
    assert.equal(pastorDetail.response.body.pastoralOversightOnly, true);
    assert.equal(pastorDetail.response.body.requiresMinistryArea, true);
    assert.ok(pastorDetail.response.body.areaOptions.some((item: any) => item.ministryAreaId === "led-area"));
    assert.equal(ledDetail.response.body.pastoralOversight, undefined);
    assert.equal(ownDetail.response.body.pastoralOversight, undefined);
    const ownerUnavailable = await detail("Pastor", "queue-unscoped", valid, { ownerFailure: true });
    assert.equal(ownerUnavailable.response.status, 200);
    assert.equal(ownerUnavailable.response.body.pastoralOversight, true);
    assert.deepEqual(ownerUnavailable.response.body.ownerOptions, []);
    const areaUnavailable = await detail("Pastor", "queue-unscoped", valid, { areaFailure: true });
    assert.equal(areaUnavailable.response.status, 200);
    assert.equal(areaUnavailable.response.body.pastoralOversight, true);
    assert.deepEqual(areaUnavailable.response.body.areaOptions, []);
    assert.equal((await detail("Pastor", "queue-unscoped", valid, { consent: "declined" })).response.status, 500);
    assert.equal((await detail("Pastor", "queue-unscoped", valid, { consent: "unknown" })).response.status, 500);
    assert.equal((await detail("Pastor", "queue-unscoped", valid, { consent: "pending_verification" })).response.status, 500);
    assert.equal((await detail("Pastor", "queue-unscoped", valid, { consent: "unavailable" })).response.status, 500);
    assert.equal((await detail("Pastor", "queue-unscoped", valid, { status: "inactive" })).response.status, 403);
    assert.equal((await detail("Admin", "queue-unscoped", valid)).response.status, 403);
    events.push({
      visitorId: "queue-closed", eventId: "closed-start", actorId: "synthetic-system",
      occurredAt: "2026-11-01T12:00:00.000Z", type: "six_week_followup.plan_started",
      data: { firstVisitDate: "2026-11-01", ownerStaffId: null, contactConsent: true }
    }, {
      visitorId: "queue-closed", eventId: "closed-cancel", actorId: "synthetic-system",
      occurredAt: "2026-11-02T12:00:00.000Z", type: "six_week_followup.plan_cancelled",
      data: { reason: "Synthetic" }
    });
    const closedDetail = await detail("Pastor", "queue-closed", valid);
    assert.equal(closedDetail.response.status, 200);
    assert.equal(closedDetail.response.body.pastoralOversight, true);
    assert.equal(closedDetail.response.body.requiresMinistryArea, undefined);
    assert.deepEqual(closedDetail.response.body.ownerOptions, []);

    const previousRecoveryFlag = process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS;
    try {
      async function recoveryRead(roleLabel: string, accessToken: string | null,
          status: CanonicalStaffIdentity["status"] = "active", unavailable = false) {
        const context: any = { log: { error: () => undefined } };
        let recoveryReads = 0;
        let planReads = 0;
        await getSixWeekVisitorFollowup(context, {
          headers: { "x-api-key": settings.HOPE_API_KEY,
            ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
          params: { visitorId: "synthetic-historical-visitor" },
          query: { careSyncRecovery: "true", role: "pastor" }
        }, {
          identity: { resolveSigningKey,
            readStaffDirectory: async () => [staff({ roleLabel, status })],
            readMinistryAreas: async () => areas },
          readPlan: async () => { planReads++; return null; },
          readCareRecoveryStatus: async (id, actor) => {
            recoveryReads++;
            assert.equal(id, "synthetic-historical-visitor");
            assert.equal(actor.role, "pastor");
            if (unavailable) throw new Error("Synthetic storage outage");
            return { tasks: [{ weekNumber: 1, status: "pending", receipt: "pending", reviewRequired: true }] };
          }
        });
        return { response: context.res, recoveryReads, planReads };
      }

      process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS = "false";
      const disabled = await recoveryRead("Pastor", valid);
      assert.equal(disabled.response.status, 404);
      assert.equal(disabled.planReads, 1);
      assert.equal(disabled.recoveryReads, 0);

      process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS = "true";
      const authorized = await recoveryRead("Pastor", valid);
      assert.equal(authorized.response.status, 200);
      assert.deepEqual(authorized.response.body.careSyncRecovery, {
        tasks: [{ weekNumber: 1, status: "pending", receipt: "pending", reviewRequired: true }]
      });
      assert.equal(authorized.planReads, 0);
      assert.equal(authorized.recoveryReads, 1);
      for (const denied of [
        await recoveryRead("Ministry Leader", valid),
        await recoveryRead("Staff", valid),
        await recoveryRead("Admin", valid),
        await recoveryRead("Pastor", null),
        await recoveryRead("Pastor", valid, "inactive")
      ]) {
        assert([401, 403].includes(denied.response.status));
        assert.equal(denied.recoveryReads, 0);
        assert.equal(denied.planReads, 0);
      }
      const unavailable = await recoveryRead("Pastor", valid, "active", true);
      assert.equal(unavailable.response.status, 503);
      assert.equal(unavailable.response.body.error, "Care synchronization status unavailable");

      process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "false";
      try {
        const denied = await recoveryRead("Pastor", valid);
        assert.equal(denied.response.status, 403);
        assert.equal(denied.recoveryReads, 0);
        assert.equal(denied.planReads, 0);
      } finally {
        process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = settings.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION;
      }
    } finally {
      if (previousRecoveryFlag === undefined) delete process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS;
      else process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS = previousRecoveryFlag;
    }

    async function pastoralAreas(roleLabel: string, accessToken: string | null,
        status: CanonicalStaffIdentity["status"] = "active", unavailable = false) {
      const context: any = { log: { error: () => undefined } };
      let reads = 0;
      await getMinistryAreas(context, {
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}) },
        query: { view: "pastoral" }
      }, {
        identity: { resolveSigningKey, readStaffDirectory: async () => [staff({ roleLabel, status })],
          readMinistryAreas: async () => areas },
        readPastoralAreas: async () => {
          reads++;
          if (unavailable) throw new Error("Synthetic authority unavailable");
          return readPastoralMinistryAreas({
            readAreas: async () => areas.slice(0, 3),
            readStaff: async () => [
              staff({ ministryAreaId: "led-area" }),
              staff({ staffId: "inactive-staff", status: "inactive", ministryAreaId: "led-area" })
            ]
          });
        }
      });
      return { response: context.res, reads };
    }
    const pastorAreas = await pastoralAreas("Pastor", valid);
    assert.equal(pastorAreas.response.status, 200);
    const ledArea = pastorAreas.response.body.items.find((item: any) => item.ministryAreaId === "led-area");
    assert.deepEqual(Object.keys(ledArea).sort(), ["activeStaffCount", "displayName", "ministryAreaId"]);
    assert.equal(ledArea.activeStaffCount, 1);
    for (const denied of [await pastoralAreas("Admin", valid), await pastoralAreas("Ministry Leader", valid),
      await pastoralAreas("Staff", valid), await pastoralAreas("Pastor", null),
      await pastoralAreas("Pastor", valid, "inactive")]) {
      assert([401, 403].includes(denied.response.status));
      assert.equal(denied.reads, 0);
    }
    assert.equal((await pastoralAreas("Pastor", valid, "active", true)).response.status, 500);
    await assert.rejects(() => readPastoralMinistryAreas({
      readAreas: async () => [areas[0], areas[0]],
      readStaff: async () => []
    }), /authority unavailable/);
    process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "false";
    try {
      const legacyView = await pastoralAreas("Pastor", valid);
      assert.equal(legacyView.response.status, 404);
      assert.equal(legacyView.reads, 0);
    } finally {
      process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = settings.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION;
    }
    const noTokenDetail = await detail("Pastor", "queue-own", null);
    assert.equal(noTokenDetail.response.status, 401);
    assert.equal(noTokenDetail.planReads, 0);

    async function assignRequest(roleLabel: string, accessToken: string | null) {
      const context: any = { log: { error: () => undefined } };
      let commandCalls = 0;
      await postSixWeekVisitorFollowupOwner(context, {
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
          "x-admin-api-key": "synthetic-admin" },
        params: { visitorId: "queue-own" },
        body: { actorId: "forged", role: "pastor", administrativeOverrideVerified: true,
          ownerStaffId: "team-staff", responsibleMinistryAreaId: "led-area",
          expectedLastEventId: "queue-own-owner" }
      }, {
        identity: { resolveSigningKey,
          readStaffDirectory: async () => [staff({ roleLabel })], readMinistryAreas: async () => areas },
        resolveActor: async () => { throw new Error("Legacy actor resolver must not run"); },
        assignOwner: async (input, dependencies) => {
          commandCalls++;
          assert.equal(input.actorId, "synthetic-staff-1");
          assert.equal(input.administrativeOverrideVerified, undefined);
          assert.equal(input.responsibleMinistryAreaId, "led-area");
          assert.equal(input.expectedLastEventId, "queue-own-owner");
          assert.equal(dependencies?.trustedMinistryActor?.verifiedStaffId, "synthetic-staff-1");
          return { accepted: false, status: 409, error: "synthetic conflict" };
        }
      });
      return { response: context.res, commandCalls };
    }
    for (const denied of [await assignRequest("Care Team Staff", valid),
      await assignRequest("Admin", valid), await assignRequest("Pastor", null)]) {
      assert([401, 403].includes(denied.response.status));
      assert.equal(denied.commandCalls, 0);
    }
    for (const allowed of [await assignRequest("Pastor", valid), await assignRequest("Ministry Leader", valid)]) {
      assert.equal(allowed.response.status, 409);
      assert.equal(allowed.commandCalls, 1);
    }

    async function unscopedAssignment(areaId: string | undefined, options: {
      closed?: boolean; consent?: "granted" | "declined"; stale?: boolean; areaFailure?: boolean;
    } = {}) {
      const local = events.filter(event => event.visitorId === "queue-unscoped");
      if (options.closed) local.push({
        visitorId: "queue-unscoped", eventId: "closed-event", actorId: "synthetic-staff-1",
        occurredAt: "2026-11-02T12:00:00.000Z", type: "six_week_followup.plan_cancelled",
        data: { reason: "Synthetic" }
      });
      let writes = 0;
      const context: any = { log: { error: () => undefined } };
      await postSixWeekVisitorFollowupOwner(context, {
        headers: { "x-api-key": settings.HOPE_API_KEY, authorization: `Bearer ${valid}` },
        params: { visitorId: "queue-unscoped" },
        body: { ownerStaffId: "team-staff", responsibleMinistryAreaId: areaId,
          expectedLastEventId: options.stale ? "stale" : local[local.length - 1].eventId }
      }, {
        identity: { resolveSigningKey, readStaffDirectory: async () => [staff({ roleLabel: "Pastor" })] },
        assignOwner: (input, deps) => assignSixWeekFollowupOwner(input, {
          ...deps,
          readActor: async () => ({ staffId: "synthetic-staff-1", status: "active", roleLabel: "Pastor" }),
          readAssignee: async () => ({ staffId: "team-staff", status: "active", roleLabel: "Staff" }),
          readMinistryAreas: async () => {
            if (options.areaFailure) throw new Error("Synthetic area authority unavailable");
            return areas;
          },
          readRegistrationConsent: async () => options.consent ?? "granted",
          now: () => "2026-12-07T12:00:00.000Z",
          newEventId: () => "synthetic-owner-event",
          repository: {
            listByVisitor: async () => local,
            append: async () => { throw new Error("Legacy writer must not run"); },
            assignConsentProtectedOwner: async event => {
              writes++;
              local.push(event);
              return "claimed" as const;
            }
          }
        })
      });
      return { response: context.res, writes };
    }
    const assignedUnscoped = await unscopedAssignment("led-area");
    assert.equal(assignedUnscoped.response.status, 202);
    assert.equal(assignedUnscoped.writes, 1);
    assert.equal(assignedUnscoped.response.body.plan.responsibleMinistryAreaId, "led-area");
    for (const [areaId, options, status] of [
      [undefined, {}, 403], ["missing-area", {}, 403], ["inactive-area", {}, 403],
      ["led-area", { closed: true }, 409], ["led-area", { consent: "declined" }, 409],
      ["led-area", { stale: true }, 409], ["led-area", { areaFailure: true }, 503]
    ] as const) {
      const denied = await unscopedAssignment(areaId, options);
      assert.equal(denied.response.status, status);
      assert.equal(denied.writes, 0);
    }

    async function taskRequest(roleLabel: string, visitorId: string, accessToken: string | null,
        consent: "granted" | "declined" = "granted", conflict = false, syncFailure = false) {
      const context: any = { log: { error: () => undefined } };
      let reads = 0;
      let writes = 0;
      let careWrites = 0;
      const localEvents = [...events];
      await postSixWeekVisitorFollowupTaskOutcome(context, {
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
          "x-admin-api-key": "synthetic-admin" },
        params: { visitorId, weekNumber: "1" },
        body: { actorId: "forged", administrativeOverrideVerified: true,
          disposition: "completed", contactMethod: syncFailure ? "call" : "none", outcome: "Synthetic task",
          expectedLastEventId: visitorId + "-owner", expectedConsentRevision: 1 }
      }, {
        identity: { resolveSigningKey, readStaffDirectory: async () => [staff({ roleLabel })],
          readMinistryAreas: async () => areas },
        resolveActor: async () => { throw new Error("Legacy actor resolver must not run"); },
        command: (input, dependencies) => recordSixWeekTaskOutcome(input, {
          ...dependencies,
          readActor: async () => ({ staffId: "synthetic-staff-1", status: "active", roleLabel }),
          readRegistrationConsent: async () => consent,
          now: () => "2026-12-07T12:00:00.000Z",
          newEventId: () => "queue-task-1",
          recordCareEvent: async () => {
            careWrites++;
            if (syncFailure) throw new Error("Synthetic Care synchronization failure");
          },
          repository: {
            listByVisitor: async id => { reads++; return localEvents.filter(event => event.visitorId === id); },
            append: async () => { throw new Error("Legacy append must not run"); },
            recordConsentProtectedTaskOutcome: async (event, revision, consentRevision) => {
              writes++;
              assert.equal(event.actorId, "synthetic-staff-1");
              assert.equal(revision, visitorId + "-owner");
              assert.equal(consentRevision, 1);
              if (conflict) return "conflict";
              localEvents.push(event);
              return "recorded";
            }
          }
        })
      });
      return { response: context.res, reads, writes, careWrites };
    }
    const ownTask = await taskRequest("Care Team Staff", "queue-own", valid);
    assert.equal(ownTask.response.status, 202);
    assert.equal(ownTask.writes, 1);
    assert.equal(ownTask.response.body.plan.tasks[0].completedBy, "synthetic-staff-1");
    const pendingTask = await taskRequest("Care Team Staff", "queue-own", valid, "granted", false, true);
    assert.equal(pendingTask.response.status, 503);
    assert.equal(pendingTask.response.body.taskCommitted, true);
    assert.equal(pendingTask.response.body.careSynchronizationPending, true);
    assert.equal(pendingTask.writes, 1);
    assert.equal(pendingTask.careWrites, 1);
    for (const denied of [
      await taskRequest("Care Team Staff", "queue-other", valid),
      await taskRequest("Ministry Leader", "queue-team", valid),
      await taskRequest("Pastor", "queue-team", valid),
      await taskRequest("Pastor", "queue-unscoped", valid),
      await taskRequest("Admin", "queue-own", valid),
      await taskRequest("Care Team Staff", "queue-own", null)
    ]) {
      assert([401, 403, 404].includes(denied.response.status));
      assert.equal(denied.writes, 0);
      assert.equal(denied.careWrites, 0);
    }
    const declinedTask = await taskRequest("Care Team Staff", "queue-own", valid, "declined");
    assert.equal(declinedTask.response.status, 409);
    assert.equal(declinedTask.writes, 0);
    const staleTask = await taskRequest("Care Team Staff", "queue-own", valid, "granted", true);
    assert.equal(staleTask.response.status, 409);
    assert.equal(staleTask.careWrites, 0);
    const directBypass = await recordSixWeekTaskOutcome({
      visitorId: "queue-own", weekNumber: 1, disposition: "completed",
      contactMethod: "none", outcome: "Synthetic bypass", actorId: "synthetic-staff-1"
    }, { readActor: async () => { throw new Error("No unverified actor lookup"); } });
    assert.equal(directBypass.accepted, false);
    assert.equal(directBypass.status, 403);
    const alternate = await applyActivityIntelligenceResolution({
      visitorId: "queue-own", eventId: "synthetic-resolution", actorId: "synthetic-staff-1",
      type: "NEXT_STEP_COMPLETED", data: { nextStep: "Synthetic" }
    }, { repository: {
      listByVisitor: async () => { throw new Error("No legacy sync read"); },
      append: async () => { throw new Error("No legacy sync write"); }
    } });
    assert.equal(alternate.synced, false);

    async function manage(roleLabel: string, visitorId: string, accessToken: string | null,
        action: "start" | "pause" | "resume" | "cancel" | "historical",
        consent: "granted" | "declined" = "granted", stale = false, ownerStaffId?: string) {
      const context: any = { log: { error: () => undefined } };
      let writes = 0;
      let careWrites = 0;
      const local = action === "start" ? [] : events.filter(event => event.visitorId === visitorId);
      if (action === "resume") local.push({
        visitorId, eventId: "paused-revision", actorId: "synthetic-staff-1",
        occurredAt: "2026-11-02T12:00:00.000Z", type: "six_week_followup.plan_paused",
        data: { reason: "Synthetic pause" }
      });
      if (action === "historical") local.push({
        visitorId, eventId: "historical-revision", actorId: "synthetic-staff-1",
        occurredAt: "2026-11-02T12:00:00.000Z", type: "six_week_followup.task_completed",
        data: { weekNumber: 6, contactMethod: "call", outcome: "Synthetic historical contact" }
      });
      const identity = { resolveSigningKey, readStaffDirectory: async () => [staff({ roleLabel })],
        readMinistryAreas: async () => areas };
      const request = {
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
          "x-admin-api-key": "synthetic-admin" },
        params: { visitorId, weekNumber: "6" },
        body: { action, reason: "Synthetic reason", firstVisitDate: "2026-11-01",
          contactConsent: true, ownerStaffId, careOutcome: "closed", actorId: "forged",
          administrativeOverrideVerified: true }
      };
      const commands = {
        readActor: async () => ({ staffId: "synthetic-staff-1", status: "active" as const, roleLabel }),
        visitorExists: async () => true,
        readRegistrationConsent: async () => consent,
        now: () => "2026-12-07T12:00:00.000Z",
        newEventId: () => "management-event",
        recordCareEvent: async () => { careWrites++; },
        repository: {
          listByVisitor: async () => local,
          append: async (event: SixWeekFollowupEvent, revision?: string) => {
            writes++;
            assert.equal(event.actorId, "synthetic-staff-1");
            assert.equal(revision, local[local.length - 1].eventId);
            if (stale) return false;
            local.push(event);
            return true;
          },
          startConsentProtectedPlan: async (event: SixWeekFollowupEvent) => {
            writes++;
            assert.equal(event.actorId, "synthetic-staff-1");
            assert.equal(event.data.ownerStaffId, null);
            local.push(event);
            return "created" as const;
          },
          resumeConsentProtectedPlan: async (event: SixWeekFollowupEvent, revision?: string) => {
            writes++;
            assert.equal(revision, "paused-revision");
            if (stale) return "conflict" as const;
            local.push(event);
            return "recorded" as const;
          }
        }
      };
      if (action === "start") await postSixWeekVisitorFollowup(context, request, {
        identity, startFollowup: (input, deps) => startSixWeekVisitorFollowup(input, { ...commands, ...deps })
      });
      else if (action === "historical") await postSixWeekVisitorFollowupHistoricalCareOutcome(context, request, {
        identity, command: (input, deps) => confirmHistoricalSixWeekCareOutcome(input, { ...commands, ...deps })
      });
      else await postSixWeekVisitorFollowupStatus(context, request, {
        identity, command: (input, deps) => changeSixWeekFollowupStatus(input, { ...commands, ...deps })
      });
      return { response: context.res, writes, careWrites };
    }
    assert.equal((await manage("Pastor", "queue-new", valid, "start")).response.status, 201);
    for (const denied of [
      await manage("Care Team Staff", "queue-new", valid, "start"),
      await manage("Ministry Leader", "queue-new", valid, "start"),
      await manage("Pastor", "queue-new", valid, "start", "granted", false, "synthetic-staff-1"),
      await manage("Care Team Staff", "queue-other", valid, "pause"),
      await manage("Ministry Leader", "queue-other", valid, "cancel"),
      await manage("Pastor", "queue-team", valid, "resume"),
      await manage("Ministry Leader", "queue-team", valid, "historical"),
      await manage("Admin", "queue-own", valid, "pause"),
      await manage("Pastor", "queue-own", null, "cancel")
    ]) {
      assert([401, 403, 404].includes(denied.response.status));
      assert.equal(denied.writes, 0);
      assert.equal(denied.careWrites, 0);
    }
    assert.equal((await manage("Pastor", "queue-new", valid, "start", "declined")).response.status, 409);
    assert.equal((await manage("Care Team Staff", "queue-own", valid, "pause", "declined")).response.status, 202);
    assert.equal((await manage("Ministry Leader", "queue-team", valid, "cancel")).response.status, 202);
    assert.equal((await manage("Care Team Staff", "queue-own", valid, "resume")).response.status, 202);
    assert.equal((await manage("Care Team Staff", "queue-own", valid, "resume", "declined")).response.status, 409);
    assert.equal((await manage("Care Team Staff", "queue-own", valid, "pause", "granted", true)).response.status, 409);
    assert.equal((await manage("Care Team Staff", "queue-own", valid, "resume", "granted", true)).response.status, 409);
    const historical = await manage("Care Team Staff", "queue-own", valid, "historical");
    assert.equal(historical.response.status, 202);
    assert.equal(historical.writes, 1);

    const directoryCareStamp = "2026-11-01T12:00:00.000Z";
    const directoryCareProfiles: FunctionFormationProfileEntity[] = [
      ["directory-care-only", "synthetic-staff-1"], ["queue-own", "synthetic-staff-1"],
      ["directory-other", "another-staff"], ["directory-unverified", "synthetic-staff-1"],
      ["directory-terminal", "synthetic-staff-1"], ["directory-missing", "synthetic-staff-1"],
      ["directory-synthetic", "synthetic-staff-1"], ["directory-invalid", "synthetic-staff-1"],
      ["directory-ambiguous", "synthetic-staff-1"], ["directory-malformed", "synthetic-staff-1"]
    ].map(([id, owner]) => ({
      partitionKey: "VISITOR" as const, rowKey: id === "directory-malformed" ? "wrong-row" : id, visitorId: id, assignedTo: owner,
      lastFollowupAssignedAt: id === "directory-invalid" ? "invalid" : directoryCareStamp,
      ...(id === "directory-terminal" ? { lastFollowupOutcome: "closed" } : {})
    }));
    async function people(roleLabel: string, accessToken: string | null,
        visitorId: string | null, express = false, limit = "1", options: {
          duplicate?: boolean; failure?: boolean; inactive?: boolean; spoof?: boolean;
          areaRecords?: CanonicalMinistryArea[]
        } = {}) {
      const reads: string[] = [];
      let listReads = 0;
      let scopeReads = 0;
      const identity = { resolveSigningKey, readStaffDirectory: async () => [staff({
        roleLabel, status: options.inactive ? "inactive" : "active"
      })],
        readMinistryAreas: async () => options.areaRecords ?? areas };
      const scope = { repository: {
        listAll: async () => { scopeReads++; return events; },
        listByVisitor: async (id: string) => { scopeReads++; return events.filter(event => event.visitorId === id); }
      }, care: {
        listPage: async () => {
          if (options.failure) throw new Error("Synthetic Care authority unavailable");
          return { items: options.duplicate ? [...directoryCareProfiles, directoryCareProfiles[0]] : directoryCareProfiles, cursor: null };
        },
        readProfile: async (id: string) => {
          if (options.failure) throw new Error("Synthetic Care authority unavailable");
          return directoryCareProfiles.find(profile => profile.visitorId === id) ?? null;
        },
        verifyAssignment: async (profile: FunctionFormationProfileEntity) =>
          !["directory-unverified", "directory-ambiguous"].includes(profile.visitorId)
      } };
      const getRecord = async (id: string) => {
        reads.push(id);
        if (id === "directory-missing") return null;
        return { visitorId: id, name: id === "directory-synthetic" ? "Dummy Visitor" : "Synthetic person", email: "private@example.invalid",
          phone: "5550100", address1: "Synthetic address", birthday: "2000-01-01",
          createdAt: "2026-11-01", updatedAt: "2026-11-01" };
      };
      const listRecords = async () => {
        listReads++;
        const visitor = await getRecord("queue-other");
        assert(visitor);
        return { count: 100, items: [{ ...visitor, isConfiguredSynthetic: false }] };
      };
      const request: any = {
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
          ...(options.spoof ? { "x-hope-staff-actor-id": "another-staff" } : {}) },
        params: { id: visitorId, visitorId },
        query: { limit, role: "pastor", staffId: "another-staff", assignedVisitorIds: "queue-other", ledMinistryAreaIds: "led-area" }
      };
      const context: any = { log: { error: () => undefined } };
      if (express) {
        const repository = { getById: getRecord, list: listRecords } as unknown as VisitorsRepository;
        const res: any = { status: (status: number) => { context.res = { status }; return res; },
          json: (body: unknown) => { context.res.body = body; return res; } };
        if (visitorId === null) await createListVisitorsAdapter(repository, { identity, scope })(request, res);
        else await createGetVisitorAdapter(repository, { identity, scope })(request, res);
      } else if (visitorId === null) {
        await listVisitors(context, request, { identity, scope, getRecord, listRecords });
      } else {
        await getVisitor(context, request, { identity, scope, getRecord });
      }
      return { response: context.res, reads, listReads, scopeReads };
    }
    for (const express of [false, true]) {
      const ownPeople = await people("Care Team Staff", valid, null, express);
      assert.equal(ownPeople.response.status, 200);
      assert.equal(ownPeople.response.body.count, 3);
      assert.equal(ownPeople.response.body.items.length, 1);
      assert.deepEqual([...ownPeople.reads].sort(), ["directory-care-only", "directory-missing", "directory-synthetic", "queue-own", "queue-own-restricted"]);
      assert.equal(ownPeople.listReads, 0);
      assert.equal(ownPeople.response.body.items[0].email, undefined);
      const teamPeople = await people("Ministry Leader", valid, null, express);
      assert.equal(teamPeople.response.body.count, 4);
      assert.deepEqual([...teamPeople.reads].sort(), ["directory-care-only", "directory-missing", "directory-synthetic", "queue-own", "queue-own-restricted", "queue-team"]);
      const pastorPeople = await people("Pastor", valid, null, express);
      assert.equal(pastorPeople.response.body.count, 100);
      assert.equal(pastorPeople.scopeReads, 0);
      const ownPerson = await people("Care Team Staff", valid, "queue-own", express);
      assert.equal(ownPerson.response.status, 200);
      const basic = express ? ownPerson.response.body : ownPerson.response.body.visitor;
      assert.equal(basic.visitorId, "queue-own");
      for (const field of ["email", "phone", "address1", "birthday"]) assert.equal(basic[field], undefined);
      for (const role of ["Care Team Staff", "Ministry Leader"]) {
        const directory = await people(role, valid, null, express, "20");
        const ids = directory.response.body.items.map((item: { visitorId: string }) => item.visitorId);
        assert.equal(ids.filter((id: string) => id === "queue-own").length, 1);
        assert(ids.includes("directory-care-only"));
        assert(ids.includes("queue-own"));
        assert.equal(directory.response.body.count, ids.length);
        assert.deepEqual(ids, [...ids].sort());
        const careOnly = await people(role, valid, "directory-care-only", express);
        assert.equal(careOnly.response.status, 200);
        const identity = express ? careOnly.response.body : careOnly.response.body.visitor;
        assert.equal(identity.visitorId, "directory-care-only");
        for (const field of ["email", "phone", "address1", "birthday"]) assert.equal(identity[field], undefined);
        for (const id of ["directory-other", "directory-unverified", "directory-terminal",
          "directory-missing", "directory-synthetic", "directory-invalid", "directory-ambiguous",
          "directory-malformed"]) {
          assert.equal((await people(role, valid, id, express)).response.status, 404, id);
          assert(!ids.includes(id));
        }
      }
      for (const options of [{ duplicate: true }, { failure: true }]) {
        const failed = await people("Staff", valid, null, express, "20", options);
        assert.equal(failed.response.status, 500);
        assert.equal(failed.listReads, 0);
      }
      const failure = await people("Staff", valid, "directory-care-only", express, "1", { failure: true });
      assert.equal(failure.response.status, 500);
      assert.equal(failure.listReads, 0);
      for (const denied of [
        await people("Care Team Staff", valid, "queue-other", express),
        await people("Ministry Leader", valid, "queue-unscoped", express),
        await people("Care Team Staff", valid, "not-found", express)
      ]) {
        assert.equal(denied.response.status, 404);
        assert.equal(denied.reads.length, 0);
      }
      for (const denied of [
        await people("Pastor", null, null, express),
        await people("Admin", valid, "queue-own", express),
        await people("Staff", valid, "directory-care-only", express, "1", { inactive: true }),
        await people("Staff", valid, "directory-care-only", express, "1", { spoof: true })
      ]) {
        assert([401, 403].includes(denied.response.status));
        assert.equal(denied.reads.length, 0);
        assert.equal(denied.scopeReads, 0);
        assert.equal(denied.listReads, 0);
      }
    }
    directoryCareProfiles.push({
      partitionKey: "VISITOR", rowKey: "directory-led-care", visitorId: "directory-led-care",
      assignedTo: "another-staff", responsibleMinistryAreaId: "led-area",
      lastFollowupAssignedAt: directoryCareStamp
    });
    for (const express of [false, true]) {
      const leaderDirectory = await people("Ministry Leader", valid, null, express, "20");
      assert(leaderDirectory.response.body.items.some((item: { visitorId: string }) => item.visitorId === "directory-led-care"));
      const leaderDetail = await people("Ministry Leader", valid, "directory-led-care", express);
      assert.equal(leaderDetail.response.status, 200);
      const person = express ? leaderDetail.response.body : leaderDetail.response.body.visitor;
      assert.equal(person.email, undefined);
      assert.equal((await people("Staff", valid, "directory-led-care", express)).response.status, 404);
      assert.equal((await people("Ministry Leader", valid, "directory-led-care", express, "1",
        { areaRecords: [area("led-area", { leaderStaffIds: [] })] })).response.status, 404);
    }

    async function compositeRead(roleLabel: string, accessToken: string | null, spoof = false) {
      const identity = { resolveSigningKey, readStaffDirectory: async () => [staff({ roleLabel })],
        readMinistryAreas: async () => areas };
      const req: any = {
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
          ...(spoof ? { "x-hope-staff-actor-id": "another-staff" } : {}),
          "x-admin-api-key": "synthetic-admin" },
        params: { id: "queue-own" },
        query: { role: "pastor", assignedVisitorIds: "queue-own" }
      };
      return { identity, req };
    }
    for (const [role, accessToken, spoof, status] of [
      ["Care Team Staff", valid, false, 403],
      ["Ministry Leader", valid, false, 403],
      ["Admin", valid, false, 403],
      ["Pastor", null, false, 401],
      ["Pastor", valid, true, 403]
    ] as const) {
      const { identity, req } = await compositeRead(role, accessToken, spoof);
      let reads = 0;
      const fail = async () => { reads++; throw new Error("Denied composite read must not reach storage"); };
      for (const handler of [getVisitorSummary, getVisitorFormationProfile, getVisitorActivityInsights]) {
        const context: any = { log: { error: () => undefined } };
        await handler(context, req, { identity });
        assert.equal(context.res.status, status);
      }
      const card: any = { log: { error: () => undefined } };
      await getVisitorDashboardCard(card, req, { identity, readCard: fail });
      assert.equal(card.res.status, status);
      const aggregate: any = { log: { error: () => undefined } };
      await handlePhase4AggregationRead(aggregate, req, x => ({ aggregate: x }), { identity, readAggregate: fail });
      assert.equal(aggregate.res.status, status);
      const response: any = {};
      const res: any = { status: (code: number) => { response.status = code; return res; },
        json: (body: unknown) => { response.body = body; return res; } };
      const next = (error: unknown) => { throw error; };
      await createGetVisitorSummaryAdapter({ identity })(req, res, next);
      assert.equal(response.status, status);
      await createGetVisitorDashboardCardAdapter({ identity, readCard: fail })(req, res);
      assert.equal(response.status, status);
      await createGetVisitorFormationProfileAdapter({ readByMemberId: fail } as any, { identity })(req, res);
      assert.equal(response.status, status);
      await respondWithPhase4Aggregate(req, res, next, x => ({ aggregate: x }), { identity, readAggregate: fail });
      assert.equal(response.status, status);
      assert.equal(reads, 0);
    }
    const pastorComposite = await compositeRead("Pastor", valid);
    assert.deepEqual(await authorizeCompositePersonRead(pastorComposite.req, pastorComposite), { ok: true, enforced: true });
    let aggregateReads = 0;
    const readSyntheticAggregate = (async (id: string) => {
      aggregateReads++;
      assert.equal(id, "queue-own");
      return { visitorId: id };
    }) as typeof import("../../src/services/aggregation/readPhase4Aggregate").readPhase4Aggregate;
    const pastorAggregate: any = { log: { error: () => undefined } };
    await handlePhase4AggregationRead(pastorAggregate, pastorComposite.req, x => ({ aggregate: x }),
      { identity: pastorComposite.identity, readAggregate: readSyntheticAggregate });
    assert.equal(pastorAggregate.res.status, 200);
    assert.equal(aggregateReads, 1);

    const previousHistoryFlag = process.env.FEATURE_PERMANENT_VISITOR_REGISTRATION_HISTORY;
    const previousCareFlag = process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
    process.env.FEATURE_PERMANENT_VISITOR_REGISTRATION_HISTORY = "true";
    process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = "true";
    try {
      const stamp = "2026-11-01T12:00:00.000Z";
      const sample: VisitorRegistrationFamilyHistoryResult = {
        status: "ready", registrationCount: 1, truncated: false,
        items: [{
          submissionId: "11111111-1111-4111-8111-111111111111", serviceId: "visit-2026-11-01",
          recordedAt: stamp, visitType: "first", churchHome: "looking", interests: ["prayer"],
          invitedBy: "Synthetic Inviter", contactConsentAtRegistration: true,
          familyAttendance: { status: "recorded", recordedAt: stamp, childCount: 1,
            children: [{ firstName: "Synthetic Child", ageGroup: "6-11" }],
            purpose: "general_church_attendance", relationshipStatus: "guardian_declared_unverified" }
        }]
      };
      async function registration(roleLabel: string, accessToken: string | null, id: string,
          spoof = false, consent: "granted" | "declined" = "declined") {
        const calls = { profile: 0, scope: 0, history: 0, consent: 0, care: 0, legacy: 0 };
        const identity = { resolveSigningKey, readStaffDirectory: async () => [staff({ roleLabel })],
          readMinistryAreas: async () => areas };
        const scope = { repository: {
          listAll: async () => { throw new Error("Unexpected full assignment scan"); },
          listByVisitor: async (visitorId: string) => { calls.scope++; return events.filter(event => event.visitorId === visitorId); }
        } };
        const context: any = {};
        await getVisitorRegistrationHistory(context, {
          method: "GET", params: { id },
          headers: { "x-api-key": settings.HOPE_API_KEY,
            ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
            ...(spoof ? { "x-hope-staff-actor-id": "another-staff" } : {}) },
          query: { role: "pastor", assignedVisitorIds: id }
        }, {
          identity, scope,
          getRecord: async visitorId => {
            calls.profile++;
            if (visitorId === "missing-profile") return null;
            return { visitorId, name: "Synthetic Visitor", createdAt: stamp, updatedAt: stamp };
          },
          readStaff: async () => { calls.legacy++; throw new Error("Legacy actor fallback"); },
          readHistory: async () => { calls.history++; return sample; },
          readConsent: async () => { calls.consent++; return consent; },
          readCareAuthority: async () => { calls.care++; throw new Error("Synthetic unavailable"); }
        });
        assert.equal(context.res.headers["cache-control"], "no-store");
        assert.equal(calls.legacy, 0);
        return { response: context.res, calls };
      }
      const pastor = await registration("Pastor", valid, "queue-other");
      assert.equal(pastor.response.status, 200);
      assert.equal(pastor.response.body.childDetailsVisible, true);
      assert.equal(pastor.response.body.history.items[0].familyAttendance.children[0].firstName, "Synthetic Child");
      assert.equal(pastor.response.body.currentConsent, "declined");
      assert.equal(pastor.calls.scope, 0);
      for (const [role, id] of [["Care Team Staff", "queue-own"], ["Ministry Leader", "queue-team"]]) {
        const scoped = await registration(role, valid, id, false, "granted");
        assert.equal(scoped.response.status, 200);
        assert.equal(scoped.response.body.childDetailsVisible, false);
        const item = scoped.response.body.history.items[0];
        assert.equal(item.familyAttendance.childCount, 1);
        assert.equal(item.familyAttendance.children, undefined);
        assert.equal(item.churchHome, null);
        assert.deepEqual(item.interests, []);
        assert.equal(item.invitedBy, null);
        assert.equal(scoped.response.body.sixWeekEnrollment, undefined);
        assert.equal(scoped.response.body.careAssignment, undefined);
        assert.equal(scoped.calls.care, 0);
        assert.equal(scoped.calls.history, 1);
      }
      for (const denied of [
        await registration("Staff", valid, "queue-other"),
        await registration("Staff", valid, "directory-care-only"),
        await registration("Ministry Leader", valid, "queue-unscoped"),
        await registration("Ministry Leader", valid, "queue-other"),
        await registration("Pastor", valid, "missing-profile")
      ]) {
        assert.equal(denied.response.status, 404);
        assert.equal(denied.calls.history + denied.calls.consent + denied.calls.care, 0);
      }
      for (const denied of [
        await registration("Pastor", null, "queue-own"),
        await registration("Pastor", valid, "queue-own", true),
        await registration("Admin", valid, "queue-own")
      ]) {
        assert([401, 403].includes(denied.response.status));
        assert.equal(denied.calls.profile + denied.calls.scope + denied.calls.history + denied.calls.consent, 0);
      }
    } finally {
      if (previousHistoryFlag === undefined) delete process.env.FEATURE_PERMANENT_VISITOR_REGISTRATION_HISTORY;
      else process.env.FEATURE_PERMANENT_VISITOR_REGISTRATION_HISTORY = previousHistoryFlag;
      if (previousCareFlag === undefined) delete process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
      else process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = previousCareFlag;
    }

    const careStamp = "2026-11-01T12:00:00.000Z";
    const careProfiles: FunctionFormationProfileEntity[] = [
      ["care-own", "synthetic-staff-1"], ["care-own-second", "synthetic-staff-1"],
      ["care-other", "another-staff"], ["care-unverified", "synthetic-staff-1"],
      ["care-terminal", "synthetic-staff-1"], ["care-synthetic", "synthetic-staff-1"]
    ].map(([id, owner]) => ({
      partitionKey: "VISITOR" as const, rowKey: id, visitorId: id, assignedTo: owner,
      lastFollowupAssignedAt: careStamp, lastFollowupOutcomeNotes: "Synthetic private notes",
      ...(id === "care-terminal" ? { lastFollowupOutcome: "closed", lastFollowupOutcomeAt: careStamp } : {})
    }));
    async function careRead(kind: "list" | "detail" | "summary" | "export", roleLabel: string,
        accessToken: string | null, id = "care-own", spoof = false, cursor?: string,
        areaRecords: CanonicalMinistryArea[] = areas) {
      const calls = { pages: 0, profiles: 0, receipts: [] as string[], visitors: [] as string[] };
      const identity = { resolveSigningKey, readStaffDirectory: async () => [staff({ roleLabel })],
        readMinistryAreas: async () => areaRecords };
      const scope = {
        listPage: async () => { calls.pages++; return { items: careProfiles, cursor: null }; },
        readProfile: async (visitorId: string) => { calls.profiles++; return careProfiles.find(x => x.visitorId === visitorId) ?? null; },
        verifyAssignment: async (profile: FunctionFormationProfileEntity) => {
          calls.receipts.push(profile.visitorId); return !["care-unverified", "care-area-unverified"].includes(profile.visitorId);
        },
        readVisitor: async (visitorId: string) => {
          calls.visitors.push(visitorId);
          return { visitorId, name: visitorId === "care-synthetic" ? "Dummy Visitor Care" : "Sample Person",
            email: visitorId === "care-synthetic" ? "test@example.com" : "sample@example.org",
            createdAt: careStamp, updatedAt: careStamp };
        }
      };
      const req: any = { params: { visitorId: id }, query: { limit: "1", responsibleMinistryAreaId: "led-area",
        ledMinistryAreaIds: "led-area", ...(cursor ? { cursor } : {}) },
        headers: { "x-api-key": settings.HOPE_API_KEY,
          ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
          ...(spoof ? { "x-hope-staff-actor-id": "another-staff" } : {}) } };
      const context: any = { log: { error: () => undefined } };
      if (kind === "list") await getCareCandidates(context, req, { identity, scope });
      else if (kind === "detail") await getCareCandidate(context, req, { identity, scope });
      else if (kind === "summary") await getCareSummary(context, req, { identity, scope });
      else await getCareExport(context, req, { identity });
      return { response: context.res, calls };
    }
    for (const role of ["Care Team Staff", "Ministry Leader"]) {
      const list = await careRead("list", role, valid);
      assert.equal(list.response.status, 200);
      assert.equal(list.response.body.count, 1);
      assert.equal(list.response.body.summary.totalCandidates, 2);
      assert.equal(list.response.body.items[0].assignedTo, "synthetic-staff-1");
      assert.equal(list.response.body.items[0].canonicalRiskScore, undefined);
      assert.equal(list.response.body.items[0].lastFollowupOutcomeNotes, undefined);
      assert(!list.calls.receipts.includes("care-other"));
      assert(!list.calls.receipts.includes("care-terminal"));
      assert(!list.calls.visitors.includes("care-unverified"));
      const next = await careRead("list", role, valid, "care-own", false, list.response.body.nextCursor);
      assert.equal(next.response.status, 200);
      assert.equal(next.response.body.count, 1);
      assert.notEqual(next.response.body.items[0].visitorId, list.response.body.items[0].visitorId);
      const summary = await careRead("summary", role, valid);
      assert.equal(summary.response.body.summary.totalCandidates, 2);
      assert.equal((await careRead("detail", role, valid)).response.status, 200);
      for (const id of ["care-other", "care-unverified", "care-terminal", "missing", "care-synthetic"]) {
        const denied = await careRead("detail", role, valid, id);
        assert.equal(denied.response.status, 404);
      }
      assert.equal((await careRead("export", role, valid)).response.status, 403);
      assert.equal((await careRead("list", role, valid, "care-own", false, "care-other")).response.status, 400);
    }
    for (const [id, areaId] of [
      ["care-led", "led-area"], ["care-cross-area", "other-area"],
      ["care-inactive-area", "inactive-area"], ["care-duplicate-area", "ambiguous-area"],
      ["care-malformed-area", " led-area"], ["care-no-area", ""],
      ["care-area-unverified", "led-area"]
    ]) {
      careProfiles.push({
        partitionKey: "VISITOR", rowKey: id, visitorId: id, assignedTo: "another-staff",
        responsibleMinistryAreaId: areaId, lastFollowupAssignedAt: careStamp
      });
    }
    const ledList = await careRead("list", "Ministry Leader", valid);
    assert.equal(ledList.response.body.summary.totalCandidates, 3);
    assert.equal((await careRead("summary", "Ministry Leader", valid)).response.body.summary.totalCandidates, 3);
    const ledCareDetail = await careRead("detail", "Ministry Leader", valid, "care-led");
    assert.equal(ledCareDetail.response.status, 200);
    assert(!JSON.stringify(ledCareDetail.response.body).includes("Synthetic private notes"));
    assert(!JSON.stringify(ledCareDetail.response.body).includes("sample@example.org"));
    assert.equal((await careRead("detail", "Staff", valid, "care-led")).response.status, 404);
    for (const id of ["care-cross-area", "care-inactive-area", "care-duplicate-area", "care-malformed-area", "care-no-area", "care-area-unverified"]) {
      assert.equal((await careRead("detail", "Ministry Leader", valid, id)).response.status, 404, id);
    }
    assert.equal((await careRead("detail", "Ministry Leader", valid, "care-led", false, undefined,
      [area("led-area", { leaderStaffIds: [] })])).response.status, 404);
    assert.equal((await careRead("detail", "Ministry Leader", valid, "care-led", false, undefined,
      [area("led-area", { status: "inactive" })])).response.status, 404);
    assert.equal((await careRead("detail", "Ministry Leader", valid, "care-led", false, undefined,
      [area("led-area"), area("led-area")])).response.status, 404);
    for (const kind of ["list", "detail", "summary", "export"] as const) {
      for (const denied of [await careRead(kind, "Admin", valid), await careRead(kind, "Pastor", null),
        await careRead(kind, "Pastor", valid, "care-own", true)]) {
        assert([401, 403].includes(denied.response.status));
        assert.equal(denied.calls.pages + denied.calls.profiles + denied.calls.receipts.length + denied.calls.visitors.length, 0);
      }
    }
    const pastorCare = await authorizeCareRead({ headers: { "x-api-key": settings.HOPE_API_KEY,
      authorization: `Bearer ${valid}` } }, { identity: { resolveSigningKey, readStaffDirectory: async () => [staff({ roleLabel: "Pastor" })] } });
    assert(pastorCare.ok && pastorCare.actor?.role === "pastor");

    const oldCare = process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
    const oldCutover = process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER;
    process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = "true";
    process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER = careStamp;
    try {
      const operationId = "11111111-1111-4111-8111-111111111111";
      async function careMutation(kind: "assign" | "unassign" | "bulkAssign" | "bulkUnassign",
          roleLabel: string, accessToken: string | null, options: {
            spoof?: boolean; disabled?: boolean; stale?: boolean; inactiveTarget?: boolean;
            invalidOperation?: boolean; duplicate?: boolean; mismatch?: boolean;
            areaId?: string; areaRecords?: CanonicalMinistryArea[];
            legacyAllowed?: boolean; legacyHeader?: boolean
          } = {}) {
        const calls = { legacy: 0, visitor: 0, reads: 0, writes: 0, sync: 0, verify: 0, removals: 0, bulk: 0 };
        const actorId = "synthetic-staff-1", assignedTo = "target-staff", visitorId = "care-own";
        const identity = { resolveSigningKey, readStaffDirectory: async () => [
          staff({ roleLabel }), staff({ staffId: assignedTo, roleLabel: "Staff", status: options.inactiveTarget ? "inactive" : "active",
            entraTenantId: null, entraObjectId: null })
        ], readMinistryAreas: async () => options.areaRecords ?? areas };
        const req: any = { params: { visitorId }, body: { assignedTo, visitorIds: [visitorId],
          eventId: options.invalidOperation ? "invalid" : operationId, expectedConsentRevision: 1,
          actorId: "spoofed-body", role: "pastor",
          ...(options.areaId !== undefined ? { responsibleMinistryAreaId: options.areaId } : {}) },
          headers: { "x-api-key": settings.HOPE_API_KEY,
            ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
            ...(options.legacyHeader ? { "x-hope-staff-actor-id": actorId } : {}),
            ...(options.spoof ? { "x-hope-staff-actor-id": "another-staff" } : {}) } };
        const context: any = { log: { warn: () => undefined, error: () => undefined } };
        const legacy = async () => { calls.legacy++; throw new Error("Legacy fallback"); };
        const legacyActor = async () => {
          if (!options.legacyAllowed) return legacy();
          calls.legacy++;
          return { ok: true as const, actor: staff({ roleLabel: "Pastor" }) };
        };
        const legacyAssignee = async () => {
          if (!options.legacyAllowed) return legacy();
          calls.legacy++;
          return { ok: true as const, assignee: staff({ staffId: assignedTo, roleLabel: "Pastor" }) };
        };
        const getVisitor = async (id: string) => { calls.visitor++; return { visitorId: id, name: "Sample Person", createdAt: careStamp, updatedAt: careStamp }; };
        if (kind === "assign") {
          await postCareCandidateAssign(context, req, {
            identity, requireActor: legacyActor, requireAssignee: legacyAssignee, getVisitor,
            protectedRepository: {
              read: async () => { calls.reads++; return { status: "ready", state: {
                version: 1, revision: options.stale ? 2 : 1, effective: "granted", pending: null, evidenceId: "synthetic-evidence"
              } }; },
              appendStaffCareAssignment: async (id, command) => {
                calls.writes++;
                assert.equal(id, visitorId);
                assert.deepEqual(command, { operationId, actorId, assigneeId: assignedTo, expectedRevision: 1,
                  ...(options.areaId !== undefined ? { responsibleMinistryAreaId: options.areaId } : {}) });
                return { status: "committed", assignment: { visitorId, operationId, actorId,
                  assigneeId: assignedTo, expectedRevision: 1, occurredAt: careStamp, consentOperationId: "synthetic-consent",
                  ...(options.areaId !== undefined ? { responsibleMinistryAreaId: options.areaId } : {}) } };
              }
            },
            synchronizeAssignment: async (id, op) => {
              calls.sync++; assert.equal(id, visitorId); assert.equal(op, operationId);
              return { accepted: true, id: op, visitorId, type: "FOLLOWUP_ASSIGNED", occurredAt: careStamp, rowKey: op,
                profile: { partitionKey: "VISITOR", rowKey: visitorId, visitorId,
                  assignedTo: options.mismatch ? "another-staff" : assignedTo, lastFollowupAssignedAt: careStamp,
                  ...(options.areaId !== undefined ? { responsibleMinistryAreaId: options.areaId } : {}) } };
            },
            verifyAssignment: async () => { calls.verify++; return true; }
          });
        } else if (kind === "unassign") {
          await postCareCandidateUnassign(context, req, { identity, getVisitor,
            ensureTables: async () => undefined,
            recordEvent: async envelope => {
              calls.removals++;
              const event = envelope as { visitorId: string; type: string; eventId: string; source: { actorId: string } };
              assert.equal(event.visitorId, visitorId);
              assert.equal(event.type, "FOLLOWUP_UNASSIGNED");
              assert.equal(event.eventId, operationId);
              assert.equal(event.source.actorId, actorId);
              return { accepted: !options.duplicate, id: operationId, visitorId, type: event.type,
                occurredAt: careStamp, rowKey: operationId, profile: { partitionKey: "VISITOR",
                  rowKey: visitorId, visitorId, assignedTo: options.mismatch ? "another-staff" : null } };
            }
          });
        } else {
          const bulk = () => { calls.bulk++; throw new Error("Legacy bulk writer"); };
          if (kind === "bulkAssign") await postCareCandidateAssignBulk(context, req, { identity, requireActor: legacy,
            requireAssignee: legacy, getVisitor, getTable: bulk });
          else await postCareCandidateUnassignBulk(context, req, { identity, requireActor: legacy, getVisitor, getTable: bulk });
        }
        return { response: context.res, calls };
      }
      const assigned = await careMutation("assign", "Pastor", valid);
      assert.equal(assigned.response.status, 200);
      assert.equal(assigned.calls.writes, 1);
      assert.equal(assigned.calls.sync, 1);
      assert.equal(assigned.calls.verify, 1);
      assert.equal(assigned.calls.legacy, 0);
      const areaAssigned = await careMutation("assign", "Pastor", valid, { areaId: "led-area" });
      assert.equal(areaAssigned.response.status, 200);
      assert.equal(areaAssigned.calls.writes, 1);
      assert.equal(areaAssigned.calls.sync, 1);
      for (const [role, accessToken] of [
        ["Ministry Leader", valid], ["Staff", valid], ["Pastor", null],
        ["Pastor", "invalid.token.value"]
      ] as const) {
        const denied = await careMutation("assign", role, accessToken, { areaId: "led-area" });
        assert([401, 403].includes(denied.response.status));
        assert.equal(Object.values(denied.calls).reduce((sum, count) => sum + count, 0), 0);
      }
      process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "false";
      try {
        for (const legacyHeader of [false, true]) {
          const denied = await careMutation("assign", "Pastor", null,
            { areaId: "led-area", legacyAllowed: true, legacyHeader });
          assert.equal(denied.response.status, 403);
          assert.equal(Object.values(denied.calls).reduce((sum, count) => sum + count, 0), 0);
        }
        const legacyAssignment = await careMutation("assign", "Pastor", null,
          { legacyAllowed: true, legacyHeader: true });
        assert.equal(legacyAssignment.response.status, 200);
        assert.equal(legacyAssignment.calls.legacy, 2);
        assert.equal(legacyAssignment.calls.writes, 1);
        assert.equal(legacyAssignment.calls.sync, 1);
      } finally {
        process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = settings.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION;
      }
      process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "invalid";
      try {
        const denied = await careMutation("assign", "Pastor", valid, { areaId: "led-area", legacyAllowed: true });
        assert.equal(denied.response.status, 500);
        assert.equal(Object.values(denied.calls).reduce((sum, count) => sum + count, 0), 0);
      } finally {
        process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = settings.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION;
      }
      for (const options of [
        { areaId: "inactive-area" }, { areaId: "ambiguous-area" },
        { areaId: "missing-area" }, { areaId: " led-area" },
        { areaId: "led-area", areaRecords: [area("led-area"), area(" led-area")] }
      ]) {
        const denied = await careMutation("assign", "Pastor", valid, options);
        assert.equal(denied.response.status, 400);
        assert.equal(denied.calls.writes, 0);
      }
      for (const [options, status] of [[{ stale: true }, 409], [{ inactiveTarget: true }, 400], [{ invalidOperation: true }, 400]] as const) {
        const denied = await careMutation("assign", "Pastor", valid, options);
        assert.equal(denied.response.status, status);
        assert.equal(denied.calls.writes, 0);
      }
      const mismatch = await careMutation("assign", "Pastor", valid, { mismatch: true });
      assert.equal(mismatch.response.status, 409);
      assert.equal(mismatch.calls.writes, 1);
      for (const kind of ["assign", "unassign", "bulkAssign", "bulkUnassign"] as const) {
        for (const denied of [await careMutation(kind, "Pastor", null), await careMutation(kind, "Pastor", valid, { spoof: true }),
          await careMutation(kind, "Ministry Leader", valid), await careMutation(kind, "Staff", valid),
          await careMutation(kind, "Admin", valid)]) {
          assert([401, 403].includes(denied.response.status));
          assert.equal(Object.values(denied.calls).reduce((sum, count) => sum + count, 0), 0);
        }
      }
      const removed = await careMutation("unassign", "Pastor", valid);
      assert.equal(removed.response.status, 200);
      assert.equal(removed.calls.removals, 1);
      assert.equal((await careMutation("unassign", "Pastor", valid, { duplicate: true })).response.status, 409);
      assert.equal((await careMutation("unassign", "Pastor", valid, { invalidOperation: true })).response.status, 400);
      for (const kind of ["bulkAssign", "bulkUnassign"] as const) {
        const held = await careMutation(kind, "Pastor", valid);
        assert.equal(held.response.status, 503);
        assert.equal(Object.values(held.calls).reduce((sum, count) => sum + count, 0), 0);
      }
      process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = "false";
      const unavailable = await careMutation("assign", "Pastor", valid);
      assert.equal(unavailable.response.status, 503);
      assert.equal(unavailable.calls.writes, 0);
      const unavailableArea = await careMutation("assign", "Pastor", valid, { areaId: "led-area" });
      assert.equal(unavailableArea.response.status, 503);
      assert.equal(Object.values(unavailableArea.calls).reduce((sum, count) => sum + count, 0), 0);
    } finally {
      if (oldCare === undefined) delete process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT;
      else process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT = oldCare;
      if (oldCutover === undefined) delete process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER;
      else process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER = oldCutover;
    }

    process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "false";
    assert.deepEqual(await authorizeCareRead({}), { ok: true, actor: null });
    assert.deepEqual(await authorizeCompositePersonRead({}, {}), { ok: true, enforced: false });
    const legacy = await queueRequest("Staff", null);
    assert.equal(legacy.response.status, 200);
    assert.equal(legacy.response.body.count, 4);
    for (const express of [false, true]) {
      const legacyList = await people("Staff", null, null, express);
      assert.equal(legacyList.response.status, 200);
      assert.equal(legacyList.response.body.count, 100);
      assert.equal(legacyList.listReads, 1);
      assert.equal(legacyList.scopeReads, 0);
      const legacyDetail = await people("Staff", null, "directory-other", express);
      assert.equal(legacyDetail.response.status, 200);
      const visitor = express ? legacyDetail.response.body : legacyDetail.response.body.visitor;
      assert.equal(visitor.email, "private@example.invalid");
      assert.equal(legacyDetail.scopeReads, 0);
    }
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  console.log("resolveTrustedMinistryAuthorizationContext.test.ts passed");
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
