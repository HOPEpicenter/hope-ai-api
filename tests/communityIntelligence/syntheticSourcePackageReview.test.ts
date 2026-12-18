import * as assert from "node:assert/strict";
import { createGeographicSnapshotCandidate, INDICATOR_DEFINITIONS, TABLE_IDS } from "../../src/domain/communityIntelligence/contracts";
import { ACS_RELEASE, GEOGRAPHIES, type GeographyId } from "../../src/domain/communityIntelligence/geography";
import { prepareSyntheticSourcePackage, prepareSyntheticSourceReviewEvidence } from "../../src/domain/communityIntelligence/syntheticSourcePackageReview";
import { projectGeographicReadAvailability } from "../../src/domain/communityIntelligence/geographicReadModel";

// Fictional fixtures only. The archive-claim variant proves that the
// synthetic review contract cannot accept a real or purported ACS package.
function fixture(geoId: GeographyId, population = 100, packageId = "fictional-01U-package",
    evidenceKind: "synthetic_fixture" | "acs_archive_candidate" = "synthetic_fixture", withheld = false) {
  return createGeographicSnapshotCandidate({
    schemaVersion: 1, packageId, evidenceKind, ...ACS_RELEASE, retrievedDate: "2026-12-17",
    expectedGeoIds: GEOGRAPHIES.map(g => g.geoId),
    archives: TABLE_IDS.map((tableId, i) => ({
      tableId, archiveName: "fictional-" + tableId + ".zip",
      archiveSha256: String(i + 1).repeat(64), byteLength: 12345,
      members: (["data", "column_metadata", "table_notes"] as const).map((kind, j) => ({
        kind, filename: "ACSDT5Y2024." + tableId + "-" + ["Data.csv", "Column-Metadata.csv", "Table-Notes.txt"][j],
        sha256: (16 + i * 3 + j).toString(16).padStart(64, "0"), byteLength: 4567
      }))
    }))
  }, { geoId, indicators: INDICATOR_DEFINITIONS.map(d => {
    if (withheld && d.id === "age_65_plus") return { id: d.id, status: "unavailable", estimate: null,
      countMoe: null, share: null, reason: "Fictional withheld estimate" };
    const denominator = d.unit === "people" ? population : 80;
    const estimate = d.id === "population" ? population : 10;
    return { id: d.id, status: "available", estimate, reason: null,
      countMoe: d.aggregation === "sum" ? { kind: "derived_approximate", value: 2.5, raw: null }
        : { kind: "published_numeric", value: 2, raw: "2" },
      share: d.denominatorLine === null ? null : {
        denominator, denominatorMoe: { kind: "published_numeric", value: 2, raw: "2" },
        percent: 100 * estimate / denominator, moePercentagePoints: 10, method: "subset_approximate"
      }
    };
  }) });
}
const snapshots = GEOGRAPHIES.map(g => fixture(g.geoId));
const review = (key: string, reference = "synthetic-review-1") => ({
  reviewedPackageKey: key, simulatedReviewReference: reference
});
let cases = 0;
function check(name: string, fn: () => void) { fn(); cases++; console.log("PASS " + name); }
function frozen(value: unknown) {
  if (value && typeof value === "object") {
    assert.ok(Object.isFrozen(value)); Object.values(value).forEach(frozen);
  }
}
check("complete package canonical order and three separate exact geography identities", () => {
  const bundle = prepareSyntheticSourcePackage(snapshots);
  assert.deepEqual(bundle.references.map(r => r.geoId), GEOGRAPHIES.map(g => g.geoId));
  assert.equal(new Set(bundle.references.map(r => r.snapshotKey)).size, 3);
  assert.deepEqual(snapshots[0].indicators, snapshots[2].indicators);
  assert.notEqual(bundle.references[0].snapshotKey, bundle.references[2].snapshotKey);
  assert.deepEqual(prepareSyntheticSourcePackage([...snapshots].reverse()), bundle);
  assert.equal(bundle.manifest.status, "synthetic_preview");
  frozen(bundle);
});
check("missing, repeated or excessive geography rejected", () => {
  for (const value of [null, [], snapshots.slice(0,2), [...snapshots, snapshots[0]]]) {
    assert.throws(() => prepareSyntheticSourcePackage(value), /INVALID_SYNTHETIC_SOURCE_PACKAGE_SIZE/);
  }
  assert.throws(() => prepareSyntheticSourcePackage([snapshots[0], snapshots[1], snapshots[0]]),
    /INVALID_SYNTHETIC_SOURCE_PACKAGE_GEOGRAPHIES/);
});
check("mixed manifest provenance rejected even for identical numerical values", () => {
  const mixed = fixture(GEOGRAPHIES[2].geoId, 100, "fictional-other-package");
  assert.throws(() => prepareSyntheticSourcePackage([snapshots[0], snapshots[1], mixed]),
    /MIXED_SYNTHETIC_SOURCE_PACKAGE_PROVENANCE/);
});
check("non-synthetic, incomplete and tampered candidate rejected", () => {
  const claimed = fixture(GEOGRAPHIES[0].geoId, 100, "fictional-01U-package", "acs_archive_candidate");
  assert.throws(() => prepareSyntheticSourcePackage([claimed, ...snapshots.slice(1)]), /NON_SYNTHETIC_SOURCE_PACKAGE/);
  const withheld = fixture(GEOGRAPHIES[0].geoId, 100, "fictional-01U-package", "synthetic_fixture", true);
  assert.throws(() => prepareSyntheticSourcePackage([withheld, ...snapshots.slice(1)]), /INCOMPLETE_SYNTHETIC_SOURCE_PACKAGE/);
  assert.throws(() => prepareSyntheticSourcePackage([{ ...snapshots[0], publicationStatus: "published" }, ...snapshots.slice(1)]),
    /INVALID_GEOGRAPHIC_SNAPSHOT/);
});
check("full package digest changes when even one geography content changes", () => {
  const first = prepareSyntheticSourcePackage(snapshots);
  const changed = [fixture(GEOGRAPHIES[0].geoId, 120), ...snapshots.slice(1)];
  const second = prepareSyntheticSourcePackage(changed);
  assert.equal(first.references[0].sourceVersionKey, second.references[0].sourceVersionKey);
  assert.notEqual(first.references[0].snapshotKey, second.references[0].snapshotKey);
  assert.notEqual(first.packageKey, second.packageKey);
  assert.throws(() => prepareSyntheticSourceReviewEvidence(changed, review(first.packageKey)),
    /SYNTHETIC_SOURCE_REVIEW_PACKAGE_MISMATCH/);
});
check("synthetic review binds exact package and immutable references, not actual owner approval", () => {
  const bundle = prepareSyntheticSourcePackage(snapshots);
  const evidence = prepareSyntheticSourceReviewEvidence(snapshots, review(bundle.packageKey));
  assert.deepEqual(evidence.references, bundle.references);
  assert.equal(evidence.packageKey, bundle.packageKey);
  assert.equal(evidence.ownerApprovalRequired, true);
  assert.equal(evidence.actualAcceptance, "not_authorized");
  assert.equal(evidence.publicationStatus, "not_published");
  assert.deepEqual(prepareSyntheticSourceReviewEvidence([...snapshots].reverse(), review(bundle.packageKey)), evidence);
  assert.notEqual(prepareSyntheticSourceReviewEvidence(snapshots, review(bundle.packageKey, "synthetic-review-2")).evidenceKey,
    evidence.evidenceKey);
  frozen(evidence);
});
check("caller asserted approval, real review reference or forged package identity rejected", () => {
  const bundle = prepareSyntheticSourcePackage(snapshots);
  for (const value of [null, { ...review(bundle.packageKey), approved: true },
    { ...review(bundle.packageKey), role: "pastor" }, review(bundle.packageKey, "actual-review-1")]) {
    assert.throws(() => prepareSyntheticSourceReviewEvidence(snapshots, value), /INVALID_SYNTHETIC_SOURCE_REVIEW/);
  }
  assert.throws(() => prepareSyntheticSourceReviewEvidence(snapshots, review("sha256:" + "f".repeat(64))),
    /SYNTHETIC_SOURCE_REVIEW_PACKAGE_MISMATCH/);
});
check("review creates no accepted snapshot or published value in existing read boundary", () => {
  const bundle = prepareSyntheticSourcePackage(snapshots);
  prepareSyntheticSourceReviewEvidence(snapshots, review(bundle.packageKey));
  for (const snapshot of snapshots) {
    assert.equal(snapshot.status, "synthetic_preview");
    assert.equal(snapshot.publicationStatus, "not_published");
    assert.equal(projectGeographicReadAvailability(snapshot.geography.geoId).snapshot, null);
  }
});
console.log("HOPE_01U_SYNTHETIC_SOURCE_PACKAGE_CASES=" + cases);
