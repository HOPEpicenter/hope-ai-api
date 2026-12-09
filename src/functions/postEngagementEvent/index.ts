import { requireRegistrationEventContactPermission } from "../../services/followups/requireRegistrationEventContactPermission";
import type { RegistrationConsentReader } from "../../services/followups/requireCurrentRegistrationContactPermission";
import { validateEngagementEventEnvelopeV1Strict } from "../../contracts/engagementEvent.v1";
import { EngagementEventsRepository } from "../../repositories/engagementEventsRepository";
import { EngagementsService } from "../../services/engagements/engagementsService";
import { resolveMutationSource } from "../../services/events/resolveMutationSource";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";
import { requireApiKeyForFunction } from "../_shared/apiKey";
import { recordFormationEventV1 } from "../_shared/formation";
import {
  resolveFormationMutationActorAuthorization,
  authorizeTrustedNextStep
} from "../../services/authorization/formationMutationActor";
import { holdAlternateCareOwnership } from "../../services/authorization/holdAlternateCareOwnership";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";

const service = new EngagementsService(new EngagementEventsRepository());

export type EngagementEventConsentDependencies = {
  authorizeActor?: typeof resolveFormationMutationActorAuthorization;
  readRegistrationConsent?: RegistrationConsentReader;
  recordFormation?: typeof recordFormationEventV1;
  appendEngagement?: typeof service.appendEvent;
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
};

export async function postEngagementEvent(context: any, req: any, dependencies: EngagementEventConsentDependencies = {}): Promise<void> {
  const requestId = getRequestId(req);

  try {
    const auth = requireApiKeyForFunction(req);
    if (!auth.ok) {
      context.log.warn("postEngagementEvent auth rejected");
      context.res = {
        status: auth.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          ...auth.body,
          authRejectedBy: "postEngagementEvent"
        }
      };
      return;
    }

    const body = req?.body ?? {};
    const ownershipHold = holdAlternateCareOwnership(body?.type);
    if (ownershipHold) {
      context.res = { ...ownershipHold, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } };
      return;
    }
    const parsed = validateEngagementEventEnvelopeV1Strict(body);

    if (!parsed.ok) {
      context.res = {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          ok: false,
          requestId,
          error: {
            code: "VALIDATION_ERROR",
            message: "Body validation failed",
            details: parsed.issues
          }
        }
      };
      return;
    }

    const evt = parsed.value;

    if (!evt.visitorId || typeof evt.visitorId !== "string" || evt.visitorId.trim() === "") {
      throw new Error("visitorId must be a non-empty string");
    }

    if (!evt.type || typeof evt.type !== "string" || evt.type.trim() === "") {
      throw new Error("type must be a non-empty string");
    }

    const occurredAtDate = new Date(evt.occurredAt);
    if (isNaN(occurredAtDate.getTime())) {
      throw new Error("occurredAt must be valid ISO datetime");
    }

    const now = Date.now();
    if (occurredAtDate.getTime() > now + 5 * 60 * 1000) {
      throw new Error("occurredAt cannot be in the future");
    }


    const type = String(evt.type ?? "").trim();

    const trustedNextStep = await authorizeTrustedNextStep(
      req, type, evt.source.actorId, dependencies.identity, dependencies.authorizeActor
    );
    const actorAuth = trustedNextStep ??
      await (dependencies.authorizeActor ?? resolveFormationMutationActorAuthorization)(
        req,
        type,
        evt.source.actorId
      );

    if (!actorAuth.ok) {
      context.res = {
        status: actorAuth.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          ...actorAuth.body,
          requestId
        }
      };
      return;
    }

    const formationTypes = [
      "FOLLOWUP_ASSIGNED",
      "FOLLOWUP_CONTACTED",
      "FOLLOWUP_OUTCOME_RECORDED",
      "FOLLOWUP_UNASSIGNED"
    ];

    const consentFailure = await requireRegistrationEventContactPermission(
      evt?.visitorId, type, evt?.data, dependencies.readRegistrationConsent
    );
    if (consentFailure) {
      context.res = {
        status: consentFailure.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ok: false, requestId, error: consentFailure.error }
      };
      return;
    }

    await (dependencies.appendEngagement ?? ((event) => service.appendEvent(event)))(evt);

    if (formationTypes.includes(type)) {
      await (dependencies.recordFormation ?? recordFormationEventV1)({
        v: 1,
        eventId: evt.eventId,
        visitorId: evt.visitorId,
        type,
        occurredAt: evt.occurredAt,
        source: resolveMutationSource({
          system: "engagements",
          actorId: evt.source.actorId
        }),
        data: evt.data ?? {}
      });
    }

    context.res = {
      status: 202,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        ok: true,
        requestId,
        accepted: true,
        v: 1
      }
    };
  } catch (err: any) {
    logFunctionError(context, "postEngagementEvent", err, {
      requestId,
      visitorId: req?.body?.visitorId ?? null,
      eventId: req?.body?.eventId ?? null,
      type: req?.body?.type ?? null
    });

    context.res = {
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "ENGAGEMENT_EVENT_BAD_REQUEST",
        err?.message ?? "Bad Request",
        requestId
      )
    };
  }
}
