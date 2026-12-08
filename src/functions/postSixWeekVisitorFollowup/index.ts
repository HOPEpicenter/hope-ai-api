import {
  startConsentProtectedSixWeekFollowup
} from "../../services/followups/startConsentProtectedSixWeekFollowup";
import { requireApiKeyForFunction } from "../_shared/apiKey";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import {
  resolveSixWeekActorAuthorization
} from "../_shared/sixWeekStaffActor";
import {
  startSixWeekVisitorFollowup
} from "../../services/followups/sixWeekVisitorFollowupCommands";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

type SixWeekStartHttpDependencies = {
  resolveActor?: typeof resolveSixWeekActorAuthorization;
  startFollowup?: typeof startSixWeekVisitorFollowup;
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
};

export async function postSixWeekVisitorFollowup(
  context: any,
  req: any,
  dependencies: SixWeekStartHttpDependencies = {}
): Promise<void> {
  const requestId = getRequestId(req);

  try {
    const auth = requireApiKeyForFunction(req);

    if (!auth.ok) {
      context.res = {
        status: auth.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ...auth.body, authRejectedBy: "postSixWeekVisitorFollowup" }
      };
      return;
    }

    const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    if (configuration) {
      const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
      if (!verified.ok) {
        context.res = { status: verified.status,
          headers: { "content-type": "application/json; charset=utf-8" }, body: verified.body };
        return;
      }
      if (verified.actor.role !== "pastor") {
        context.res = { status: 403, headers: { "content-type": "application/json; charset=utf-8" },
          body: { ok: false, error: "Verified pastor authority is required" } };
        return;
      }
      const body = req?.body ?? {};
      const result = await (dependencies.startFollowup ?? startSixWeekVisitorFollowup)({
        visitorId: req?.params?.visitorId, firstVisitDate: body.firstVisitDate,
        ownerStaffId: body.ownerStaffId, contactConsent: body.contactConsent,
        preferredContactMethod: body.preferredContactMethod, actorId: verified.actor.verifiedStaffId
      }, { trustedMinistryActor: verified.actor });
      context.res = { status: result.status, headers: { "content-type": "application/json; charset=utf-8" },
        body: result.accepted ? { ok: true, requestId, ...result } :
          { ok: false, requestId, error: result.error } };
      return;
    }

    const actorAuth = await (dependencies.resolveActor ?? resolveSixWeekActorAuthorization)(req);

    if (!actorAuth.ok) {
      context.res = {
        status: actorAuth.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: actorAuth.body
      };
      return;
    }

    const body = req?.body ?? {};
    // Independently controlled rollout. Once public
    // registration is released, keep consent protection
    // enabled even when public intake is temporarily off.
    const startFollowup = dependencies.startFollowup ??
      (process.env.FEATURE_PERMANENT_VISITOR_CONSENT_GUARD === "true"
        ? startConsentProtectedSixWeekFollowup
        : startSixWeekVisitorFollowup);

    const result = await startFollowup({
      visitorId: req?.params?.visitorId,
      firstVisitDate: body.firstVisitDate,
      ownerStaffId: body.ownerStaffId,
      contactConsent: body.contactConsent,
      preferredContactMethod: body.preferredContactMethod,
      actorId: actorAuth.actorId
    });

    context.res = {
      status: result.status,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: result.accepted
        ? { ok: true, requestId, ...result }
        : { ok: false, requestId, error: result.error }
    };
  } catch (error: any) {
    logFunctionError(context, "postSixWeekVisitorFollowup", error, {
      requestId,
      visitorId: req?.params?.visitorId ?? null
    });

    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "SIX_WEEK_FOLLOWUP_START_FAILED",
        "Unable to start six-week visitor follow-up",
        requestId
      )
    };
  }
}
