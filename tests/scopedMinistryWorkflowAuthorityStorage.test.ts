import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createIsolatedVisitorTestTable } from "./permanentVisitorIsolatedTestTable";
import { StaffEventsRepository } from "../src/repositories/staffEventsRepository";
import { getVisitorJourney } from "../src/functions/getVisitorJourney";
import { getVisitorFormationEvents } from "../src/functions/getVisitorFormationEvents";
import { getOpportunityWorklist } from "../src/functions/getOpportunityWorklist";
import { getActivityIntelligence } from "../src/functions/getActivityIntelligence";
import { postFormationEvent } from "../src/functions/postFormationEvent";
import { postEngagementEvent } from "../src/functions/postEngagementEvent";
import { createGetVisitorJourneyAdapter } from "../src/routes/visitors/createGetVisitorJourneyAdapter";
import { formationEventsRouter } from "../src/routes/formationEvents";
import { formationRouter } from "../src/routes/formation";
import { engagementsRouter } from "../src/routes/engagements";
import express from "express";
import type { AddressInfo } from "node:net";
import type { CanonicalStaffIdentity } from "../src/domain/staff/projectStaffDirectory";

test("trusted ministry reads and next-step writes use isolated storage", async () => {
  const visitors = createIsolatedVisitorTestTable("Visitors");
  const followups = createIsolatedVisitorTestTable("VisitorFollowupEvents");
  const staffTable = createIsolatedVisitorTestTable("StaffEvents");
  const profiles = createIsolatedVisitorTestTable(process.env.FORMATION_PROFILES_TABLE || "devFormationProfiles");
  const visitorId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const env = {
    HOPE_API_KEY: "synthetic-workflow-key",
    HOPE_SYNTHETIC_VISITOR_IDS: visitorId,
    FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION: "true",
    FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY: "false",
    FEATURE_PERMANENT_VISITOR_CONSENT_GUARD: "false",
    FEATURE_PHASE5_COMMUNICATIONS: "false",
    HOPE_ENTRA_TENANT_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    HOPE_ENTRA_API_AUDIENCE: "api://synthetic-workflow",
    AUTH_MICROSOFT_ENTRA_ID_ID: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    HOPE_ENTRA_REQUIRED_SCOPES: "staff.access",
    HOPE_ENTRA_REQUIRED_ROLES: "",
    HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
  };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  const tenant = env.HOPE_ENTRA_TENANT_ID;
  const object = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const actorId = "synthetic-workflow-pastor";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  Object.assign(jwk, { kid: "synthetic-key", alg: "RS256", use: "sig" });
  const signingKey = createLocalJWKSet({ keys: [jwk] });
  const accessToken = await new SignJWT({
    ver: "2.0", tid: tenant, oid: object, azp: env.AUTH_MICROSOFT_ENTRA_ID_ID, scp: "staff.access"
  }).setProtectedHeader({ alg: "RS256", kid: "synthetic-key" })
    .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
    .setAudience(env.HOPE_ENTRA_API_AUDIENCE)
    .setIssuedAt().setExpirationTime("1h").sign(privateKey);
  const identity = (roleLabel: string, status: "active" | "inactive" = "active") => ({
    resolveSigningKey: signingKey,
    readMinistryAreas: async () => [],
    readStaffDirectory: async (): Promise<CanonicalStaffIdentity[]> => [{
      staffId: actorId, displayName: "Synthetic Pastor", roleLabel, status,
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      lastEventId: "synthetic-staff-event", entraTenantId: tenant, entraObjectId: object,
      email: null, phone: null, ministryAreaId: null
    }]
  });
  const context = () => ({
    bindingData: { visitorId }, res: undefined as any,
    log: Object.assign(() => undefined, { error: () => undefined, warn: () => undefined, info: () => undefined })
  });
  const request = (token = accessToken) => ({
    headers: { "x-api-key": env.HOPE_API_KEY, authorization: `Bearer ${token}`,
      "x-hope-staff-actor-id": actorId },
    params: { visitorId, id: visitorId, segment: "connected-without-next-step" }, query: {}
  });
  try {
    await Promise.all([visitors.createTable(), followups.createTable(), staffTable.createTable(), profiles.createTable()]);
    await visitors.createEntity({ partitionKey: "VISITOR", rowKey: visitorId, name: "Synthetic Person",
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    await new StaffEventsRepository(staffTable).append({
      staffId: actorId, eventId: "synthetic-staff-event", type: "staff.created",
      occurredAt: "2026-01-01T00:00:00.000Z", actorId: "synthetic-admin",
      data: { displayName: "Synthetic Pastor", roleLabel: "Pastor", status: "active" }
    });
    const handlers = [getVisitorJourney, getVisitorFormationEvents, getOpportunityWorklist, getActivityIntelligence];
    for (const handler of handlers) {
      const allowed = context();
      await handler(allowed, request(), { identity: identity("Pastor") });
      assert.equal(allowed.res.status, 200, handler.name);
      for (const role of ["Ministry Leader", "Staff", "Administrator"]) {
        const denied = context();
        await handler(denied, request(), { identity: identity(role) });
        assert.equal(denied.res.status, 403, `${handler.name}: ${role}`);
      }
      const inactive = context();
      await handler(inactive, request(), { identity: identity("Pastor", "inactive") });
      assert.equal(inactive.res.status, 403);
      const missing = context();
      await handler(missing, { ...request(), headers: { "x-api-key": env.HOPE_API_KEY } }, { identity: identity("Pastor") });
      assert.equal(missing.res.status, 401);
      const conflict = context();
      await handler(conflict, { ...request(), headers: { ...request().headers, "x-hope-staff-actor-id": "forged" } },
        { identity: identity("Pastor") });
      assert.equal(conflict.res.status, 403);
    }

    for (const [type, eventId] of [["NEXT_STEP_SELECTED", "synthetic-step-selected"],
      ["NEXT_STEP_COMPLETED", "synthetic-step-completed"]] as const) {
      const body = { v: 1, eventId, visitorId, type, occurredAt: "2026-12-01T12:00:00.000Z",
        source: { system: "synthetic", actorId }, data: { nextStep: "synthetic" } };
      for (const role of ["Ministry Leader", "Staff", "Administrator"]) {
        const denied = context();
        await postFormationEvent(denied, { ...request(), body }, { identity: identity(role) });
        assert.equal(denied.res.status, 403);
      }
      const forged = context();
      await postFormationEvent(forged, { ...request(), body: { ...body, source: { system: "synthetic", actorId: "forged" } } },
        { identity: identity("Pastor") });
      assert.equal(forged.res.status, 403);
      const conflictingHeader = context();
      await postFormationEvent(conflictingHeader, { ...request(), body,
        headers: { ...request().headers, "x-hope-staff-actor-id": "forged" } },
      { identity: identity("Pastor") });
      assert.equal(conflictingHeader.res.status, 403);
      const inactive = context();
      await postFormationEvent(inactive, { ...request(), body }, { identity: identity("Pastor", "inactive") });
      assert.equal(inactive.res.status, 403);
      const missing = context();
      await postFormationEvent(missing, { ...request(), body,
        headers: { "x-api-key": env.HOPE_API_KEY, "x-hope-staff-actor-id": actorId } },
      { identity: identity("Pastor") });
      assert.equal(missing.res.status, 401);
      const unavailable = context();
      await postFormationEvent(unavailable, { ...request(), body }, {
        identity: identity("Pastor"),
        authorizeActor: async () => { throw new Error("synthetic directory outage"); }
      });
      assert.equal(unavailable.res.status, 503);
      const allowed = context();
      await postFormationEvent(allowed, { ...request(), body }, { identity: identity("Pastor") });
      assert.equal(allowed.res.status, 201, `${type}: ${JSON.stringify(allowed.res.body)}`);
    }
    const engagementBody = { v: 1, eventId: "evt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", visitorId,
      type: "NEXT_STEP_COMPLETED", occurredAt: "2026-01-01T12:00:00.000Z",
      source: { system: "synthetic", actorId }, data: { nextStep: "synthetic" } };
    const deniedEngagement = context();
    await postEngagementEvent(deniedEngagement, { ...request(), body: engagementBody },
      { identity: identity("Staff") });
    assert.equal(deniedEngagement.res.status, 403);
    const allowedEngagement = context();
    await postEngagementEvent(allowedEngagement, { ...request(), body: engagementBody },
      { identity: identity("Pastor") });
    assert.equal(allowedEngagement.res.status, 202);
    process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY = "true";
    const declined = context();
    await postFormationEvent(declined, { ...request(), body: {
      v: 1, eventId: "synthetic-denied", visitorId, type: "NEXT_STEP_SELECTED",
      occurredAt: "2026-12-01T12:00:00.000Z",
      source: { system: "synthetic", actorId }, data: { nextStep: "synthetic" }
    } }, { identity: identity("Pastor"), readRegistrationConsent: async () => "declined" });
    assert.equal(declined.res.status, 409);
    process.env.FEATURE_PERMANENT_VISITOR_CONSENT_AUTHORITY = "false";
    const result = context();
    await getVisitorFormationEvents(result, request(), { identity: identity("Pastor") });
    assert.equal(result.res.status, 200);
    assert.equal(result.res.body.items.length, 2);

    const app = express();
    app.use(express.json());
    app.get("/api/visitors/:id/journey", createGetVisitorJourneyAdapter({ identity: identity("Pastor") }));
    app.use("/api", formationEventsRouter);
    app.use("/envelope", formationRouter);
    app.use("/api", engagementsRouter);
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("listening", resolve);
        server.once("error", reject);
      });
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const headers = { "x-api-key": env.HOPE_API_KEY, authorization: `Bearer ${accessToken}`,
        "x-hope-staff-actor-id": actorId };
      assert.equal((await fetch(`${base}/api/visitors/${visitorId}/journey`, { headers })).status, 200);
      assert.equal((await fetch(`${base}/api/visitors/${visitorId}/journey`, {
        headers: { "x-api-key": env.HOPE_API_KEY }
      })).status, 401);
      assert.equal((await fetch(`${base}/api/visitors/${visitorId}/formation/events`, {
        headers: { "x-api-key": env.HOPE_API_KEY }
      })).status, 401);
      assert.equal((await fetch(`${base}/api/formation/events`, {
        method: "POST", headers: { "x-api-key": env.HOPE_API_KEY, "content-type": "application/json" },
        body: JSON.stringify({ type: "NEXT_STEP_COMPLETED", visitorId, source: { actorId } })
      })).status, 401);
      for (const path of ["/envelope/formation/events", "/api/engagements/events", "/api/engagements"]) {
        assert.equal((await fetch(`${base}${path}`, {
          method: "POST", headers: { "x-api-key": env.HOPE_API_KEY, "content-type": "application/json" },
          body: JSON.stringify(engagementBody)
        })).status, 401, path);
      }

      process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "false";
      for (const handler of handlers) {
        const legacy = context();
        await handler(legacy, { ...request(), headers: { "x-api-key": env.HOPE_API_KEY } });
        assert.equal(legacy.res.status, 200, `gate off: ${handler.name}`);
      }
      assert.equal((await fetch(`${base}/api/visitors/${visitorId}/formation/events`, {
        headers: { "x-api-key": env.HOPE_API_KEY }
      })).status, 200);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
