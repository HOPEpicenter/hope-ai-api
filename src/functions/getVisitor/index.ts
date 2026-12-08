import { getVisitorById } from "../_shared/visitorsRepository";
import { requireApiKeyForFunction } from "../_shared/apiKey";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import { readScopedDirectoryPerson, type PeopleScopeDependencies } from "../../services/authorization/readScopedPeople";

type GetVisitorDependencies = {
  getRecord?: typeof getVisitorById;
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
  scope?: PeopleScopeDependencies;
};

export async function getVisitor(
  context: any,
  req: any,
  dependencies: GetVisitorDependencies = {}
): Promise<void> {
  try {
    const auth = requireApiKeyForFunction(req);
    if (!auth.ok) {
      context.res = {
        status: auth.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: auth.body
      };
      return;
    }

    const visitorId = (req?.params?.visitorId ?? "").trim();

    if (!visitorId) {
      context.res = {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ok: false, error: "visitorId is required" }
      };
      return;
    }

    const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    let visitor;
    if (configuration) {
      const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
      if (!verified.ok) {
        context.res = { status: verified.status,
          headers: { "content-type": "application/json; charset=utf-8" }, body: verified.body };
        return;
      }
      visitor = await readScopedDirectoryPerson(verified.actor, visitorId,
        dependencies.getRecord ?? getVisitorById, dependencies.scope);
    } else {
      visitor = await (dependencies.getRecord ?? getVisitorById)(visitorId);
    }

    if (!visitor) {
      context.res = {
        status: 404,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ok: false, error: "not found" }
      };
      return;
    }

    context.res = {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        ok: true,
        visitor
      }
    };
  } catch (err: any) {
    context.log.error(err?.message ?? err);
    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { ok: false, error: "internal error" }
    };
  }
}
