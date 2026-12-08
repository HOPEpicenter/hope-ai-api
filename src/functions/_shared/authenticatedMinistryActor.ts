import type { MinistryAuthorizationContextV1 } from "../../contracts/ministryAuthorizationPolicy.v1";
import {
  resolveTrustedMinistryAuthorizationContext,
  type ResolveTrustedMinistryAuthorizationContextDependencies
} from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../../services/authorization/verifyEntraStaffAccessToken";
import { requireApiKeyForFunction } from "./apiKey";
import { readUnambiguousHeader, parseBearerToken } from "./unambiguousRequestHeaders";

export type AuthenticatedMinistryActorResult =
  | { ok: true; actor: MinistryAuthorizationContextV1 }
  | { ok: false; status: number; body: { ok: false; error: string } };

function denied(status: number): AuthenticatedMinistryActorResult {
  return { ok: false, status, body: { ok: false, error: "Unauthorized" } };
}

/**
 * Strict request identity boundary for the permanent ministry application.
 * Configuration and dependencies must come from trusted server code.
 * No legacy actor-header fallback and no administrative override.
 * Identity alone does not authorize reading or changing a ministry record.
 * Callers must establish resource scope and evaluate the requested action.
 */
export async function requireAuthenticatedMinistryActor(
  request: any,
  configuration: EntraStaffTokenVerificationConfiguration,
  dependencies: ResolveTrustedMinistryAuthorizationContextDependencies = {}
): Promise<AuthenticatedMinistryActorResult> {
  try {
    const apiKey = requireApiKeyForFunction(request);
    if (!apiKey.ok) return denied(apiKey.status);

    const accessToken = parseBearerToken(request);
    if (!accessToken) return denied(401);

    const claims = ["x-hope-staff-actor-id", "x-hope-admin-actor-id"].map(
      name => readUnambiguousHeader(request, name)
    );
    if (claims.some(claim => claim.present &&
      (!claim.valid || !claim.value))) {
      return denied(403);
    }

    const actor = await resolveTrustedMinistryAuthorizationContext(
      accessToken, configuration, dependencies
    );
    if (claims.some(claim => claim.present && claim.valid &&
      claim.value !== actor.verifiedStaffId)) {
      return denied(403);
    }

    return { ok: true, actor };
  } catch {
    // Do not expose token contents, directory details or verifier errors.
    return denied(403);
  }
}
