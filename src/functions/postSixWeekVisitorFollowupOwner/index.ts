import { requireApiKeyForFunction } from "../_shared/apiKey";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import { resolveSixWeekActorAuthorization } from "../_shared/sixWeekStaffActor";
import {
  assignSixWeekFollowupOwner
} from "../../services/followups/sixWeekVisitorFollowupCommands";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

type SixWeekOwnerHttpDependencies = {
  resolveActor?: typeof resolveSixWeekActorAuthorization;
  assignOwner?: typeof assignSixWeekFollowupOwner;
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
};

export async function postSixWeekVisitorFollowupOwner(
  context: any,
  req: any,
  dependencies: SixWeekOwnerHttpDependencies = {}
): Promise<void> {
  const requestId = getRequestId(req);

  try {
    const auth = requireApiKeyForFunction(req);

    if (!auth.ok) {
      context.res = {
        status: auth.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ...auth.body, authRejectedBy: "postSixWeekVisitorFollowupOwner" }
      };
      return;
    }

    const body = req?.body ?? {};
    const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    if (configuration) {
      const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
      if (!verified.ok) {
        context.res = { status: verified.status,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: verified.body };
        return;
      }
      if (verified.actor.role !== "pastor" && verified.actor.role !== "ministry_leader") {
        context.res = { status: 403,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ok: false, error: "Verified ministry leadership is required" } };
        return;
      }
      const result = await (dependencies.assignOwner ?? assignSixWeekFollowupOwner)({
        visitorId: req?.params?.visitorId,
        ownerStaffId: body.ownerStaffId,
        expectedLastEventId: body.expectedLastEventId,
        responsibleMinistryAreaId: body.responsibleMinistryAreaId,
        actorId: verified.actor.verifiedStaffId
      }, { trustedMinistryActor: verified.actor });
      context.res = { status: result.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: result.accepted ? { ok: true, requestId, ...result } :
          { ok: false, requestId, error: result.error } };
      return;
    }

    const actorAuth = await (
      dependencies.resolveActor ?? resolveSixWeekActorAuthorization
    )(req);

    if (!actorAuth.ok) {
      context.res = {
        status: actorAuth.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: actorAuth.body
      };
      return;
    }

    const result = await (dependencies.assignOwner ?? assignSixWeekFollowupOwner)({
      visitorId: req?.params?.visitorId,
      ownerStaffId: body.ownerStaffId,
      expectedLastEventId: body.expectedLastEventId,
      actorId: actorAuth.actorId,
      administrativeOverrideVerified:
        actorAuth.administrativeOverrideVerified
    });

    context.res = {
      status: result.status,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: result.accepted
        ? { ok: true, requestId, ...result }
        : { ok: false, requestId, error: result.error }
    };
  } catch (error: any) {
    logFunctionError(context, "postSixWeekVisitorFollowupOwner", error, {
      requestId,
      visitorId: req?.params?.visitorId ?? null
    });

    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "SIX_WEEK_FOLLOWUP_OWNER_FAILED",
        "Unable to assign six-week follow-up owner",
        requestId
      )
    };
  }
}
