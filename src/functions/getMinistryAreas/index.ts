import { readMinistryAreas } from "../../services/ministryAreas/ministryAreaCommands";
import { apiErrorBody, getRequestId, logFunctionError } from "../../shared/observability/functionObservability";
import { requireAdminStaffActorForFunction } from "../_shared/adminStaffActor";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import { readPastoralMinistryAreas } from "../../services/ministryAreas/readPastoralMinistryAreas";

export async function getMinistryAreas(context: any, req: any, dependencies: {
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
  readPastoralAreas?: typeof readPastoralMinistryAreas;
} = {}): Promise<void> {
  const requestId = getRequestId(req);
  try {
    if (req?.query?.view === "pastoral") {
      const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
      if (!configuration) {
        context.res = { status: 404, body: { ok: false, requestId, error: "Not found" } };
        return;
      }
      const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
      if (!verified.ok) {
        context.res = { status: verified.status, body: { ...verified.body, requestId } };
        return;
      }
      if (verified.actor.role !== "pastor") {
        context.res = { status: 403, body: { ok: false, requestId, error: "Unauthorized" } };
        return;
      }
      const items = await (dependencies.readPastoralAreas ?? readPastoralMinistryAreas)();
      context.res = { status: 200, headers: { "cache-control": "no-store" },
        body: { ok: true, requestId, count: items.length, items } };
      return;
    }
    const auth = await requireAdminStaffActorForFunction(req);
    if (!auth.ok) {
      context.res = { status: auth.status, body: { ...auth.body, requestId } };
      return;
    }
    const items = await readMinistryAreas();
    context.res = { status: 200, body: { ok: true, requestId, count: items.length, items } };
  } catch (error: any) {
    logFunctionError(context, "getMinistryAreas", error, { requestId });
    context.res = { status: 500, body: apiErrorBody(
      "GET_MINISTRY_AREAS_FAILED", "Unexpected Ministry Area directory error", requestId
    ) };
  }
}
