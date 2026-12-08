import { authorizeCompositePersonRead, type CompositePersonReadDependencies } from "../../functions/_shared/authorizeCompositePersonRead";
import type { Request, Response, NextFunction } from "express";
import { readCanonicalVisitorSummary } from "../../services/visitors/readCanonicalVisitorSummary";

export function createGetVisitorSummaryAdapter(dependencies: CompositePersonReadDependencies = {}) {
  return async function getVisitorSummary(req: Request, res: Response, next: NextFunction) {
    try {
      const visitorIdRaw = req.params.id;
      const visitorId = Array.isArray(visitorIdRaw) ? visitorIdRaw[0] : visitorIdRaw;

      if (!visitorId || typeof visitorId !== "string") {
        return res.status(400).json({
          ok: false,
          error: "visitorId is required",
        });
      }

      const authority = await authorizeCompositePersonRead(req, dependencies);
      if (!authority.ok) return res.status(authority.status).json(authority.body);

      const summary = await readCanonicalVisitorSummary(visitorId);

      return res.status(200).json(summary);
    } catch (err) {
      return next(err);
    }
  };
}

