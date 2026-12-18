import * as assert from "node:assert/strict";
import { createGeographicSnapshotCandidate, INDICATOR_DEFINITIONS, TABLE_IDS } from "../../src/domain/communityIntelligence/contracts";
import { ACS_RELEASE, GEOGRAPHIES, type GeographyId } from "../../src/domain/communityIntelligence/geography";
import { projectGeographicCandidateForReview, projectGeographicReadAvailability } from "../../src/domain/communityIntelligence/geographicReadModel";

// Entirely fictional data. The archive-claim variant is deliberately unverified;
// neither this fixture nor its projected values represent Census evidence.
function fixture(geoId: GeographyId = GEOGRAPHIES[0].geoId,
    evidenceKind: "synthetic_fixture" | "acs_archive_candidate" = "synthetic_fixture") {
  const manifest = {
    schemaVersion: 1, packageId: "synthetic-01S4-review", evidenceKind,
    ...ACS_RELEASE, retrievedDate: "2026-12-17",
    expectedGeoIds: GEOGRAPHIES.map(geo => geo.geoId),
    archives: TABLE_IDS.map((tableId, index) => ({
      tableId, archiveName: "synthetic-" + tableId + ".zip",
      archiveSha256: String(index + 1).repeat(64), byteLength: 12345,
      members: (["data", "column_metadata", "table_notes"] as const).map((kind, i) => ({
        kind, filename: "ACSDT5Y2024." + tableId + "-" + ["Data.csv", "Column-Metadata.csv", "Table-Notes.txt"][i],
        sha256: (16 + index * 3 + i).toString(16).padStart(64, "0"), byteLength: 4567
      }))
    }))
  };
  const indicatorInputs = INDICATOR_DEFINITIONS.map(d => {
    if (d.id === "age_35_64" || d.id === "age_65_plus") return {
      id: d.id, status: d.id === "age_35_64" ? "unavailable" : "deferred",
      estimate: null, countMoe: null, share: null, reason: "Fictional withheld value"
    };
    const denominator = d.unit === "people" ? 100
      : d.tableId === "B11005" ? 40 : d.tableId === "B11001" ? 30 : 50;
    const estimate = d.id === "population" ? 100 : d.id === "age_0_17" ? 0
      : d.id === "income_75k_plus" ? 49 : 6;
    const controlled = d.id === "population" && geoId === GEOGRAPHIES[1].geoId;
    return {
      id: d.id, status: "available", estimate, reason: null,
      countMoe: d.aggregation === "sum" ? { kind: "derived_approximate", value: 2.5, raw: null }
        : controlled ? { kind: "controlled_estimate", value: 0, raw: "*****" }
          : { kind: "published_numeric", value: 2, raw: "0002" },
      share: d.denominatorLine === null ? null : {
        denominator, denominatorMoe: { kind: "published_numeric", value: 3, raw: "3" },
        percent: 100 * estimate / denominator, moePercentagePoints: 10,
        method: d.id === "age_18_34" ? "ratio_fallback_approximate" : "subset_approximate"
      }
    };
  });
  return createGeographicSnapshotCandidate(manifest, { geoId, indicators: indicatorInputs });
}

let cases = 0;
function check(name: string, fn: () => void) { fn(); cases++; console.log("PASS " + name); }

function assertDeepFrozen(value: unknown) {
  if (value !== null && typeof value === "object") {
    assert.ok(Object.isFrozen(value));
    for (const child of Object.values(value)) assertDeepFrozen(child);
  }
}

check("review model retains exact identity, release, boundary vintage and source provenance", () => {
  const candidate = fixture(), model = projectGeographicCandidateForReview(candidate);
  assert.equal(model.schemaVersion, 1);
  assert.equal(model.snapshotKey, candidate.snapshotKey);
  assert.equal(model.sourceVersionKey, candidate.sourceVersionKey);
  assert.deepEqual(model.manifest, candidate.manifest);
  assert.deepEqual(model.geography, candidate.geography);
  assert.equal(model.definitionRevision, candidate.definitionRevision);
  assert.equal(model.methodologyRevision, candidate.methodologyRevision);
  assert.equal(model.indicators.length, 10);
  for (const indicator of model.indicators) {
    const { sourceReference, denominatorUnit, ...original } = indicator;
    assert.deepEqual(original, candidate.indicators.find(i => i.definition.id === indicator.definition.id));
    assert.equal(sourceReference, candidate.manifest.archives.find(a => a.tableId === indicator.definition.tableId)!.sourceReference);
    assert.equal(denominatorUnit, indicator.definition.denominatorLine === null ? null : indicator.definition.unit);
  }
  assert.deepEqual(model.completeness, { total: 10, available: 8, unavailable: 1, deferred: 1 });
});

check("candidate and synthetic preview remain review-only, never accepted or published", () => {
  for (const evidenceKind of ["synthetic_fixture", "acs_archive_candidate"] as const) {
    const model = projectGeographicCandidateForReview(fixture(GEOGRAPHIES[0].geoId, evidenceKind));
    assert.equal(model.availability, "candidate_review_only");
    assert.equal(model.status, evidenceKind === "synthetic_fixture" ? "synthetic_preview" : "candidate");
    assert.equal(model.manifest.evidenceKind, evidenceKind);
    assert.equal(model.publicationStatus, "not_published");
    assert.equal(projectGeographicReadAvailability(model.geography.geoId).snapshot, null);
  }
});

check("all three geographic identities stay separate without fallback or equivalence", () => {
  const models = GEOGRAPHIES.map(geo => projectGeographicCandidateForReview(fixture(geo.geoId)));
  assert.deepEqual(models.map(model => model.geography), GEOGRAPHIES);
  assert.equal(new Set(models.map(model => model.snapshotKey)).size, 3);
  assert.equal(new Set(models.map(model => model.sourceVersionKey)).size, 3);
  assert.deepEqual(models[0].indicators, models[2].indicators);
  assert.notEqual(models[0].geography.geoId, models[2].geography.geoId);
});

check("zero, withheld, deferred, controlled MOE and approximate uncertainty preserved", () => {
  const model = projectGeographicCandidateForReview(fixture(GEOGRAPHIES[1].geoId));
  const population = model.indicators.find(i => i.definition.id === "population")!;
  assert.deepEqual(population.countMoe, { kind: "controlled_estimate", value: 0, raw: "*****" });
  const zero = model.indicators.find(i => i.definition.id === "age_0_17")!;
  assert.equal(zero.status, "available"); assert.equal(zero.estimate, 0);
  assert.deepEqual(zero.share!.interval, { lowerPercent: -10, upperPercent: 10, extendsBeyondNaturalBounds: true });
  assert.equal(zero.confidenceLevel, 90);
  assert.equal(model.indicators.find(i => i.definition.id === "age_18_34")!.share!.method, "ratio_fallback_approximate");
  assert.deepEqual(model.indicators.find(i => i.definition.id === "income_75k_plus")!.share!.interval,
    { lowerPercent: 88, upperPercent: 108, extendsBeyondNaturalBounds: true });
  for (const id of ["age_35_64", "age_65_plus"]) {
    const withheld = model.indicators.find(i => i.definition.id === id)!;
    assert.equal(withheld.estimate, null); assert.equal(withheld.countMoe, null); assert.equal(withheld.share, null);
    assert.equal(withheld.reason, "Fictional withheld value");
    assert.equal(withheld.denominatorUnit, "people");
  }
});

check("independent household denominators and table attribution remain intact", () => {
  const model = projectGeographicCandidateForReview(fixture());
  const children = model.indicators.find(i => i.definition.id === "households_with_under_18")!;
  const alone = model.indicators.find(i => i.definition.id === "householder_living_alone")!;
  const income = model.indicators.find(i => i.definition.id === "income_under_35k")!;
  assert.equal(children.share!.denominator, 40);
  assert.equal(alone.share!.denominator, 30);
  assert.equal(income.share!.denominator, 50);
  assert.notEqual(children.sourceReference, alone.sourceReference);
  assert.equal(children.denominatorUnit, "households");
  assert.equal(alone.denominatorUnit, "households");
  assert.deepEqual(alone.countMoe, { kind: "published_numeric", value: 2, raw: "0002" });
  assert.deepEqual(model.indicators.map(i => i.definition.id), INDICATOR_DEFINITIONS.map(d => d.id));
});

check("invalid or promoted input cannot be projected", () => {
  const candidate = fixture();
  for (const raw of [
    null, { ...candidate, status: "accepted" }, { ...candidate, publicationStatus: "published" },
    { ...candidate, approvedBy: "synthetic" }, { ...candidate, snapshotKey: "sha256:" + "f".repeat(64) },
    { ...candidate, manifest: { ...candidate.manifest, status: "accepted" } },
    { ...candidate, indicators: candidate.indicators.map(i => i.share
      ? { ...i, share: { ...i.share, interval: { ...i.share.interval, lowerPercent: 123 } } } : i) }
  ]) assert.throws(() => projectGeographicCandidateForReview(raw), /INVALID_GEOGRAPHIC_SNAPSHOT/);
});

check("future accepted-data boundary returns no snapshot and rejects unsupported selection", () => {
  for (const geography of GEOGRAPHIES) {
    assert.deepEqual(projectGeographicReadAvailability(geography.geoId), {
      selectionStatus: "unavailable", geography, snapshot: null, reason: "NO_ACCEPTED_SNAPSHOT"
    });
  }
  for (const id of [7601, null, "", { geoId: GEOGRAPHIES[0].geoId, approved: true }]) {
    assert.deepEqual(projectGeographicReadAvailability(id), {
      selectionStatus: "invalid", geography: null, snapshot: null, reason: "INVALID_GEOGRAPHY_SELECTION"
    });
  }
  for (const id of ["07601", "1600000us3428680", " 1600000US3428680", "8600000US07601"]) {
    assert.deepEqual(projectGeographicReadAvailability(id), {
      selectionStatus: "unsupported", geography: null, snapshot: null, reason: "UNSUPPORTED_GEOGRAPHY"
    });
  }
});

check("projection is deterministic, deeply immutable and does not alter the candidate", () => {
  const candidate = fixture(), before = JSON.stringify(candidate);
  const first = projectGeographicCandidateForReview(candidate);
  assert.deepEqual(first, projectGeographicCandidateForReview(JSON.parse(before)));
  assert.equal(JSON.stringify(candidate), before);
  assertDeepFrozen(first);
  assertDeepFrozen(projectGeographicReadAvailability(candidate.geography.geoId));
  assert.ok(first.limitations.length > 0);
});

console.log("HOPE_01S_READ_MODEL_CASES=" + cases);
