import {
  projectGeographicAcceptedProfile,
  projectGeographicReadAvailability,
  type GeographicReadAvailability
} from "../../domain/communityIntelligence/geographicReadModel";
import type { GeographicSnapshotCandidate } from "../../domain/communityIntelligence/contracts";
import {
  isApprovedSourceManifestBinding,
  parseCandidateSnapshotReferences,
  verifyApprovedGeographicSnapshot,
  type SourceManifestBinding
} from "../../domain/communityIntelligence/sourceManifestDigest";
import type { AcceptedSourcePackage } from "../../repositories/communityIntelligencePackageLifecycleRepository";
import {
  resolveTrustedMinistryAuthorizationContext,
  type ResolveTrustedMinistryAuthorizationContextDependencies
} from "../authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

export type ReadGeographicProfileDependencies = {
  verification: EntraStaffTokenVerificationConfiguration;
  authorization: Pick<Required<ResolveTrustedMinistryAuthorizationContextDependencies>, "readStaffDirectory" | "resolveSigningKey">;
  readActiveAcceptedPackage: () => Promise<AcceptedSourcePackage | null>;
  readSnapshot: (snapshotKey: string) => Promise<GeographicSnapshotCandidate | null>;
};

export class GeographicProfileReadError extends Error {
  constructor(readonly code: "ACCESS_DENIED" | "UNAVAILABLE") {
    super(code);
    this.name = "GeographicProfileReadError";
  }
}

/** Protected active-package read using the existing trusted staff authorization. */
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

  const selection = projectGeographicReadAvailability(geoId);
  if (selection.selectionStatus === "invalid" ||
      selection.selectionStatus === "unsupported") {
    return selection;
  }
  if (typeof dependencies.readActiveAcceptedPackage !== "function" ||
      typeof dependencies.readSnapshot !== "function") {
    throw new GeographicProfileReadError("UNAVAILABLE");
  }

  try {
    const accepted = await dependencies.readActiveAcceptedPackage();
    if (accepted === null) return selection;

    const binding: SourceManifestBinding = {
      packageId: accepted.packageId,
      manifestSchemaVersion: accepted.manifestSchemaVersion,
      canonicalizationVersion: accepted.canonicalizationVersion,
      sha256: accepted.manifestSha256
    };
    if (!isApprovedSourceManifestBinding(binding)) {
      throw new Error("SOURCE_MANIFEST_NOT_APPROVED");
    }
    const references = parseCandidateSnapshotReferences(
      accepted.candidateReferences
    );
    const reference = references.find(
      item => item.geoId === selection.geography.geoId
    );
    if (!reference) throw new Error("ACTIVE_PACKAGE_GEOGRAPHY_REFERENCE_MISSING");

    const snapshot = await dependencies.readSnapshot(reference.snapshotKey);
    if (snapshot === null) throw new Error("ACTIVE_PACKAGE_SNAPSHOT_MISSING");
    const verified = verifyApprovedGeographicSnapshot(
      snapshot,
      reference,
      binding
    );
    return Object.freeze({
      selectionStatus: "available",
      geography: selection.geography,
      snapshot: projectGeographicAcceptedProfile(verified, {
        packageId: accepted.packageId,
        manifestSchemaVersion: accepted.manifestSchemaVersion,
        canonicalizationVersion: accepted.canonicalizationVersion,
        manifestSha256: accepted.manifestSha256,
        acceptanceRevision: accepted.acceptanceRevision,
        acceptedAtUtc: accepted.acceptedAtUtc
      })
    });
  } catch {
    throw new GeographicProfileReadError("UNAVAILABLE");
  }
}
