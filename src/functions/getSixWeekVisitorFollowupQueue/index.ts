import { requireApiKeyForFunction } from "../_shared/apiKey";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import {
  readSixWeekVisitorFollowupQueue
} from "../../services/followups/readSixWeekVisitorFollowups";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

export async function getSixWeekVisitorFollowupQueue(
  context: any,
  req: any,
  dependencies: {
    identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
    readQueue?: typeof readSixWeekVisitorFollowupQueue;
  } = {}
): Promise<void> {
  const requestId = getRequestId(req);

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

    const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    let queue;
    const readQueue = dependencies.readQueue ?? readSixWeekVisitorFollowupQueue;
    if (configuration) {
      const verified = await requireAuthenticatedMinistryActor(
        req, configuration, dependencies.identity
      );
      if (!verified.ok) {
        context.res = {
          status: verified.status,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: verified.body
        };
        return;
      }
      queue = await readQueue(req?.query?.asOf, { trustedMinistryActor: verified.actor });
    } else {
      queue = await readQueue(req?.query?.asOf);
    }

    context.res = {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { ok: true, requestId, ...queue }
    };
  } catch (error: any) {
    logFunctionError(context, "getSixWeekVisitorFollowupQueue", error, {
      requestId
    });

    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "SIX_WEEK_FOLLOWUP_QUEUE_FAILED",
        "Unable to read six-week follow-up queue",
        requestId
      )
    };
  }
}
