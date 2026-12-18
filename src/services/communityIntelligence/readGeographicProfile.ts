import { projectGeographicReadAvailability, type GeographicReadAvailability } from "../../domain/communityIntelligence/geographicReadModel";
import {
  resolveTrustedMinistryAuthorizationContext,
  type ResolveTrustedMinistryAuthorizationContextDependencies
} from "../authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

export type ReadGeographicProfileDependencies = {
  verification: EntraStaffTokenVerificationConfiguration;
  authorization: Pick<Required<ResolveTrustedMinistryAuthorizationContextDependencies>, "readStaffDirectory" | "resolveSigningKey">;
};

export class GeographicProfileReadError extends Error {
  constructor(readonly code: "ACCESS_DENIED" | "UNAVAILABLE") {
    super(code);
    this.name = "GeographicProfileReadError";
  }
}

/** Disconnected read boundary using the existing trusted staff authorization.
 * Only the approved synthetic Pastor policy is modeled. No identity changes,
 * area-scoped access grant, candidate store, acceptance/selection provider,
 * environment configuration, runtime registration or communication. */
export async function readGeographicProfile(
  input: Readonly<{ accessToken: string; geoId: unknown }>,
  dependencies: ReadGeographicProfileDependencies
): Promise<GeographicReadAvailability> {
  const accessToken = input?.accessToken;
  // Snapshot the selection before awaiting authorization; it remains untrusted.
  const geoId = input?.geoId;
  if (typeof accessToken !== "string" || !accessToken.trim() ||
      typeof dependencies?.authorization?.readStaffDirectory !== "function" ||
      typeof dependencies.authorization.resolveSigningKey !== "function") {
    throw new GeographicProfileReadError("ACCESS_DENIED");
  }
  try {
    const actor = await resolveTrustedMinistryAuthorizationContext(accessToken, dependencies.verification, {
      readStaffDirectory: dependencies.authorization.readStaffDirectory,
      resolveSigningKey: dependencies.authorization.resolveSigningKey,
      // No area-scoped policy is approved. Never query ministry-area records.
      readMinistryAreas: async () => { throw new GeographicProfileReadError("ACCESS_DENIED"); }
    });
    if (actor.active !== true || actor.role !== "pastor" ||
        typeof actor.verifiedStaffId !== "string" || !actor.verifiedStaffId.trim()) {
      throw new GeographicProfileReadError("ACCESS_DENIED");
    }
  } catch {
    throw new GeographicProfileReadError("ACCESS_DENIED");
  }

  // The merged 01S projection always returns snapshot:null. No candidate,
  // synthetic simulated selection, caller assertion or unapproved data can
  // satisfy an accepted-data read. There is intentionally no storage port.
  try { return projectGeographicReadAvailability(geoId); }
  catch { throw new GeographicProfileReadError("UNAVAILABLE"); }
}
