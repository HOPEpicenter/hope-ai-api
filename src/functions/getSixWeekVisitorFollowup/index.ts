import { requireApiKeyForFunction } from "../_shared/apiKey";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import { resolveSixWeekAdministrativeOverride } from "../_shared/adminStaffActor";
import { resolveSixWeekActorAuthorization } from "../_shared/sixWeekStaffActor";
import { readSixWeekOwnerOptions, readSixWeekTaskCapability } from "../../services/followups/sixWeekVisitorFollowupCommands";
import { getFeatureFlags } from "../../config/featureFlags";
import { getSixWeekScriptGuidance } from "../../domain/followups/sixWeekScriptGuidance";
import { readSixWeekCareRecoveryStatus } from "../../services/followups/readSixWeekCareRecoveryStatus";
import { readPastoralMinistryAreas } from "../../services/ministryAreas/readPastoralMinistryAreas";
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
    resolveActor?: typeof resolveSixWeekActorAuthorization;
    readOwnerOptions?: typeof readSixWeekOwnerOptions;
    readPastoralAreas?: typeof readPastoralMinistryAreas;
    readTaskCapability?: typeof readSixWeekTaskCapability;
    readCareRecoveryStatus?: typeof readSixWeekCareRecoveryStatus;
    identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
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

    const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    const recoveryRequested = getFeatureFlags().sixWeekCareRecoveryStatus &&
      req?.query?.careSyncRecovery === "true";
    if (recoveryRequested && !configuration) {
      context.res = { status: 403,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ok: false, requestId, error: "Unauthorized" } };
      return;
    }
    if (configuration) {
      const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
      if (!verified.ok) {
        context.res = { status: verified.status,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: verified.body };
        return;
      }
      if (recoveryRequested) {
        if (verified.actor.role !== "pastor" || verified.actor.active !== true) {
          context.res = { status: 403,
            headers: { "content-type": "application/json; charset=utf-8" },
            body: { ok: false, requestId, error: "Unauthorized" } };
          return;
        }
        try {
          const careSyncRecovery = await (
            dependencies.readCareRecoveryStatus ?? readSixWeekCareRecoveryStatus
          )(visitorId, verified.actor);
          context.res = { status: 200,
            headers: { "content-type": "application/json; charset=utf-8" },
            body: { ok: true, requestId, careSyncRecovery } };
        } catch (error) {
          logFunctionError(context, "getSixWeekVisitorFollowup.careSyncRecovery", error, { requestId });
          context.res = { status: 503,
            headers: { "content-type": "application/json; charset=utf-8" },
            body: { ok: false, requestId, error: "Care synchronization status unavailable" } };
        }
        return;
      }
      const plan = await (dependencies.readPlan ?? readSixWeekVisitorFollowup)(
        visitorId, req?.query?.asOf, { trustedMinistryActor: verified.actor }
      );
      if (!plan) {
        context.res = { status: 404,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ok: false, requestId, error: "Follow-up plan not found" } };
        return;
      }
      let taskCapability: Awaited<ReturnType<typeof readSixWeekTaskCapability>> = null;
      let taskCapabilityUnavailable = false;
      try {
        taskCapability = await (dependencies.readTaskCapability ?? readSixWeekTaskCapability)(plan, verified.actor);
      } catch (error) {
        taskCapabilityUnavailable = true;
        logFunctionError(context, "getSixWeekVisitorFollowup.taskCapability", error, { requestId, visitorId });
      }
      let ownerOptions: Awaited<ReturnType<typeof readSixWeekOwnerOptions>> | undefined;
      let areaOptions: Awaited<ReturnType<typeof readPastoralMinistryAreas>> | undefined;
      const requiresMinistryArea = verified.actor.role === "pastor" &&
        (plan.status === "active" || plan.status === "paused") &&
        !plan.responsibleMinistryAreaId;
      if (req?.query?.includeOwnerOptions === "true") {
        ownerOptions = [];
        if (verified.actor.role === "pastor" || verified.actor.role === "ministry_leader") {
          try {
            ownerOptions = await (dependencies.readOwnerOptions ?? readSixWeekOwnerOptions)(
              plan, verified.actor.verifiedStaffId, undefined,
              { trustedMinistryActor: verified.actor }
            );
          } catch (error) {
            ownerOptions = [];
            logFunctionError(context, "getSixWeekVisitorFollowup.ownerOptions", error, { requestId, visitorId });
          }
        }
        if (requiresMinistryArea && ownerOptions.length > 0) {
          try {
            areaOptions = await (dependencies.readPastoralAreas ?? readPastoralMinistryAreas)();
          } catch (error) {
            areaOptions = [];
            logFunctionError(context, "getSixWeekVisitorFollowup.areaOptions", error, { requestId, visitorId });
          }
        }
      }
      context.res = { status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          ok: true, requestId, plan,
          ...(taskCapability ? { taskCapability } : {}),
          ...(taskCapabilityUnavailable ? { taskCapabilityUnavailable: true } : {}),
          ...(verified.actor.role === "pastor" ? {
            pastoralOversight: true,
            pastoralOversightOnly: plan.ownerStaffId !== verified.actor.verifiedStaffId
          } : {}),
          ...(requiresMinistryArea ? { requiresMinistryArea: true } : {}),
          ...(areaOptions !== undefined ? { areaOptions } : {}),
          ...(ownerOptions !== undefined ? { ownerOptions } : {}),
          ...(getFeatureFlags().sixWeekScriptGuidance ? { guidance: getSixWeekScriptGuidance() } : {})
        } };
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

    let actorId = administrative.actorId;
    const includeOwnerOptions = req?.query?.includeOwnerOptions === "true";
    if (includeOwnerOptions && !actorId) {
      const actor = await (
        dependencies.resolveActor ?? resolveSixWeekActorAuthorization
      )(req);
      if (!actor.ok) {
        context.res = {
          status: actor.status,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: actor.body
        };
        return;
      }
      actorId = actor.actorId;
    }

    const plan = await (dependencies.readPlan ?? readSixWeekVisitorFollowup)(
      visitorId,
      req?.query?.asOf
    );

    let ownerOptions: Awaited<ReturnType<typeof readSixWeekOwnerOptions>> | undefined;
    if (plan && includeOwnerOptions && actorId) {
      try {
        ownerOptions = await (dependencies.readOwnerOptions ?? readSixWeekOwnerOptions)(
          plan, actorId, administrative.administrativeOverrideVerified
        );
      } catch (error) {
        ownerOptions = [];
        logFunctionError(context, "getSixWeekVisitorFollowup.ownerOptions", error, {
          requestId,
          visitorId
        });
      }
    }

    context.res = plan
      ? {
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: {
            ok: true,
            requestId,
            plan,
            ...(ownerOptions !== undefined ? { ownerOptions } : {}),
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
