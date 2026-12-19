import type { GeographicSnapshotCandidate } from "./contracts";
import { findGeography, type GeographyRef } from "./geography";
import { canonicalGeographicSnapshot } from "./snapshotPersistence";

type CandidateIndicator = GeographicSnapshotCandidate["indicators"][number];
export type GeographicReviewIndicator = CandidateIndicator & Readonly<{
  sourceReference: string;
  denominatorUnit: CandidateIndicator["definition"]["unit"] | null;
}>;

export type GeographicAcceptedPackageInfo = Readonly<{
  packageId: string;
  manifestSchemaVersion: number;
  canonicalizationVersion: string;
  manifestSha256: string;
  acceptanceRevision: number;
  acceptedAtUtc: string;
}>;

export type GeographicAcceptedProfile = Readonly<{
  schemaVersion: 1;
  availability: "accepted_active";
  snapshotKey: string;
  sourcePackage: GeographicAcceptedPackageInfo;
  geography: GeographyRef;
  dataset: GeographicSnapshotCandidate["manifest"]["dataset"];
  retrievedDate: string;
  definitionRevision: GeographicSnapshotCandidate["definitionRevision"];
  methodologyRevision: GeographicSnapshotCandidate["methodologyRevision"];
  indicators: readonly GeographicReviewIndicator[];
  completeness: Readonly<{ total: number; available: number; unavailable: number; deferred: number }>;
  limitations: readonly string[];
}>;

export type GeographicCandidateReviewModel = Readonly<{
  schemaVersion: 1;
  availability: "candidate_review_only";
  status: GeographicSnapshotCandidate["status"];
  publicationStatus: "not_published";
  snapshotKey: string;
  sourceVersionKey: string;
  geography: GeographyRef;
  manifest: GeographicSnapshotCandidate["manifest"];
  definitionRevision: GeographicSnapshotCandidate["definitionRevision"];
  methodologyRevision: GeographicSnapshotCandidate["methodologyRevision"];
  indicators: readonly GeographicReviewIndicator[];
  completeness: Readonly<{ total: number; available: number; unavailable: number; deferred: number }>;
  limitations: readonly string[];
}>;

const LIMITATIONS = Object.freeze([
  "Candidate for disconnected review only; not an accepted or published snapshot.",
  "ACS period estimates are not current population counts or direct observations of ministry needs.",
  "Margins of error use 90% confidence; derived margins and proportion intervals are approximate.",
  "Raw approximate intervals may extend beyond natural bounds; unavailable values are not zero.",
  "Geographic identifiers and boundary vintages are distinct even where numerical estimates match.",
  "Household indicators have table-specific denominators and are not an exhaustive household partition."
]);

const ACCEPTED_LIMITATIONS = Object.freeze([
  "Accepted ACS estimates are decision support, not current population counts or direct observations of ministry needs.",
  "Margins of error use 90% confidence; derived margins and proportion intervals are approximate.",
  "Raw approximate intervals may extend beyond natural bounds; unavailable values are not zero.",
  "Geographic identifiers and boundary vintages are distinct even where numerical estimates match.",
  "Household indicators have table-specific denominators and are not an exhaustive household partition."
]);

/** Disconnected, offline review projection only. No auth, I/O, active-version
 * selection, source acceptance, public DTO, communications or runtime binding.
 * All identity, definition and uncertainty fields come from the existing strict
 * candidate factory; this projection adds context, not statistical calculations. */
export function projectGeographicCandidateForReview(value: unknown): GeographicCandidateReviewModel {
  const candidate = canonicalGeographicSnapshot(value);
  const indicators: readonly GeographicReviewIndicator[] = Object.freeze(candidate.indicators.map(indicator => {
    const archive = candidate.manifest.archives.find(a => a.tableId === indicator.definition.tableId);
    if (!archive) throw new Error("GEOGRAPHIC_REVIEW_SOURCE_UNAVAILABLE");
    return Object.freeze({
      ...indicator,
      sourceReference: archive.sourceReference,
      denominatorUnit: indicator.definition.denominatorLine === null ? null : indicator.definition.unit
    });
  }));
  const completeness = Object.freeze({
    total: indicators.length,
    available: indicators.filter(i => i.status === "available").length,
    unavailable: indicators.filter(i => i.status === "unavailable").length,
    deferred: indicators.filter(i => i.status === "deferred").length
  });
  return Object.freeze({
    schemaVersion: 1,
    availability: "candidate_review_only",
    status: candidate.status,
    publicationStatus: "not_published",
    snapshotKey: candidate.snapshotKey,
    sourceVersionKey: candidate.sourceVersionKey,
    geography: candidate.geography,
    manifest: candidate.manifest,
    definitionRevision: candidate.definitionRevision,
    methodologyRevision: candidate.methodologyRevision,
    indicators, completeness, limitations: LIMITATIONS
  });
}

export function projectGeographicAcceptedProfile(
  value: unknown,
  sourcePackage: GeographicAcceptedPackageInfo
): GeographicAcceptedProfile {
  const candidate = canonicalGeographicSnapshot(value);
  if (candidate.status !== "candidate" ||
      candidate.manifest.evidenceKind !== "acs_archive_candidate" ||
      candidate.manifest.packageId !== sourcePackage.packageId ||
      candidate.manifest.schemaVersion !== sourcePackage.manifestSchemaVersion ||
      !/^[a-f0-9]{64}$/.test(sourcePackage.manifestSha256) ||
      !Number.isSafeInteger(sourcePackage.acceptanceRevision) ||
      sourcePackage.acceptanceRevision < 1 ||
      !Number.isFinite(Date.parse(sourcePackage.acceptedAtUtc))) {
    throw new Error("INVALID_ACCEPTED_GEOGRAPHIC_PROFILE");
  }
  const indicators: readonly GeographicReviewIndicator[] = Object.freeze(
    candidate.indicators.map(indicator => {
      const archive = candidate.manifest.archives.find(
        item => item.tableId === indicator.definition.tableId
      );
      if (!archive) throw new Error("GEOGRAPHIC_REVIEW_SOURCE_UNAVAILABLE");
      return Object.freeze({
        ...indicator,
        sourceReference: archive.sourceReference,
        denominatorUnit: indicator.definition.denominatorLine === null
          ? null
          : indicator.definition.unit
      });
    })
  );
  return Object.freeze({
    schemaVersion: 1,
    availability: "accepted_active",
    snapshotKey: candidate.snapshotKey,
    sourcePackage: Object.freeze({ ...sourcePackage }),
    geography: candidate.geography,
    dataset: candidate.manifest.dataset,
    retrievedDate: candidate.manifest.retrievedDate,
    definitionRevision: candidate.definitionRevision,
    methodologyRevision: candidate.methodologyRevision,
    indicators,
    completeness: Object.freeze({
      total: indicators.length,
      available: indicators.filter(indicator => indicator.status === "available").length,
      unavailable: indicators.filter(indicator => indicator.status === "unavailable").length,
      deferred: indicators.filter(indicator => indicator.status === "deferred").length
    }),
    limitations: ACCEPTED_LIMITATIONS
  });
}

export type GeographicReadAvailability =
  Readonly<{ selectionStatus: "available"; geography: GeographyRef;
    snapshot: GeographicAcceptedProfile }> |
  Readonly<{ selectionStatus: "unavailable"; geography: GeographyRef; snapshot: null;
    reason: "NO_ACCEPTED_SNAPSHOT" }> |
  Readonly<{ selectionStatus: "invalid"; geography: null; snapshot: null;
    reason: "INVALID_GEOGRAPHY_SELECTION" }> |
  Readonly<{ selectionStatus: "unsupported"; geography: null; snapshot: null;
    reason: "UNSUPPORTED_GEOGRAPHY" }>;

/** Selection-only classification. An accepted snapshot must be resolved from
 * the trusted active package and projected separately from candidate review. */
export function projectGeographicReadAvailability(geoId: unknown): GeographicReadAvailability {
  if (typeof geoId !== "string" || !geoId.length) {
    return Object.freeze({ selectionStatus: "invalid", geography: null, snapshot: null,
      reason: "INVALID_GEOGRAPHY_SELECTION" });
  }
  const geography = findGeography(geoId);
  if (!geography) {
    return Object.freeze({ selectionStatus: "unsupported", geography: null, snapshot: null,
      reason: "UNSUPPORTED_GEOGRAPHY" });
  }
  return Object.freeze({ selectionStatus: "unavailable", geography, snapshot: null,
    reason: "NO_ACCEPTED_SNAPSHOT" });
}
