import { authorizeCareRead, type CareReadIdentityDependencies } from "../_shared/authorizeCareRead";
import { readScopedCareList, type ScopedCareDependencies } from "../../services/care/readScopedCare";
import { requireApiKeyForFunction } from "../_shared/apiKey";
import {
  ensureTable,
  getFormationProfilesTableClient,
  listFormationProfiles,
  type FunctionFormationProfileEntity,
  CorrectionReplayUnavailableError
} from "../_shared/formation";
import { getVisitorById } from "../_shared/visitorsRepository";
import { isSyntheticVisitorRecord } from "../../services/visitors/isSyntheticVisitorRecord";
import {
  readCanonicalCareProjection
} from "../../services/care/readCanonicalCareProjection";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

function parseLimit(val: unknown, fallback = 200): number {
  const n = typeof val === "string" ? Number(val) : fallback;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(Math.trunc(n), 500));
}

function parseFilter(val: unknown): string | undefined {
  const text = typeof val === "string" ? val.trim() : "";
  return text.length > 0 ? text : undefined;
}

function parseCursor(val: unknown): string | undefined {
  const text = typeof val === "string" ? val.trim() : "";
  return text.length > 0 ? text : undefined;
}


export async function getCareCandidates(context: any, req: any, dependencies: CareReadIdentityDependencies & { scope?: ScopedCareDependencies } = {}): Promise<void> {
  const auth = requireApiKeyForFunction(req);

  if (!auth.ok) {
    context.res = {
      status: auth.status,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: auth.body
    };
    return;
  }

  const requestId = getRequestId(req);

  try {
    const limit = parseLimit(req?.query?.limit, 200);
    const requestedCursor = parseCursor(req?.query?.cursor);

    const carePriority = parseFilter(req?.query?.priority);
    const careAgeBucket = parseFilter(req?.query?.ageBucket);
    const escalationLevel = parseFilter(req?.query?.escalationLevel);
    const assignmentState = parseFilter(req?.query?.assignmentState);
    const assignmentBucket = parseFilter(req?.query?.assignmentBucket);

    const authority = await authorizeCareRead(req, dependencies);
    if (!authority.ok) {
      context.res = { status: authority.status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }, body: authority.body };
      return;
    }
    if (authority.actor && authority.actor.role !== "pastor") {
      const projected = await readScopedCareList(authority.actor, {
        carePriority, careAgeBucket, escalationLevel, assignmentState, assignmentBucket
      }, dependencies.scope);
      const previousIndex = requestedCursor ? projected.items.findIndex(item => item.visitorId === requestedCursor) : -1;
      if (requestedCursor && previousIndex < 0) {
        context.res = { status: 400, headers: { "cache-control": "no-store" }, body: { ok: false, error: "Invalid cursor" } };
        return;
      }
      const start = previousIndex + 1;
      const items = projected.items.slice(start, start + limit);
      const nextCursor = start + items.length < projected.items.length ? items[items.length - 1].visitorId : null;
      context.res = { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        body: { ok: true, requestId, count: items.length, limit, cursor: nextCursor, nextCursor,
          items, summary: projected.summary, projectionIntegrity: { orphanProfilesExcluded: 0 } } };
      return;
    }

    const table = getFormationProfilesTableClient();
    await ensureTable(table);

    const validProfiles: FunctionFormationProfileEntity[] = [];
    let orphanProfilesExcluded = 0;
    let cursor: string | undefined = requestedCursor;
    let nextCursor: string | undefined = undefined;
    let projected = await readCanonicalCareProjection({
      profiles: [],
      carePriority,
      careAgeBucket,
      escalationLevel,
      assignmentState,
      assignmentBucket
    });

    do {
      const page = await listFormationProfiles(table, {
        limit: 200,
        cursor
      });

      cursor = page.cursor ?? undefined;
      nextCursor = cursor;

      for (const profile of page.items) {
        const visitorId = String(profile.visitorId ?? "").trim();

        if (!visitorId) {
          orphanProfilesExcluded++;
          continue;
        }

        const visitor = await getVisitorById(visitorId);

        if (!visitor) {
          orphanProfilesExcluded++;
          continue;
        }

        if (isSyntheticVisitorRecord(visitor)) {
          continue;
        }

        validProfiles.push(profile);
      }

      projected = await readCanonicalCareProjection({
        profiles: validProfiles,
        carePriority,
        careAgeBucket,
        escalationLevel,
        assignmentState,
        assignmentBucket
      });
    } while (projected.items.length < limit && cursor);

    const pageItems = projected.items.slice(0, limit);

    context.res = {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: {
        ok: true,
        requestId,
        count: pageItems.length,
        limit,
        cursor: nextCursor,
        nextCursor,
        items: pageItems,
        summary: projected.summary,
        projectionIntegrity: {
          orphanProfilesExcluded
        }
      }
    };
  } catch (err: any) {
    if (err instanceof CorrectionReplayUnavailableError) {
      context.res = {
        status: 503,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          ok: false,
          requestId,
          error: err.code
        }
      };
      return;
    }

    logFunctionError(context, "getCareCandidates", err, {
      requestId,
      limit: req?.query?.limit ?? null,
      cursor: req?.query?.cursor ?? null
    });

    context.res = {
      status: 500,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: apiErrorBody(
        "GET_CARE_CANDIDATES_FAILED",
        "Unexpected care candidates error",
        requestId
      )
    };
  }
}
