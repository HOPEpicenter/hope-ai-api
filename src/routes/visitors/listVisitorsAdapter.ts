import type { Request, Response } from "express";
import type { VisitorsRepository } from "../../repositories";
import { listVisitors } from "../../services/visitors/listVisitors";
import { requireAuthenticatedMinistryActor } from "../../functions/_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import { readScopedPeople, type PeopleScopeDependencies } from "../../services/authorization/readScopedPeople";

function parseLimit(val: unknown, fallback = 25): number {
  const n = typeof val === "string" ? Number(val) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(Math.trunc(n), 200));
}

export function createListVisitorsAdapter(visitorsRepository: VisitorsRepository, dependencies: {
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
  scope?: PeopleScopeDependencies;
} = {}) {
  return async function listVisitorsAdapter(req: Request, res: Response) {
    try {
      const limit = parseLimit(req.query.limit, 25);
      const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
      if (configuration) {
        const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
        if (!verified.ok) return res.status(verified.status).json(verified.body);
        const result = await readScopedPeople(verified.actor, limit,
          id => visitorsRepository.getById(id),
          n => visitorsRepository.list({ limit: n }), dependencies.scope);
        return res.status(200).json({ ok: true, limit, ...result });
      }
      const result = await listVisitors({ visitorsRepository, limit });
      return res.status(200).json(result);
    } catch (err: any) {
      console.error("LIST_VISITORS_FAILED", err?.message || err);
      return res.status(500).json({ ok: false, error: "LIST_VISITORS_FAILED" });
    }
  };
}
