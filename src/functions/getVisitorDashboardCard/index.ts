import { authorizeCompositePersonRead, type CompositePersonReadDependencies } from "../_shared/authorizeCompositePersonRead";
import { requireApiKeyForFunction } from "../_shared/apiKey";
import { readCanonicalVisitorDashboardCard } from "../../services/dashboard/readCanonicalVisitorDashboardCard";
import {
  readHighRiskStaffVisibility
} from "../_shared/highRiskStaffActor";
import {
  redactDashboardPastoralRisk
} from "../../services/authorization/redactDashboardPastoralRisk";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

export async function getVisitorDashboardCard(context: any, req: any, dependencies: CompositePersonReadDependencies & {
  readCard?: typeof readCanonicalVisitorDashboardCard;
} = {}): Promise<void> {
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

    const authority = await authorizeCompositePersonRead(req, dependencies);
    if (!authority.ok) {
      context.res = { status: authority.status,
        headers: { "content-type": "application/json; charset=utf-8" }, body: authority.body };
      return;
    }

    const visibility = authority.enforced
      ? { ok: true as const, canViewHighRiskAlerts: true }
      : await readHighRiskStaffVisibility(req);
    if (!visibility.ok) {
      context.res = { status: visibility.status,
        headers: { "content-type": "application/json; charset=utf-8" }, body: visibility.body };
      return;
    }

    const visitorId = String(req?.params?.id ?? "").trim();

    if (!visitorId) {
      context.res = {
        status: 400,
        body: { ok: false, error: "visitorId is required" }
      };
      return;
    }

    const canonicalCard =
      await (dependencies.readCard ?? readCanonicalVisitorDashboardCard)(visitorId);

    const card =
      redactDashboardPastoralRisk(
        canonicalCard,
        visibility.canViewHighRiskAlerts
      );

    context.res = {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        ok: true,
        requestId,
        visitorId,
        card
      }
    };

  } catch (err: any) {
    logFunctionError(context, "getVisitorDashboardCard", err, {
      requestId,
      visitorId: req?.params?.id ?? null
    });

    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "VISITOR_DASHBOARD_CARD_FAILED",
        "Unexpected visitor dashboard card error",
        requestId
      )
    };
  }
}
