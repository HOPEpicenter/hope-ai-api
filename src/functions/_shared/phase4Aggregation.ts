import { authorizeCompositePersonRead, type CompositePersonReadDependencies } from "./authorizeCompositePersonRead";
import { requireApiKeyForFunction } from "./apiKey";
import {
  Phase4AggregationDisabledError,
  readPhase4Aggregate
} from "../../services/aggregation/readPhase4Aggregate";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

export async function handlePhase4AggregationRead(
  context: any,
  req: any,
  select: (aggregate: any) => Record<string, unknown>,
  dependencies: CompositePersonReadDependencies & {
    readAggregate?: typeof readPhase4Aggregate;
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

    const visitorId = String(req?.params?.id ?? req?.query?.visitorId ?? "").trim();
    if (!visitorId) {
      context.res = {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: apiErrorBody("VALIDATION_ERROR", "visitorId is required", requestId)
      };
      return;
    }

    const authority = await authorizeCompositePersonRead(req, dependencies);
    if (!authority.ok) {
      context.res = { status: authority.status,
        headers: { "content-type": "application/json; charset=utf-8" }, body: authority.body };
      return;
    }

    const aggregate = await (dependencies.readAggregate ?? readPhase4Aggregate)(visitorId);

    context.res = {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: { ok: true, ...select(aggregate) }
    };
  } catch (error: any) {
    if (error instanceof Phase4AggregationDisabledError) {
      context.res = {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: apiErrorBody(error.code, error.message, requestId)
      };
      return;
    }

    logFunctionError(context, "phase4AggregationRead", error, { requestId });

    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "PHASE4_AGGREGATION_READ_FAILED",
        error?.message ?? "Unable to read Phase 4 aggregation",
        requestId
      )
    };
  }
}