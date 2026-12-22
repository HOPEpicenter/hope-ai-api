import type { EntraStaffTokenVerificationConfiguration } from "../../services/authorization/verifyEntraStaffAccessToken";
import {
  EntraStaffAuthorizationConfigurationError,
  getCommunityIntelligenceClientApplicationId
} from "../../config/entraStaffAuthorization";
import { getTableClient } from "../_shared/tableClient";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { GeographicSnapshotStorageRepository } from "../../repositories/geographicSnapshotStorageRepository";
import { CommunityIntelligencePackageLifecycleRepository } from "../../repositories/communityIntelligencePackageLifecycleRepository";
import { createSourcePackageLifecycleService } from "../../services/communityIntelligence/sourcePackageLifecycle";

type LifecycleRequest = {
  method?: string;
  headers?: unknown;
  rawHeaders?: unknown;
  body?: unknown;
};

type LifecycleResponse = {
  status: number;
  headers: Record<string, string>;
  body: unknown;
};

type LifecycleContext = { res?: LifecycleResponse };

function list(value: string | undefined): string[] {
  return value?.split(",").map(item => item.trim()).filter(Boolean) ?? [];
}

function verificationConfiguration():
  EntraStaffTokenVerificationConfiguration | null {
  const tenantId = process.env.HOPE_ENTRA_TENANT_ID?.trim() ?? "";
  const audience = process.env.HOPE_ENTRA_API_AUDIENCE?.trim() ?? "";
  const allowedClientApplicationIds =
    list(process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS);
  const scopes = list(process.env.HOPE_ENTRA_REQUIRED_SCOPES);
  const roles = list(process.env.HOPE_ENTRA_REQUIRED_ROLES);
  let communityIntelligenceClientApplicationId: string | undefined;
  try {
    communityIntelligenceClientApplicationId =
      getCommunityIntelligenceClientApplicationId(process.env);
  } catch (error) {
    if (error instanceof EntraStaffAuthorizationConfigurationError) {
      return null;
    }
    throw error;
  }
  if (!tenantId || !audience ||
      allowedClientApplicationIds.length === 0 ||
      !scopes.includes("staff.access")) {
    return null;
  }
  return {
    tenantId,
    audience,
    allowedClientApplicationIds,
    requiredPermissions: { scopes, roles },
    ...(communityIntelligenceClientApplicationId
      ? {
          deniedClientApplicationIds: [
            communityIntelligenceClientApplicationId
          ]
        }
      : {})
  };
}

function respond(
  context: LifecycleContext,
  status: number,
  body: unknown
): void {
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

function publicError(error: unknown): { status: number; code: string } {
  const code = error instanceof Error ? error.message : "";
  if (code === "INVALID_PACKAGE_LIFECYCLE_COMMAND" ||
      code === "INVALID_PACKAGE_CANDIDATE_REFERENCES" ||
      code === "INVALID_SOURCE_PACKAGE_BINDING" ||
      code === "INVALID_SOURCE_MANIFEST_DIGEST") {
    return { status: 400, code: "invalid_input" };
  }
  if (code === "DESIGNATED_PASTOR_AUTHORIZATION_REQUIRED") {
    return { status: 403, code: "unauthorized" };
  }
  if (code === "PACKAGE_LIFECYCLE_REVISION_CONFLICT" ||
      code === "PACKAGE_VERSION_NOT_ACCEPTED" ||
      code === "PACKAGE_VERSION_ALREADY_ACTIVE" ||
      code === "PACKAGE_ROLLBACK_NOT_AVAILABLE" ||
      code === "PACKAGE_ROLLBACK_TARGET_NOT_PREVIOUSLY_ACTIVE" ||
      code === "PACKAGE_ACCEPTANCE_REFERENCE_CONFLICT" ||
      code === "SOURCE_MANIFEST_NOT_APPROVED" ||
      code === "SOURCE_PACKAGE_CANDIDATE_MISSING" ||
      code === "SOURCE_PACKAGE_CANDIDATE_NOT_APPROVED") {
    return { status: 409, code: "conflict" };
  }
  return { status: 503, code: "unavailable" };
}

export async function communityIntelligencePackageLifecycle(
  context: LifecycleContext,
  request: LifecycleRequest
): Promise<void> {
  const backendMode =
    process.env.HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE?.trim().toLowerCase();
  if (backendMode !== "isolated") {
    respond(context, 404, { ok: false, error: "not_found" });
    return;
  }
  const feature = process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_PACKAGE_LIFECYCLE
    ?.trim().toLowerCase();
  if (feature === undefined || feature === "" || feature === "false") {
    respond(context, 404, { ok: false, error: "not_found" });
    return;
  }
  if (feature !== "true") {
    respond(context, 503, { ok: false, error: "unavailable" });
    return;
  }
  if (request?.method?.toUpperCase() !== "POST") {
    respond(context, 405, { ok: false, error: "method_not_allowed" });
    return;
  }

  const designatedSeniorPastorStaffId =
    process.env.HOPE_COMMUNITY_INTELLIGENCE_ACCEPTOR_STAFF_ID?.trim() ?? "";
  const tableName =
    process.env.HOPE_COMMUNITY_INTELLIGENCE_TABLE_NAME?.trim() ?? "";
  const verification = verificationConfiguration();
  if (!designatedSeniorPastorStaffId || !tableName || !verification) {
    respond(context, 503, { ok: false, error: "unavailable" });
    return;
  }

  const authentication = await requireAuthenticatedMinistryActor(
    request,
    verification
  );
  if (!authentication.ok) {
    respond(context, authentication.status, authentication.body);
    return;
  }

  try {
    const table = getTableClient(tableName);
    const repository =
      new CommunityIntelligencePackageLifecycleRepository(table);
    const candidateSnapshots = new GeographicSnapshotStorageRepository(table);
    const service = createSourcePackageLifecycleService(repository, {
      designatedSeniorPastorStaffId
    }, candidateSnapshots);
    const result = await service.execute(request.body, authentication.actor);
    respond(context, 200, { ok: true, result });
  } catch (error) {
    const result = publicError(error);
    respond(context, result.status, { ok: false, error: result.code });
  }
}
