import { authorizeCareMutation, type CareReadIdentityDependencies } from "../_shared/authorizeCareRead";
import { randomUUID } from "node:crypto";
import { requireApiKeyForFunction } from "../_shared/apiKey";
import {
  ensureFormationTables,
  recordFormationEventV1,
  type FunctionFormationProfileEntity
} from "../_shared/formation";
import { getVisitorById } from "../_shared/visitorsRepository";
import { readCareCandidateByVisitorId } from "../../services/care/readCareCandidateByVisitorId";
import { resolveMutationSource } from "../../services/events/resolveMutationSource";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";
import {
  requireCareOwnerActor
} from "../_shared/careOwnerStaffActor";

function toCareProfileInput(profile: FunctionFormationProfileEntity) {
  return {
    visitorId: profile.visitorId,
    assignedTo: profile.assignedTo ?? null,
    lastFollowupOutcome: profile.lastFollowupOutcome ?? null,
    lastFollowupOutcomeAt: profile.lastFollowupOutcomeAt ?? null
  };
}

export async function postCareCandidateUnassign(
  context: any,
  req: any,
  dependencies: CareReadIdentityDependencies & {
    getVisitor?: typeof getVisitorById;
    ensureTables?: typeof ensureFormationTables;
    recordEvent?: typeof recordFormationEventV1;
  } = {}
): Promise<void> {
  const requestId = getRequestId(req);

  try {
    const auth = requireApiKeyForFunction(req);
    if (!auth.ok) {
      context.log.warn("postCareCandidateUnassign auth rejected");
      context.res = {
        status: auth.status,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          ...auth.body,
          authRejectedBy: "postCareCandidateUnassign"
        }
      };
      return;
    }

    const authority = await authorizeCareMutation(req, dependencies);
    if (!authority.ok) {
      context.res = { status: authority.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, body: authority.body };
      return;
    }
    const visitorId = String(req?.params?.visitorId ?? "").trim();
    const eventId = String(req?.body?.eventId ?? "").trim() || randomUUID();

    if (!visitorId) {
      context.res = {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ok: false, error: "visitorId is required" }
      };
      return;
    }


    let actorId: string;
    if (authority.actor) {
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
      if (typeof req?.body?.eventId !== "string" || !uuid.test(req.body.eventId)) {
        context.res = { status: 400, headers: { "cache-control": "no-store" }, body: { ok: false, error: "Invalid Care operation ID" } };
        return;
      }
      actorId = authority.actor.verifiedStaffId;
    } else {
      const actorAuthorization = await requireCareOwnerActor(req);
      if (!actorAuthorization.ok) {
        context.res = {
          status: actorAuthorization.status,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ...actorAuthorization.body, authRejectedBy: "postCareCandidateUnassign" }
        };
        return;
      }
      actorId = actorAuthorization.actor.staffId;
    }

    const visitor = await (dependencies.getVisitor ?? getVisitorById)(visitorId);

    if (!visitor || (authority.actor && visitor.visitorId !== visitorId)) {
      context.res = {
        status: 404,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: { ok: false, error: "not found" }
      };
      return;
    }

    await (dependencies.ensureTables ?? ensureFormationTables)();

    const eventResult = await (dependencies.recordEvent ?? recordFormationEventV1)({
      v: 1,
      eventId,
      visitorId,
      type: "FOLLOWUP_UNASSIGNED",
      occurredAt: new Date().toISOString(),
      source: resolveMutationSource({
        system: "hope-dashboard-next",
        actorId
      }),
      data: {}
    });

    // Restrictive removal does not initiate contact. Do not report a
    // legacy duplicate or unresolved projection as a successful removal.
    if (authority.actor && (!eventResult.accepted ||
        eventResult.visitorId !== visitorId || eventResult.profile.visitorId !== visitorId ||
        eventResult.profile.assignedTo != null)) {
      context.res = { status: 409, headers: { "cache-control": "no-store" },
        body: { ok: false, error: "Care removal requires reconciliation" } };
      return;
    }
    const result = readCareCandidateByVisitorId({
      visitorId,
      profiles: [toCareProfileInput(eventResult.profile)]
    });

    context.res = {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        ok: true,
        requestId,
        found: result.found,
        item: result.item
      }
    };
  } catch (err: any) {
    logFunctionError(context, "postCareCandidateUnassign", err, {
      requestId,
      visitorId: req?.params?.visitorId ?? null
    });

    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "POST_CARE_CANDIDATE_UNASSIGN_FAILED",
        "Unexpected care candidate unassignment error",
        requestId
      )
    };
  }
}


