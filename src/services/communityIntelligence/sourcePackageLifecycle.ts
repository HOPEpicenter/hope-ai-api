import type { MinistryAuthorizationContextV1 } from "../../contracts/ministryAuthorizationPolicy.v1";
import {
  CommunityIntelligencePackageLifecycleRepository,
  type AcceptedSourcePackage,
  type PackageLifecycleState
} from "../../repositories/communityIntelligencePackageLifecycleRepository";
import {
  APPROVED_ACS_CANONICALIZATION_VERSION,
  APPROVED_ACS_CANONICAL_MANIFEST_SHA256,
  APPROVED_ACS_PACKAGE_ID
} from "../../domain/communityIntelligence/acsApprovedPackage";
import {
  SOURCE_MANIFEST_SCHEMA_VERSION,
  parseCandidateSnapshotReferences,
  verifyApprovedGeographicSnapshot,
  type CandidateSnapshotReference,
  type SourceManifestBinding
} from "../../domain/communityIntelligence/sourceManifestDigest";
import type { GeographicSnapshotRepository } from "../../repositories/geographicSnapshotStorageRepository";

export type SourcePackageLifecycleCommand =
  | Readonly<{
      operation: "accept";
      expectedRevision: number;
      packageId: string;
      manifestSchemaVersion: number;
      canonicalizationVersion: string;
      manifestSha256: string;
      candidateReferences: readonly CandidateSnapshotReference[];
    }>
  | Readonly<{
      operation: "select" | "rollback";
      expectedRevision: number;
      packageId: string;
      manifestSchemaVersion: number;
      canonicalizationVersion: string;
      manifestSha256: string;
    }>;

export type SourcePackageLifecycleResult =
  | Readonly<{ operation: "accept"; acceptance: AcceptedSourcePackage }>
  | Readonly<{ operation: "select" | "rollback"; state: PackageLifecycleState }>;

export type SourcePackageLifecycleConfiguration = Readonly<{
  designatedSeniorPastorStaffId: string;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isRevision(value: unknown): value is number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) && value >= 0;
}

function parseCommand(value: unknown): SourcePackageLifecycleCommand {
  if (!isRecord(value)) throw new Error("INVALID_PACKAGE_LIFECYCLE_COMMAND");
  const operation = value.operation;
  const packageId = value.packageId;
  const manifestSchemaVersion = value.manifestSchemaVersion;
  const canonicalizationVersion = value.canonicalizationVersion;
  const manifestSha256 = value.manifestSha256;
  const commonKeys = [
    "operation",
    "expectedRevision",
    "packageId",
    "manifestSchemaVersion",
    "canonicalizationVersion",
    "manifestSha256"
  ];
  const expectedKeys = operation === "accept"
    ? [...commonKeys, "candidateReferences"]
    : commonKeys;
  if (Object.keys(value).length !== expectedKeys.length ||
      expectedKeys.some(key => !Object.prototype.hasOwnProperty.call(value, key)) ||
      (operation !== "accept" && operation !== "select" &&
        operation !== "rollback") ||
      !isRevision(value.expectedRevision) ||
      typeof packageId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(packageId) ||
      typeof manifestSchemaVersion !== "number" ||
      !Number.isSafeInteger(manifestSchemaVersion) ||
      manifestSchemaVersion < 1 ||
      typeof canonicalizationVersion !== "string" ||
      !/^HOPE-ACS-SOURCE-MANIFEST-V[1-9][0-9]*$/.test(
        canonicalizationVersion
      ) ||
      typeof manifestSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(manifestSha256) ||
      (operation === "accept" &&
        (packageId !== APPROVED_ACS_PACKAGE_ID ||
          manifestSchemaVersion !== SOURCE_MANIFEST_SCHEMA_VERSION ||
          canonicalizationVersion !==
            APPROVED_ACS_CANONICALIZATION_VERSION ||
          manifestSha256 !==
            APPROVED_ACS_CANONICAL_MANIFEST_SHA256))) {
    throw new Error("INVALID_PACKAGE_LIFECYCLE_COMMAND");
  }
  const command = {
    expectedRevision: value.expectedRevision,
    packageId,
    manifestSchemaVersion,
    canonicalizationVersion,
    manifestSha256
  };
  if (operation === "accept") {
    return Object.freeze({
      ...command,
      operation: "accept",
      candidateReferences: parseCandidateSnapshotReferences(
        value.candidateReferences
      )
    });
  }
  if (operation === "select") {
    return Object.freeze({ ...command, operation: "select" });
  }
  return Object.freeze({ ...command, operation: "rollback" });
}

function validStaffId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function assertDesignatedPastor(
  actor: MinistryAuthorizationContextV1,
  designatedStaffId: unknown
): string {
  if (typeof designatedStaffId !== "string" ||
      !validStaffId(designatedStaffId) ||
      actor?.active !== true ||
      actor.role !== "pastor" ||
      !validStaffId(actor.verifiedStaffId) ||
      actor.verifiedStaffId !== designatedStaffId) {
    throw new Error("DESIGNATED_PASTOR_AUTHORIZATION_REQUIRED");
  }
  return actor.verifiedStaffId;
}

export function createSourcePackageLifecycleService(
  repository: CommunityIntelligencePackageLifecycleRepository,
  configuration: SourcePackageLifecycleConfiguration,
  candidateSnapshots: Pick<GeographicSnapshotRepository, "get">,
  now: () => Date = () => new Date()
) {
  return Object.freeze({
    async execute(
      input: unknown,
      actor: MinistryAuthorizationContextV1
    ): Promise<SourcePackageLifecycleResult> {
      const command = parseCommand(input);
      const actorStaffId = assertDesignatedPastor(
        actor,
        configuration?.designatedSeniorPastorStaffId
      );
      const binding: SourceManifestBinding = {
        packageId: command.packageId,
        manifestSchemaVersion: command.manifestSchemaVersion,
        canonicalizationVersion: command.canonicalizationVersion,
        sha256: command.manifestSha256
      };
      const occurredAtUtc = now().toISOString();
      if (command.operation === "accept") {
        for (const reference of command.candidateReferences) {
          const candidate = await candidateSnapshots.get(reference.snapshotKey);
          if (candidate === null) {
            throw new Error("SOURCE_PACKAGE_CANDIDATE_MISSING");
          }
          verifyApprovedGeographicSnapshot(candidate, reference, binding);
        }
        const acceptance = await repository.accept(
          binding,
          command.candidateReferences,
          { active: true, role: "pastor", verifiedStaffId: actorStaffId },
          command.expectedRevision,
          occurredAtUtc
        );
        return Object.freeze({ operation: "accept", acceptance });
      }

      const state = await repository.select(
        binding,
        { active: true, role: "pastor", verifiedStaffId: actorStaffId },
        command.expectedRevision,
        occurredAtUtc,
        command.operation
      );
      return Object.freeze({ operation: command.operation, state });
    }
  });
}
