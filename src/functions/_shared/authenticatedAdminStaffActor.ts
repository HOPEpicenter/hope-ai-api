import type { CanonicalStaffIdentity } from "../../domain/staff/projectStaffDirectory";
import type { RequiredAdminStaffActor } from "./adminStaffActor";
import {
  requireAdminApiKeyForFunction
} from "./adminApiKey";
import {
  requireAdminStaffActorForFunction
} from "./adminStaffActor";
import {
  authorizeAuthenticatedStaffAction,
  type AuthenticatedStaffAuthorizationConfiguration,
  type AuthorizeAuthenticatedStaffActionDependencies
} from "../../services/authorization/authorizeAuthenticatedStaffAction";
import type { EntraStaffTokenVerificationConfiguration } from "../../services/authorization/verifyEntraStaffAccessToken";

export type AuthenticatedAdminStaffActorConfiguration = {
  enforcementEnabled?: boolean;
  verificationConfiguration?: EntraStaffTokenVerificationConfiguration;
  administratorStaffIds?: readonly string[];
};

export type AuthenticatedAdminStaffActorDependencies = Pick<
  AuthorizeAuthenticatedStaffActionDependencies,
  "readStaffDirectory" | "readCanonicalStaffIdentity" | "resolveSigningKey"
> & {
  readLegacyStaffIdentity?: (
    staffId: string
  ) => Promise<CanonicalStaffIdentity | null>;
};

import { readUnambiguousHeader, parseBearerToken } from "./unambiguousRequestHeaders";

function denied(status: number): RequiredAdminStaffActor {
  return {
    ok: false,
    status,
    body: {
      ok: false,
      error: "Unauthorized"
    }
  };
}

/**
 * HTTP adapter for the initial Entra-backed system administrator boundary.
 * Enforcement defaults off and disabled mode delegates unchanged to the
 * legacy helper. Enabled configuration and injected dependencies are trusted
 * server-side values only; never populate them from request data. Duplicate
 * headers already discarded or merged by upstream HTTP infrastructure cannot
 * be detected here; conflicting representations still fail closed.
 */
export async function requireAuthenticatedAdminStaffActorForFunction(
  request: any,
  configuration: AuthenticatedAdminStaffActorConfiguration = {},
  dependencies: AuthenticatedAdminStaffActorDependencies = {}
): Promise<RequiredAdminStaffActor> {
  if (
    configuration.enforcementEnabled !== undefined &&
    typeof configuration.enforcementEnabled !== "boolean"
  ) {
    return denied(403);
  }

  if (configuration.enforcementEnabled !== true) {
    return requireAdminStaffActorForFunction(
      request,
      dependencies.readLegacyStaffIdentity
    );
  }

  const apiKeyAuthorization = requireAdminApiKeyForFunction(request);
  if (!apiKeyAuthorization.ok) {
    return denied(apiKeyAuthorization.status);
  }

  const accessToken = parseBearerToken(request);
  if (!accessToken) {
    return denied(401);
  }

  const claims = ["x-hope-admin-actor-id", "x-hope-staff-actor-id"].map(
    name => readUnambiguousHeader(request, name)
  );
  if (claims.some(claim => claim.present && (!claim.valid || !claim.value))) {
    return denied(403);
  }
  const claimedIds = claims.flatMap(claim =>
    claim.present && claim.valid ? [claim.value] : []
  );
  if (claimedIds.some(id => id !== claimedIds[0])) return denied(403);

  const verificationConfiguration =
    configuration.verificationConfiguration;
  const administratorStaffIds =
    configuration.administratorStaffIds;

  if (!verificationConfiguration || !Array.isArray(administratorStaffIds)) {
    return denied(403);
  }

  const authorizationConfiguration: AuthenticatedStaffAuthorizationConfiguration =
    { administratorStaffIds };

  try {
    const decision = await authorizeAuthenticatedStaffAction(
      accessToken,
      verificationConfiguration,
      "system.admin",
      authorizationConfiguration,
      claimedIds[0],
      {
        readStaffDirectory: dependencies.readStaffDirectory,
        readCanonicalStaffIdentity:
          dependencies.readCanonicalStaffIdentity,
        resolveSigningKey: dependencies.resolveSigningKey
      }
    );

    if (!decision.allowed) {
      return denied(
        decision.reason === "authentication_failed" ? 401 : 403
      );
    }

    return {
      ok: true,
      actorId: decision.authenticatedStaffId
    };
  } catch {
    return denied(403);
  }
}
