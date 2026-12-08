import {
  getEntraStaffActivationAuthorizationConfiguration
} from "./entraStaffActivationAuthorization";
import type { EntraStaffAuthorizationEnvironment } from "./entraStaffAuthorization";
import type { EntraStaffTokenVerificationConfiguration } from "../services/authorization/verifyEntraStaffAccessToken";

/**
 * Independent, default-off gate for Six-Week queue authorization.
 * Reuse existing Entra configuration validation without enabling the
 * Staff activation flow or changing its configuration.
 */
export function getEntraSixWeekQueueAuthorizationConfiguration(
  environment: EntraStaffAuthorizationEnvironment = process.env
): EntraStaffTokenVerificationConfiguration | null {
  const feature = environment.FEATURE_ENTRA_SIX_WEEK_QUEUE_AUTHORIZATION?.trim().toLowerCase() ?? "";
  if (feature === "" || feature === "false") return null;
  if (feature !== "true") throw new Error("Invalid Six-Week queue authorization configuration");
  const configuration = getEntraStaffActivationAuthorizationConfiguration({
    ...environment,
    FEATURE_ENTRA_STAFF_ACTIVATION_AUTHORIZATION: "true"
  });
  if (!configuration.enforcementEnabled ||
      !configuration.verificationConfiguration.requiredPermissions.scopes?.includes("staff.access")) {
    throw new Error("Delegated ministry permission required");
  }
  const verification = configuration.verificationConfiguration;
  const client = environment.AUTH_MICROSOFT_ENTRA_ID_ID?.trim().toLowerCase();
  if (!client || !verification.allowedClientApplicationIds?.includes(client) ||
      verification.audience.toLowerCase() === `api://${client}`) {
    throw new Error("Trusted dashboard client and distinct API audience required");
  }
  return {
    ...verification,
    requiredPermissions: { scopes: ["staff.access"], roles: [] }
  };
}
