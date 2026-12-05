import { requireApiKeyForFunction } from "../_shared/apiKey";
import { resolveSixWeekAdministrativeOverride } from "../_shared/adminStaffActor";
import { getFeatureFlags } from "../../config/featureFlags";
import { getSixWeekScriptGuidance } from "../../domain/followups/sixWeekScriptGuidance";
import {
  readSixWeekVisitorFollowup
} from "../../services/followups/readSixWeekVisitorFollowups";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

export async function getSixWeekVisitorFollowup(
  context: any,
  req: any,
  dependencies: {
    resolveAdmin?: typeof resolveSixWeekAdministrativeOverride;
    readPlan?: typeof readSixWeekVisitorFollowup;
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

    const visitorId = String(req?.params?.visitorId ?? "").trim();

    if (!visitorId) {
      context.res = {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ok: false, requestId, error: "visitorId is required" }
      };
      return;
    }

    const administrative = await (
      dependencies.resolveAdmin ?? resolveSixWeekAdministrativeOverride
    )(req);
    if (!administrative.ok) {
      context.res = {
        status: administrative.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: administrative.body
      };
      return;
    }

    const plan = await (dependencies.readPlan ?? readSixWeekVisitorFollowup)(
      visitorId,
      req?.query?.asOf
    );

    context.res = plan
      ? {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: {
            ok: true,
            requestId,
            plan,
            ...(administrative.administrativeOverrideVerified === true
              ? { pastoralOversight: true }
              : {}),
            ...(getFeatureFlags().sixWeekScriptGuidance
              ? { guidance: getSixWeekScriptGuidance() }
              : {})
          }
        }
      : {
          status: 404,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ok: false, requestId, error: "Follow-up plan not found" }
        };
  } catch (error: any) {
    logFunctionError(context, "getSixWeekVisitorFollowup", error, {
      requestId,
      visitorId: req?.params?.visitorId ?? null
    });

    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "SIX_WEEK_FOLLOWUP_READ_FAILED",
        error?.message ?? "Unable to read six-week visitor follow-up",
        requestId
      )
    };
  }
}
