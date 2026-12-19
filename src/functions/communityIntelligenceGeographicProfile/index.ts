import { createGeographicCommunityIntelligenceHttpHandler, type GeographicCommunityIntelligenceHttpContext } from "../_shared/geographicCommunityIntelligenceHttp";
import { getTableClient } from "../_shared/tableClient";
import { GeographicSnapshotStorageRepository } from "../../repositories/geographicSnapshotStorageRepository";
import { CommunityIntelligencePackageLifecycleRepository } from "../../repositories/communityIntelligencePackageLifecycleRepository";
import { createEntraTenantSigningKeyResolver, type EntraStaffTokenVerificationConfiguration } from "../../services/authorization/verifyEntraStaffAccessToken";

type GeographicProfileRequest = {
  method?: string;
  headers?: unknown;
  rawHeaders?: unknown;
  params?: { geoId?: unknown };
};

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function list(value: string | undefined): string[] {
  return value?.split(",").map(item => item.trim()).filter(Boolean) ?? [];
}

function verificationConfiguration(): EntraStaffTokenVerificationConfiguration | null {
  const tenantId = process.env.HOPE_ENTRA_TENANT_ID?.trim() ?? "";
  const audience = process.env.HOPE_ENTRA_API_AUDIENCE?.trim() ?? "";
  const allowedClientApplicationIds = list(process.env.HOPE_ENTRA_ALLOWED_CLIENT_APP_IDS);
  const scopes = list(process.env.HOPE_ENTRA_REQUIRED_SCOPES);
  if (!GUID_PATTERN.test(tenantId) || !audience ||
      allowedClientApplicationIds.length === 0 ||
      !allowedClientApplicationIds.every(id => GUID_PATTERN.test(id)) ||
      !scopes.includes("staff.access")) {
    return null;
  }
  return {
    tenantId,
    audience,
    allowedClientApplicationIds,
    requiredPermissions: { scopes: ["staff.access"] }
  };
}

function respond(
  context: GeographicCommunityIntelligenceHttpContext,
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

export async function communityIntelligenceGeographicProfile(
  context: GeographicCommunityIntelligenceHttpContext,
  request: GeographicProfileRequest
): Promise<void> {
  const backendMode = process.env.HOPE_COMMUNITY_INTELLIGENCE_BACKEND_MODE
    ?.trim().toLowerCase();
  if (backendMode !== "isolated") {
    respond(context, 404, { ok: false, error: "not_found" });
    return;
  }

  const feature = process.env.FEATURE_HOPE_COMMUNITY_INTELLIGENCE_GEOGRAPHIC_PROFILE_READ
    ?.trim().toLowerCase();
  if (feature === undefined || feature === "" || feature === "false") {
    respond(context, 404, { ok: false, error: "not_found" });
    return;
  }
  if (feature !== "true") {
    respond(context, 503, { ok: false, error: "unavailable" });
    return;
  }

  const tableName = process.env.HOPE_COMMUNITY_INTELLIGENCE_TABLE_NAME?.trim() ?? "";
  const verification = verificationConfiguration();
  if (!tableName || !verification) {
    respond(context, 503, { ok: false, error: "unavailable" });
    return;
  }

  let lifecycleRepository: CommunityIntelligencePackageLifecycleRepository | undefined;
  let snapshots: GeographicSnapshotStorageRepository | undefined;
  const repositories = () => {
    if (!lifecycleRepository || !snapshots) {
      const table = getTableClient(tableName);
      lifecycleRepository = new CommunityIntelligencePackageLifecycleRepository(table);
      snapshots = new GeographicSnapshotStorageRepository(table);
    }
    if (!lifecycleRepository || !snapshots) {
      throw new Error("COMMUNITY_INTELLIGENCE_STORAGE_UNAVAILABLE");
    }
    return { lifecycleRepository, snapshots };
  };

  const handler = createGeographicCommunityIntelligenceHttpHandler({
    feature,
    dependencies: {
      verification,
      authorization: {
        readStaffDirectory: async () => {
          const { readCanonicalStaffDirectory } =
            await import("../../services/staff/readCanonicalStaffDirectory");
          return readCanonicalStaffDirectory();
        },
        resolveSigningKey: createEntraTenantSigningKeyResolver(verification.tenantId)
      },
      readActiveAcceptedPackage: () =>
        repositories().lifecycleRepository.getActiveAcceptedPackage(),
      readSnapshot: snapshotKey => repositories().snapshots.get(snapshotKey)
    }
  });
  await handler(context, request);
}
