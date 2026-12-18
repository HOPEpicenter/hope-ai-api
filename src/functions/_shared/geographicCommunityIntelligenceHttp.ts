import {
  GeographicProfileReadError, readGeographicProfile, type ReadGeographicProfileDependencies
} from "../../services/communityIntelligence/readGeographicProfile";
import { parseBearerToken, readUnambiguousHeader } from "./unambiguousRequestHeaders";

type GeographicRequest = {
  method?: string;
  headers?: unknown;
  rawHeaders?: unknown;
  params?: { geoId?: unknown };
};
type GeographicResponse = { status: number; headers: Record<string, string>; body: unknown };
export type GeographicCommunityIntelligenceHttpContext = { res?: GeographicResponse };
export type GeographicCommunityIntelligenceHttpConfiguration = {
  feature?: unknown;
  dependencies?: ReadGeographicProfileDependencies;
};

/** Unregistered, explicitly injected, default-off GET handler for isolated
 * synthetic tests. No Azure Function registration, live configuration or
 * accepted-snapshot provider. The only successful read is typed unavailable. */
export function createGeographicCommunityIntelligenceHttpHandler(
  configuration: GeographicCommunityIntelligenceHttpConfiguration = {}
) {
  return async (context: GeographicCommunityIntelligenceHttpContext, request: GeographicRequest): Promise<void> => {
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
      respond(404, { ok: false, error: "not_found" }); return;
    }
    if (typeof rawFeature !== "string" || rawFeature.trim().toLowerCase() !== "true") {
      respond(503, { ok: false, error: "unavailable" }); return;
    }
    if (request?.method !== "GET") {
      respond(405, { ok: false, error: "method_not_allowed" }); return;
    }
    const header = readUnambiguousHeader(request, "authorization");
    const token = header.present && header.valid && header.value.length <= 16400
      ? parseBearerToken({ headers: { authorization: header.value } }) : null;
    if (!token) {
      respond(401, { ok: false, error: "unauthorized" }); return;
    }
    if (!configuration.dependencies) {
      respond(503, { ok: false, error: "unavailable" }); return;
    }
    try {
      const profile = await readGeographicProfile(
        { accessToken: token, geoId: request.params?.geoId }, configuration.dependencies);
      if (profile.selectionStatus === "invalid") {
        respond(400, { ok: false, error: "invalid_input" });
      } else if (profile.selectionStatus === "unsupported") {
        respond(404, { ok: false, error: "not_found" });
      } else {
        // Defense in depth: this phase may never return snapshot contents.
        if (profile.snapshot !== null || profile.reason !== "NO_ACCEPTED_SNAPSHOT") {
          respond(503, { ok: false, error: "unavailable" }); return;
        }
        respond(200, { ok: true, profile });
      }
    } catch (error) {
      if (error instanceof GeographicProfileReadError && error.code === "ACCESS_DENIED") {
        respond(403, { ok: false, error: "unauthorized" });
      } else {
        respond(503, { ok: false, error: "unavailable" });
      }
    }
  };
}
