import { requireApiKeyForFunction } from "../_shared/apiKey";
import { listVisitorsRecords, getVisitorById } from "../_shared/visitorsRepository";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import { readScopedPeople, type PeopleScopeDependencies } from "../../services/authorization/readScopedPeople";

function parseLimit(val: unknown, fallback = 25): number {
  const n = typeof val === "string" ? Number(val) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(Math.trunc(n), 200));
}

export async function listVisitors(context: any, req: any, dependencies: {
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
  scope?: PeopleScopeDependencies;
  getRecord?: typeof getVisitorById;
  listRecords?: typeof listVisitorsRecords;
} = {}): Promise<void> {
  const auth = requireApiKeyForFunction(req);

  if (!auth.ok) {
    context.res = {
      status: auth.status,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: auth.body
    };
    return;
  }

  try {
    const limit = parseLimit(req?.query?.limit, 25);
    const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    let result;
    if (configuration) {
      const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
      if (!verified.ok) {
        context.res = { status: verified.status,
          headers: { "content-type": "application/json; charset=utf-8" }, body: verified.body };
        return;
      }
      result = await readScopedPeople(verified.actor, limit,
        dependencies.getRecord ?? getVisitorById,
        n => (dependencies.listRecords ?? listVisitorsRecords)({ limit: n }), dependencies.scope);
    } else {
      result = await (dependencies.listRecords ?? listVisitorsRecords)({ limit });
    }

    context.res = {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        ok: true,
        count: result.count,
        limit,
        items: result.items
      }
    };
  } catch (err: any) {
    context.log.error(err?.message ?? err);
    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { ok: false, error: "LIST_VISITORS_FAILED" }
    };
  }
}
