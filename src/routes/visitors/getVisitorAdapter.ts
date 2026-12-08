import type { Request, Response } from "express";
import type { VisitorsRepository } from "../../repositories";
import { requireAuthenticatedMinistryActor } from "../../functions/_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import { readScopedDirectoryPerson, type PeopleScopeDependencies } from "../../services/authorization/readScopedPeople";

export function createGetVisitorAdapter(visitorsRepository: VisitorsRepository, dependencies: {
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
  scope?: PeopleScopeDependencies;
} = {}) {
  return async function getVisitorAdapter(req: Request, res: Response) {
    try {
      const id = typeof req.params?.id === "string" ? req.params.id.trim() : "";
      if (!id) return res.status(400).json({ ok: false, error: "id is required" });

      const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
      let visitor;
      if (configuration) {
        const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
        if (!verified.ok) return res.status(verified.status).json(verified.body);
        visitor = await readScopedDirectoryPerson(verified.actor, id,
          visitorId => visitorsRepository.getById(visitorId), dependencies.scope);
      } else {
        visitor = await visitorsRepository.getById(id);
      }
      if (!visitor) return res.status(404).json({ ok: false, error: "NOT_FOUND" });

      return res.status(200).json({ ok: true, ...visitor });
    } catch (err: any) {
      console.error("GET_VISITOR_FAILED", err?.message || err);
      return res.status(500).json({ ok: false, error: "GET_VISITOR_FAILED" });
    }
  };
}
