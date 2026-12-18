import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { GeographicSnapshotCandidate, SourceManifestCandidate } from "./contracts";
import { GEOGRAPHIES, type GeographyId } from "./geography";
import { canonicalGeographicSnapshot } from "./snapshotPersistence";

export type SyntheticPackageSnapshotRef = Readonly<{
  geoId: GeographyId; snapshotKey: string; sourceVersionKey: string;
}>;
export type SyntheticSourcePackage = Readonly<{
  kind: "synthetic_source_package";
  packageKey: string;
  manifest: SourceManifestCandidate;
  references: readonly SyntheticPackageSnapshotRef[];
  actualAcceptance: "not_authorized";
  publicationStatus: "not_published";
}>;
export type SyntheticSourceReviewEvidence = Readonly<{
  kind: "synthetic_source_review_evidence";
  evidenceKey: string;
  packageKey: string;
  packageId: string;
  references: readonly SyntheticPackageSnapshotRef[];
  simulatedReviewReference: string;
  ownerApprovalRequired: true;
  actualAcceptance: "not_authorized";
  publicationStatus: "not_published";
}>;

function digest(value: unknown): string {
  return "sha256:" + createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

/** Construct only a fictional complete package for isolated tests. Structural
 * validity and digest equality do not establish source authenticity, owner
 * approval or statistical acceptance. No real ACS candidate or partial package
 * may enter this simulation. No storage, authorization, network or clock. */
export function prepareSyntheticSourcePackage(value: unknown): SyntheticSourcePackage {
  if (!Array.isArray(value) || value.length !== GEOGRAPHIES.length) {
    throw new Error("INVALID_SYNTHETIC_SOURCE_PACKAGE_SIZE");
  }
  const snapshots: GeographicSnapshotCandidate[] = value.map(canonicalGeographicSnapshot);
  if (snapshots.some(s => s.status !== "synthetic_preview" || s.manifest.evidenceKind !== "synthetic_fixture")) {
    throw new Error("NON_SYNTHETIC_SOURCE_PACKAGE");
  }
  if (new Set(snapshots.map(s => s.geography.geoId)).size !== GEOGRAPHIES.length) {
    throw new Error("INVALID_SYNTHETIC_SOURCE_PACKAGE_GEOGRAPHIES");
  }
  const ordered = GEOGRAPHIES.map(geo => {
    const snapshot = snapshots.find(s => s.geography.geoId === geo.geoId);
    if (!snapshot) throw new Error("INVALID_SYNTHETIC_SOURCE_PACKAGE_GEOGRAPHIES");
    return snapshot;
  });
  const manifest = ordered[0].manifest;
  if (ordered.some(s => !isDeepStrictEqual(s.manifest, manifest))) {
    throw new Error("MIXED_SYNTHETIC_SOURCE_PACKAGE_PROVENANCE");
  }
  // Conservative initial simulation: all ten required indicators in every
  // geography must be available. No new statistical threshold or recalculation.
  if (ordered.some(s => s.indicators.some(i => i.status !== "available"))) {
    throw new Error("INCOMPLETE_SYNTHETIC_SOURCE_PACKAGE");
  }
  const references = Object.freeze(ordered.map(s => Object.freeze({
    geoId: s.geography.geoId, snapshotKey: s.snapshotKey, sourceVersionKey: s.sourceVersionKey
  })));
  const packageKey = digest(["synthetic-source-package-v1", manifest, references]);
  return Object.freeze({
    kind: "synthetic_source_package", packageKey, manifest, references,
    actualAcceptance: "not_authorized", publicationStatus: "not_published"
  });
}

/** Review evidence for the simulation, not an acceptance function. The
 * caller provides a fictional reference bound to the exact computed package
 * digest. Real owner approval, trust promotion, and active selection require
 * separately authorized controls. No role, permission, or approval flag is
 * accepted from the caller. */
export function prepareSyntheticSourceReviewEvidence(
  snapshots: unknown, rawReview: unknown
): SyntheticSourceReviewEvidence {
  const bundle = prepareSyntheticSourcePackage(snapshots);
  if (!rawReview || typeof rawReview !== "object" || Array.isArray(rawReview)) {
    throw new Error("INVALID_SYNTHETIC_SOURCE_REVIEW");
  }
  const review = rawReview as Record<string, unknown>;
  const keys = ["reviewedPackageKey", "simulatedReviewReference"];
  if (Object.keys(review).length !== keys.length ||
      keys.some(k => !Object.prototype.hasOwnProperty.call(review, k)) ||
      typeof review.reviewedPackageKey !== "string" ||
      typeof review.simulatedReviewReference !== "string" ||
      !/^synthetic-review-[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(review.simulatedReviewReference)) {
    throw new Error("INVALID_SYNTHETIC_SOURCE_REVIEW");
  }
  if (review.reviewedPackageKey !== bundle.packageKey) {
    throw new Error("SYNTHETIC_SOURCE_REVIEW_PACKAGE_MISMATCH");
  }
  const evidenceKey = digest(["synthetic-source-review-v1", bundle.packageKey, review.simulatedReviewReference]);
  return Object.freeze({
    kind: "synthetic_source_review_evidence", evidenceKey, packageKey: bundle.packageKey,
    packageId: bundle.manifest.packageId, references: bundle.references,
    simulatedReviewReference: review.simulatedReviewReference, ownerApprovalRequired: true,
    actualAcceptance: "not_authorized", publicationStatus: "not_published"
  });
}
