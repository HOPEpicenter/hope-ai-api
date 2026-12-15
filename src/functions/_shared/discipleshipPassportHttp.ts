import {
  DigitalDiscipleshipPassportError,
  readDigitalDiscipleshipPassport,
  type ReadDigitalDiscipleshipPassportDependencies
} from "../../services/discipleship/readDigitalDiscipleshipPassport";
import { parseBearerToken, readUnambiguousHeader } from "./unambiguousRequestHeaders";
import { DiscipleshipRuntimeError, type createDisconnectedDiscipleshipRuntime } from "../../services/discipleship/createDisconnectedDiscipleshipRuntime";

type PassportRequest = {
  method?: string;
  headers?: unknown;
  rawHeaders?: unknown;
  params?: { visitorId?: unknown };
};

type PassportResponse = {
  status: number;
  headers: Record<string, string>;
  body: unknown;
};

export type DiscipleshipPassportHttpContext = { res?: PassportResponse };

export type DiscipleshipPassportHttpConfiguration = {
  feature?: unknown;
  dependencies?: ReadDigitalDiscipleshipPassportDependencies;
  runtime?: Pick<ReturnType<typeof createDisconnectedDiscipleshipRuntime>, "readPassport">;
};

// This unregistered adapter accepts only explicitly injected synthetic providers.
export function createDiscipleshipPassportHttpHandler(
  configuration: DiscipleshipPassportHttpConfiguration = {}
) {
  return async (context: DiscipleshipPassportHttpContext, request: PassportRequest): Promise<void> => {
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

    const rawFeature = configuration.feature;
    if (rawFeature === undefined || (typeof rawFeature === "string" &&
        (rawFeature.trim() === "" || rawFeature.trim().toLowerCase() === "false"))) {
      respond(404, { ok: false, error: "not_found" });
      return;
    }
    if (typeof rawFeature !== "string" || rawFeature.trim().toLowerCase() !== "true") {
      respond(503, { ok: false, error: "unavailable" });
      return;
    }
    if (request?.method !== "GET") {
      respond(405, { ok: false, error: "method_not_allowed" });
      return;
    }

    const header = readUnambiguousHeader(request, "authorization");
    const token = header.present && header.valid && header.value.length <= 16400
      ? parseBearerToken({ headers: { authorization: header.value } })
      : null;
    if (!token) {
      respond(401, { ok: false, error: "unauthorized" });
      return;
    }
    const { runtime, dependencies } = configuration;
    if ((!runtime && !dependencies) || (runtime && dependencies) || (runtime && typeof runtime.readPassport !== "function")) {
      respond(503, { ok: false, error: "unavailable" });
      return;
    }

    try {
      const visitorId = typeof request.params?.visitorId === "string" ? request.params.visitorId : "";
      const input = { accessToken: token, visitorId };
      const passport = runtime ? await runtime.readPassport(input) : await readDigitalDiscipleshipPassport(input, dependencies!);
      respond(200, { ok: true, passport });
    } catch (error) {
      if (error instanceof DiscipleshipRuntimeError && error.code === "DISABLED") {
        respond(404, { ok: false, error: "not_found" });
      } else if ((error instanceof DigitalDiscipleshipPassportError || error instanceof DiscipleshipRuntimeError) && error.code === "ACCESS_DENIED") {
        respond(403, { ok: false, error: "unauthorized" });
      } else if (error instanceof DigitalDiscipleshipPassportError && error.code === "INVALID_INPUT") {
        respond(400, { ok: false, error: "invalid_input" });
      } else {
        respond(503, { ok: false, error: "unavailable" });
      }
    }
  };
}
