import { createHash } from "node:crypto";
import {
  canonicalGeographicSnapshot
} from "./snapshotPersistence";
import type { GeographicSnapshotCandidate } from "./contracts";
import {
  APPROVED_ACS_ARCHIVES,
  APPROVED_ACS_CANONICALIZATION_VERSION,
  APPROVED_ACS_CANONICAL_MANIFEST_SHA256,
  APPROVED_ACS_PACKAGE_ID,
  APPROVED_ACS_RETRIEVED_DATE
} from "./acsApprovedPackage";
import { ACS_RELEASE, GEOGRAPHIES, type GeographyId } from "./geography";

export const SOURCE_MANIFEST_SCHEMA_VERSION = 1 as const;

export type CandidateSnapshotReference = Readonly<{
  geoId: GeographyId;
  snapshotKey: string;
}>;

export type SourceManifestBinding = Readonly<{
  packageId: unknown;
  manifestSchemaVersion: unknown;
  canonicalizationVersion: unknown;
  sha256: unknown;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function field(value: string): string {
  if (/[|\r\n]/.test(value)) {
    throw new Error("INVALID_CANONICAL_SOURCE_MANIFEST_FIELD");
  }
  return value;
}

export function canonicalApprovedSourceManifest(): string {
  const lines = [
    field(APPROVED_ACS_CANONICALIZATION_VERSION),
    `packageId=${field(APPROVED_ACS_PACKAGE_ID)}`,
    `dataset=${field(ACS_RELEASE.datasetId)}`,
    `release=${ACS_RELEASE.release}`,
    `period=${field(ACS_RELEASE.periodStart)}|${field(ACS_RELEASE.periodEnd)}`,
    `retrievedDate=${field(APPROVED_ACS_RETRIEVED_DATE)}`,
    `geographies=${GEOGRAPHIES.map(geography => field(geography.geoId)).join("|")}`
  ];

  for (const archive of APPROVED_ACS_ARCHIVES) {
    lines.push([
      "archive=" + field(archive.tableId),
      field(archive.archiveName),
      archive.byteLength,
      field(archive.archiveSha256.toLowerCase())
    ].join("|"));

    for (const member of archive.members) {
      lines.push([
        "member=" + field(archive.tableId),
        field(member.kind),
        field(member.filename),
        member.byteLength,
        field(member.sha256.toLowerCase())
      ].join("|"));
    }
  }

  return `${lines.join("\n")}\n`;
}

export function parseCandidateSnapshotReferences(
  value: unknown
): readonly CandidateSnapshotReference[] {
  if (!Array.isArray(value) || value.length !== GEOGRAPHIES.length) {
    throw new Error("INVALID_PACKAGE_CANDIDATE_REFERENCES");
  }
  const references = new Map<string, string>();
  for (const reference of value) {
    if (!isRecord(reference)) {
      throw new Error("INVALID_PACKAGE_CANDIDATE_REFERENCES");
    }
    const record = reference;
    if (Object.keys(record).length !== 2 ||
        !Object.prototype.hasOwnProperty.call(record, "geoId") ||
        !Object.prototype.hasOwnProperty.call(record, "snapshotKey") ||
        typeof record.geoId !== "string" ||
        !GEOGRAPHIES.some(geography => geography.geoId === record.geoId) ||
        typeof record.snapshotKey !== "string" ||
        !/^sha256:[a-f0-9]{64}$/.test(record.snapshotKey) ||
        references.has(record.geoId)) {
      throw new Error("INVALID_PACKAGE_CANDIDATE_REFERENCES");
    }
    references.set(record.geoId, record.snapshotKey);
  }
  if (references.size !== GEOGRAPHIES.length) {
    throw new Error("INVALID_PACKAGE_CANDIDATE_REFERENCES");
  }
  return Object.freeze(GEOGRAPHIES.map(geography => Object.freeze({
    geoId: geography.geoId,
    snapshotKey: references.get(geography.geoId)!
  })));
}

export function verifyApprovedGeographicSnapshot(
  value: unknown,
  reference: CandidateSnapshotReference,
  binding: SourceManifestBinding
): GeographicSnapshotCandidate {
  if (!isApprovedSourceManifestBinding(binding)) {
    throw new Error("SOURCE_MANIFEST_NOT_APPROVED");
  }
  const candidate = canonicalGeographicSnapshot(value);
  const manifest = candidate.manifest;
  if (candidate.snapshotKey !== reference.snapshotKey ||
      candidate.geography.geoId !== reference.geoId ||
      candidate.status !== "candidate" ||
      manifest.evidenceKind !== "acs_archive_candidate" ||
      manifest.packageId !== binding.packageId ||
      manifest.schemaVersion !== binding.manifestSchemaVersion ||
      manifest.dataset.datasetId !== ACS_RELEASE.datasetId ||
      manifest.dataset.release !== ACS_RELEASE.release ||
      manifest.dataset.periodStart !== ACS_RELEASE.periodStart ||
      manifest.dataset.periodEnd !== ACS_RELEASE.periodEnd ||
      manifest.retrievedDate !== APPROVED_ACS_RETRIEVED_DATE ||
      manifest.expectedGeoIds.length !== GEOGRAPHIES.length ||
      manifest.expectedGeoIds.some(
        (geoId, index) => geoId !== GEOGRAPHIES[index].geoId
      ) ||
      manifest.archives.length !== APPROVED_ACS_ARCHIVES.length) {
    throw new Error("SOURCE_PACKAGE_CANDIDATE_NOT_APPROVED");
  }
  for (let archiveIndex = 0;
    archiveIndex < APPROVED_ACS_ARCHIVES.length;
    archiveIndex++) {
    const approvedArchive = APPROVED_ACS_ARCHIVES[archiveIndex];
    const candidateArchive = manifest.archives[archiveIndex];
    if (candidateArchive.tableId !== approvedArchive.tableId ||
        candidateArchive.archiveName !== approvedArchive.archiveName ||
        candidateArchive.archiveSha256 !== approvedArchive.archiveSha256 ||
        candidateArchive.byteLength !== approvedArchive.byteLength ||
        candidateArchive.sourceReference !==
          `https://data.census.gov/table/ACSDT5Y2024.${approvedArchive.tableId}` ||
        candidateArchive.members.length !== approvedArchive.members.length) {
      throw new Error("SOURCE_PACKAGE_CANDIDATE_NOT_APPROVED");
    }
    for (let memberIndex = 0;
      memberIndex < approvedArchive.members.length;
      memberIndex++) {
      const approvedMember = approvedArchive.members[memberIndex];
      const candidateMember = candidateArchive.members[memberIndex];
      if (candidateMember.kind !== approvedMember.kind ||
          candidateMember.filename !== approvedMember.filename ||
          candidateMember.sha256 !== approvedMember.sha256 ||
          candidateMember.byteLength !== approvedMember.byteLength) {
        throw new Error("SOURCE_PACKAGE_CANDIDATE_NOT_APPROVED");
      }
    }
  }
  return candidate;
}

export function computeApprovedSourceManifestSha256(): string {
  return createHash("sha256")
    .update(canonicalApprovedSourceManifest(), "utf8")
    .digest("hex");
}

export function isApprovedSourceManifestBinding(
  value: SourceManifestBinding
): boolean {
  return value.packageId === APPROVED_ACS_PACKAGE_ID &&
    value.manifestSchemaVersion === SOURCE_MANIFEST_SCHEMA_VERSION &&
    value.canonicalizationVersion === APPROVED_ACS_CANONICALIZATION_VERSION &&
    typeof value.sha256 === "string" &&
    value.sha256 === APPROVED_ACS_CANONICAL_MANIFEST_SHA256 &&
    computeApprovedSourceManifestSha256() ===
      APPROVED_ACS_CANONICAL_MANIFEST_SHA256;
}
