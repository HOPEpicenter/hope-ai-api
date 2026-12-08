import { test } from "node:test";
import { strict as assert } from "node:assert";
import { requireRegistrationEventContactPermission as guard } from "../../src/services/followups/requireRegistrationEventContactPermission";
import type { RegistrationConsentReader } from "../../src/services/followups/requireCurrentRegistrationContactPermission";
import { postFormationEvent, type FormationEventConsentDependencies } from "../../src/functions/postFormationEvent";
import { postEngagementEvent, type EngagementEventConsentDependencies } from "../../src/functions/postEngagementEvent";
import { startSixWeekVisitorFollowup } from "../../src/services/followups/sixWeekVisitorFollowupCommands";
import { postActivityIntelligenceResolve } from "../../src/functions/postActivityIntelligenceResolve";
import express from "express";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

const visitorId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const actorId = "synthetic-staff";
const key = "synthetic-step105-staff-key";
const flag = "FEATURE_PERMANENT_VISITOR_CONSENT_GUARD";
const fail = (): never => { throw new Error("unexpected dependency access"); };
const authorize: NonNullable<FormationEventConsentDependencies["authorizeActor"]> = async () => ({ ok: true, actorId });
const read = (value: Awaited<ReturnType<RegistrationConsentReader>>): RegistrationConsentReader => async () => value;
function context(): any {
  return { res: undefined, log: Object.assign(() => {}, { error: () => {}, warn: () => {}, info: () => {} }) };
}
function request(type: string, data: Record<string, unknown> = {}, headers: Record<string,string> = { "x-api-key": key, "x-hope-staff-actor-id": actorId }): any {
  return { headers, body: { v: 1, eventId: "evt-" + "a".repeat(32), visitorId, type, occurredAt: "2026-11-24T00:00:00.000Z", source: { system: "hope-dashboard-next", actorId }, data } };
}
const newWork = ["FOLLOWUP_ASSIGNED", "FOLLOWUP_CONTACTED", "NEXT_STEP_SELECTED", "FOLLOWUP_OUTCOME_RECORDED"];
const closure = ["FOLLOWUP_UNASSIGNED", "NEXT_STEP_COMPLETED", "SERVICE_ATTENDED", "PRAYER_REQUESTED"];

test("new contact event types require current permission", async () => {
  for (const type of newWork) assert.equal((await guard(visitorId, type, {}, read("declined")))?.status, 409);
  assert.equal((await guard(visitorId, " FOLLOWUP_ASSIGNED ", {}, read("unavailable")))?.status, 503);
});
test("terminal care outcomes without next contact and historical attendance retain existing authorization", async () => {
  for (const type of closure) assert.equal(await guard(visitorId, type, {}, async () => fail()), null);
  for (const outcome of ["connected", "closed"]) assert.equal(await guard(visitorId, "FOLLOWUP_OUTCOME_RECORDED", { outcome, nextAction: "none" }, async () => fail()), null);
  assert.equal((await guard(visitorId, "FOLLOWUP_OUTCOME_RECORDED", { outcome: "closed", nextAction: "call_again" }, read("declined")))?.status, 409);
});
test("formation route denies all new work before table or event writes", async () => {
  for (const type of newWork) for (const [value,status] of [["declined",409],["unavailable",503]] as const) {
    const ctx = context();
    await postFormationEvent(ctx, request(type), { authorizeActor: authorize, readRegistrationConsent: read(value), ensureTables: async () => fail(), recordFormation: async () => fail() });
    assert.equal(ctx.res.status,status); assert.equal(ctx.res.body.ok,false);
  }
});
test("engagement route denies all new work before either append", async () => {
  for (const type of newWork) for (const [value,status] of [["declined",409],["unavailable",503]] as const) {
    const ctx = context();
    await postEngagementEvent(ctx, request(type), { authorizeActor: authorize, readRegistrationConsent: read(value), appendEngagement: async () => fail(), recordFormation: async () => fail() });
    assert.equal(ctx.res.status,status); assert.equal(ctx.res.body.ok,false);
  }
});
test("missing API key and rejected staff actor precede consent reads on both routes", async () => {
  const blockedActor: typeof authorize = async () => ({ ok: false, status: 403, body: { ok: false } });
  for (const handle of [postFormationEvent, postEngagementEvent]) {
    let ctx = context();
    await handle(ctx, request("FOLLOWUP_ASSIGNED", {}, {}), { authorizeActor: async () => fail(), readRegistrationConsent: async () => fail(), recordFormation: async () => fail() });
    assert.equal(ctx.res.status,401);
    ctx = context();
    await handle(ctx, request("FOLLOWUP_ASSIGNED"), { authorizeActor: blockedActor, readRegistrationConsent: async () => fail(), recordFormation: async () => fail() });
    assert.equal(ctx.res.status,403);
  }
});
test("granted legacy and disabled rollout retain event policy compatibility", async () => {
  assert.equal(await guard(visitorId,"FOLLOWUP_ASSIGNED",{},read("granted")),null);
  assert.equal(await guard(visitorId,"FOLLOWUP_ASSIGNED",{},read("legacy_no_evidence")),null);
  const previous = process.env[flag];
  try { delete process.env[flag]; assert.equal(await guard(visitorId,"FOLLOWUP_ASSIGNED",{},async()=>fail()),null); }
  finally { if(previous===undefined) delete process.env[flag]; else process.env[flag]=previous; }
});
test("direct six week start service denies decline or unknown before append", async () => {
  for (const [value,status] of [["declined",409],["unavailable",503]] as const) {
    const result = await startSixWeekVisitorFollowup({ visitorId, actorId, firstVisitDate: "2026-11-24", contactConsent: true }, {
      visitorExists: async () => true,
      readActor: async () => ({ staffId: actorId, status: "active" }),
      readRegistrationConsent: read(value),
      repository: { append: async () => fail(), listByVisitor: async () => fail() }
    });
    assert.equal(result.accepted,false); assert.equal(result.status,status);
  }
});
test("direct six week start retains staff authority before consent", async () => {
  const result = await startSixWeekVisitorFollowup({ visitorId, actorId, firstVisitDate: "2026-11-24", contactConsent: true }, {
    visitorExists: async () => true, readActor: async () => null, readRegistrationConsent: async () => fail(),
    repository: { append: async () => fail(), listByVisitor: async () => fail() }
  });
  assert.equal(result.accepted,false); assert.equal(result.status,400);
});

async function withTrustedEnforcement(run: () => Promise<void>) {
  const settings = {
    FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION: "true",
    HOPE_ENTRA_TENANT_ID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    HOPE_ENTRA_API_AUDIENCE: "api://synthetic-ministry",
    AUTH_MICROSOFT_ENTRA_ID_ID: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    HOPE_ENTRA_REQUIRED_SCOPES: "staff.access",
    HOPE_ENTRA_REQUIRED_ROLES: "",
    HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
  };
  const previous = new Map(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  try { await run(); }
  finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
}

test("generic Functions hold all Care ownership commands before authorization or writes", async () => {
  await withTrustedEnforcement(async () => {
    for (const role of ["Staff", "Ministry Leader", "Pastor"]) {
      for (const type of ["FOLLOWUP_ASSIGNED", "FOLLOWUP_UNASSIGNED", " FOLLOWUP_UNASSIGNED "]) {
        const req = request(type, { assigneeId: "synthetic-owner", responsibleMinistryAreaId: "spoofed-area",
          expectedOwnershipRevision: 42, trusted: true });
        req.body.source = { system: "six_week_followup", actorId, role };
        req.body.eventId = "evt-" + "b".repeat(32);
        req.headers.authorization = "Bearer forged-token";
        const deps = { authorizeActor: async () => fail(), readRegistrationConsent: async () => fail(),
          ensureTables: async () => fail(), appendEngagement: async () => fail(), recordFormation: async () => fail() };
        for (const handle of [postFormationEvent, postEngagementEvent]) {
          const ctx = context();
          await handle(ctx, req, deps);
          assert.equal(ctx.res.status, 403, `${role}: ${type}`);
        }
      }
    }
    const ctx = context();
    await postActivityIntelligenceResolve(ctx, {
      headers: { "x-api-key": key },
      params: { segment: "connected-without-care-owner", visitorId },
      body: { eventId: "evt-" + "a".repeat(32), resolution: { assignedTo: actorId } }
    });
    assert.equal(ctx.res.status, 403);
    const invalidPrevious = process.env.HOPE_ENTRA_REQUIRED_SCOPES;
    process.env.HOPE_ENTRA_REQUIRED_SCOPES = "wrong.scope";
    try {
      for (const handle of [postFormationEvent, postEngagementEvent]) {
        const unavailable = context();
        await handle(unavailable, request("FOLLOWUP_UNASSIGNED"), {
          authorizeActor: async () => fail(), recordFormation: async () => fail(),
          appendEngagement: async () => fail(), ensureTables: async () => fail()
        });
        assert.equal(unavailable.res.status, 503);
      }
    } finally {
      if (invalidPrevious === undefined) delete process.env.HOPE_ENTRA_REQUIRED_SCOPES;
      else process.env.HOPE_ENTRA_REQUIRED_SCOPES = invalidPrevious;
    }
    for (const [type, data] of [
      ["SERVICE_ATTENDED", {}], ["FOLLOWUP_OUTCOME_RECORDED", { outcome: "closed" }]
    ] as const) {
      let writes = 0;
      const recordFormation: NonNullable<FormationEventConsentDependencies["recordFormation"]> = async () => {
        writes++;
        return { accepted: true, id: "synthetic", visitorId, type, occurredAt: "2026-11-24T00:00:00.000Z",
          rowKey: "synthetic", profile: { partitionKey: "VISITOR", rowKey: visitorId, visitorId } };
      };
      const deps = { authorizeActor: authorize, readRegistrationConsent: async () => fail(),
        ensureTables: async () => {}, recordFormation, appendEngagement: async () => { writes++; } };
      const formation = context();
      await postFormationEvent(formation, request(type, data), deps);
      assert.equal(formation.res.status, 201);
      const engagement = context();
      await postEngagementEvent(engagement, request(type, data), deps);
      assert.equal(engagement.res.status, 202);
      assert(writes >= 2);
    }
  });
});

test("gate-off ownership events and unrelated restrictive events keep their existing paths", async () => {
  const previous = process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION;
  process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "false";
  try {
    for (const type of ["FOLLOWUP_ASSIGNED", "FOLLOWUP_UNASSIGNED", "SERVICE_ATTENDED", "FOLLOWUP_OUTCOME_RECORDED"]) {
      const data = type === "FOLLOWUP_ASSIGNED" ? { assigneeId: actorId } :
        type === "FOLLOWUP_OUTCOME_RECORDED" ? { outcome: "closed" } : {};
      let writes = 0;
      const recordFormation: NonNullable<FormationEventConsentDependencies["recordFormation"]> = async () => {
        writes++;
        return { accepted: true, id: "synthetic", visitorId, type, occurredAt: "2026-11-24T00:00:00.000Z",
          rowKey: "synthetic", profile: { partitionKey: "VISITOR", rowKey: visitorId, visitorId } };
      };
      const deps = { authorizeActor: authorize, readRegistrationConsent: read("granted"),
        ensureTables: async () => {}, recordFormation, appendEngagement: async () => { writes++; } };
      const formation = context();
      await postFormationEvent(formation, request(type, data), deps);
      assert.equal(formation.res.status, 201);
      const engagement = context();
      await postEngagementEvent(engagement, request(type, data), deps);
      assert.equal(engagement.res.status, 202);
      assert(writes >= 2);
    }
    const activity = context();
    await postActivityIntelligenceResolve(activity, {
      headers: { "x-api-key": key },
      params: { segment: "connected-without-care-owner", visitorId }, body: {}
    });
    assert.equal(activity.res.status, 400);
  } finally {
    if (previous === undefined) delete process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION;
    else process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = previous;
  }
});

test("Express alternate event routes reject ownership changes before storage", async (t) => {
  const settings = {
    STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    AzureWebJobsStorage: "UseDevelopmentStorage=true",
    HOPE_TABLE_AUTH_MODE: "connection-string"
  };
  const previous = new Map(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  let outboundRequests = 0;
  try {
    t.mock.method(http, "request", () => { outboundRequests++; return fail(); });
    t.mock.method(https, "request", () => { outboundRequests++; return fail(); });
    await withTrustedEnforcement(async () => {
      const { formationEventsRouter } = await import("../../src/routes/formationEvents");
      const { formationRouter } = await import("../../src/routes/formation");
      const { engagementsRouter } = await import("../../src/routes/engagements");
      const app = express();
      app.use(express.json());
      app.use("/phase3", formationEventsRouter);
      app.use("/envelope", formationRouter);
      app.use("/engagement", engagementsRouter);
      const server = app.listen(0, "127.0.0.1");
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("listening", resolve); server.once("error", reject);
        });
        const port = (server.address() as AddressInfo).port;
        for (const route of ["/phase3/formation/events", "/envelope/formation/events",
          "/engagement/engagements/events", "/engagement/engagements"]) {
          for (const type of ["FOLLOWUP_ASSIGNED", "FOLLOWUP_UNASSIGNED"]) {
            const req = request(type, { assigneeId: actorId, trusted: true });
            req.body.source = { system: "six_week_followup", actorId, role: "Pastor" };
            const response = await fetch(`http://127.0.0.1:${port}${route}`, {
              method: "POST", headers: { "content-type": "application/json", "x-api-key": key,
                "x-hope-staff-actor-id": actorId }, body: JSON.stringify(req.body)
            });
            assert.equal(response.status, 403, `${route}: ${type}`);
          }
        }
        process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "false";
        try {
          for (const route of ["/phase3/formation/events", "/envelope/formation/events",
            "/engagement/engagements/events", "/engagement/engagements"]) {
            const response = await fetch(`http://127.0.0.1:${port}${route}`, {
              method: "POST", headers: { "content-type": "application/json", "x-api-key": key },
              body: JSON.stringify({ type: "FOLLOWUP_UNASSIGNED" })
            });
            assert.equal(response.status, 400, `${route}: gate-off validation`);
          }
        } finally {
          process.env.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION = "true";
        }
        assert.equal(outboundRequests, 0, "no storage or other outbound HTTP requests");
      } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      }
    });
  } finally {
    t.mock.restoreAll();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});
