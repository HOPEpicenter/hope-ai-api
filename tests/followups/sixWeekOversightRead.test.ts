import assert from "node:assert/strict";
import { projectSixWeekVisitorFollowup } from "../../src/domain/followups/projectSixWeekVisitorFollowup";
import { resolveSixWeekAdministrativeOverride } from "../../src/functions/_shared/adminStaffActor";
import { getSixWeekVisitorFollowup } from "../../src/functions/getSixWeekVisitorFollowup";

async function run(): Promise<void> {
  process.env.HOPE_API_KEY = "test-api-key";
  process.env.HOPE_ADMIN_API_KEY = "test-admin-key";
  process.env.HOPE_ADMIN_STAFF_IDS = "admin-1";
  const plan = projectSixWeekVisitorFollowup([{
    eventId: "start-1",
    visitorId: "visitor-1",
    type: "six_week_followup.plan_started",
    occurredAt: "2026-08-19T12:00:00.000Z",
    actorId: "owner-1",
    data: {
      firstVisitDate: "2026-08-19",
      ownerStaffId: "owner-1",
      contactConsent: true,
      preferredContactMethod: "call"
    }
  }], "2026-08-22T00:00:00.000Z");
  assert(plan);

  let active = true;
  const resolveAdmin: typeof resolveSixWeekAdministrativeOverride = req =>
    resolveSixWeekAdministrativeOverride(req, async staffId => ({
      staffId, displayName: "Admin", roleLabel: "Administrator",
      status: active ? "active" : "inactive",
      createdAt: null, updatedAt: null, lastEventId: null,
      entraTenantId: null, entraObjectId: null, email: null, phone: null,
      ministryAreaId: null
    }));
  let reads = 0;
  const readPlan = async () => { reads++; return plan; };
  async function invoke(headers: Record<string, string>, includeOwnerOptions = false) {
    const context: { res?: any } = {};
    await getSixWeekVisitorFollowup(context, {
      headers: { "x-api-key": "test-api-key", ...headers },
      params: { visitorId: "visitor-1" },
      query: includeOwnerOptions ? { includeOwnerOptions: "true" } : {}
    }, {
      resolveAdmin, readPlan,
      resolveActor: async req => req.headers["x-hope-staff-actor-id"] === "pastor-1"
        ? { ok: true, actorId: "pastor-1" }
        : { ok: false, status: 401, body: { ok: false } },
      readOwnerOptions: async (_plan, actorId, override) => {
        assert.equal(_plan, plan);
        assert.equal(override, actorId === "admin-1" ? true : undefined);
        return [{ staffId: "staff-1", displayName: "Staff fixture", roleLabel: null }];
      }
    });
    return context.res;
  }

  const adminHeaders = {
    "x-admin-api-key": "test-admin-key",
    "x-hope-admin-actor-id": "admin-1"
  };
  const admin = await invoke(adminHeaders);
  assert.equal(admin.status, 200);
  assert.equal(admin.body.pastoralOversight, true);
  assert.equal(admin.body.plan.ownerStaffId, "owner-1");

  const ordinary = await invoke({});
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.body.pastoralOversight, undefined);
  assert.equal(ordinary.body.ownerOptions, undefined);
  assert.equal((await invoke(adminHeaders, true)).body.ownerOptions[0].staffId, "staff-1");
  const pastor = await invoke({ "x-hope-staff-actor-id": "pastor-1" }, true);
  assert.equal(pastor.body.ownerOptions[0].staffId, "staff-1");
  assert.equal(pastor.body.pastoralOversight, undefined);
  const beforeDenied = reads;
  assert.equal((await invoke({}, true)).status, 401);
  assert.equal((await invoke({ ...adminHeaders, "x-admin-api-key": "wrong" })).status, 401);
  assert.equal((await invoke({ ...adminHeaders, "x-hope-admin-actor-id": "other" })).status, 403);
  active = false;
  assert.equal((await invoke(adminHeaders)).status, 403);
  assert.equal(reads, beforeDenied);
  active = true;
  for (const reason of ["Follow-up permission withdrawn", "Current registration consent could not be verified"]) {
    const context: { res?: any; log: { error: (message: string) => void } } = {
      log: { error: () => undefined }
    };
    await getSixWeekVisitorFollowup(context, {
      headers: { "x-api-key": "test-api-key", ...adminHeaders },
      params: { visitorId: "visitor-1" }
    }, { resolveAdmin, readPlan: async () => { throw new Error(reason); } });
    assert.equal(context.res.status, 500);
    assert.equal(context.res.body.plan, undefined);
    assert.equal(context.res.body.pastoralOversight, undefined);
  }
}

run().then(() => console.log("sixWeekOversightRead.test.ts passed")).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
