import type { PrivateCurriculumReadConfiguration } from "../../services/curriculum/privateCurriculumReadService";
import { requireAdminApiKeyForFunction } from "../_shared/adminApiKey";
import { parseBearerToken, readUnambiguousHeader } from "../_shared/unambiguousRequestHeaders";

type PrivateCurriculumRequest = {
  method?: string;
  headers?: unknown;
  rawHeaders?: unknown;
  params?: { week?: unknown };
};

type PrivateCurriculumResponse = {
  status: number;
  headers: Record<string, string>;
  body: unknown;
};

export type PrivateCurriculumContext = { res?: PrivateCurriculumResponse };

export type PrivateCurriculumHttpDependencies = {
  getConfiguration?: () => PrivateCurriculumReadConfiguration | null;
};

export function createPrivateCurriculumHandler(
  dependencies: PrivateCurriculumHttpDependencies = {}
) {
  return async (context: PrivateCurriculumContext, request: PrivateCurriculumRequest): Promise<void> => {
    function respond(status: number, body: unknown): void {
      context.res = {
        status,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff"
        },
        body
      };
    }

    const feature = process.env.FEATURE_PRIVATE_CURRICULUM_READ?.trim().toLowerCase() ?? "";
    if (feature === "" || feature === "false") {
      respond(404, { ok: false, error: "not_found" });
      return;
    }
    if (feature !== "true") {
      respond(503, { ok: false, error: "unavailable" });
      return;
    }
    if (request?.method !== "GET") {
      respond(405, { ok: false, error: "method_not_allowed" });
      return;
    }

    try {
      const keyHeader = readUnambiguousHeader(request, "x-admin-api-key");
      if (!keyHeader.present || !keyHeader.valid || !keyHeader.value) {
        respond(401, { ok: false, error: "unauthorized" });
        return;
      }
      const apiKey = requireAdminApiKeyForFunction(request);
      if (!apiKey.ok) {
        respond(apiKey.status === 500 ? 503 : 401, { ok: false, error: "unauthorized" });
        return;
      }
      const authorization = readUnambiguousHeader(request, "authorization");
      const token = authorization.present && authorization.valid && authorization.value.length <= 16400
        ? parseBearerToken(request)
        : null;
      if (!token) {
        respond(401, { ok: false, error: "unauthorized" });
        return;
      }

      const { createPrivateCurriculumReadService } =
        await import("../../services/curriculum/privateCurriculumReadService");
      const configuration = dependencies.getConfiguration?.();
      if (!configuration) {
        respond(503, { ok: false, error: "unavailable" });
        return;
      }
      const service = createPrivateCurriculumReadService(configuration);
      const week = request.params?.week;
      if (week === undefined) {
        const catalog = await service.readCatalog(token);
        respond(200, { ok: true, curriculum: catalog });
        return;
      }
      const weekNumber = typeof week === "string" && /^(?:[1-9]|[1-4][0-9]|5[0-2])$/.test(week)
        ? Number(week)
        : Number.NaN;
      const module = await service.readWeek(token, weekNumber);
      respond(200, { ok: true, week: module });
    } catch (error) {
      if (error instanceof Error && error.name === "PrivateCurriculumError" &&
          "code" in error && error.code === "ACCESS_DENIED") {
        respond(403, { ok: false, error: "unauthorized" });
      } else if (error instanceof Error && error.name === "PrivateCurriculumError" &&
          "code" in error && error.code === "INVALID_WEEK") {
        respond(400, { ok: false, error: "invalid_week" });
      } else {
        respond(503, { ok: false, error: "unavailable" });
      }
    }
  };
}

export const getPrivateCurriculum = createPrivateCurriculumHandler();
