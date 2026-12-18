import * as assert from "node:assert/strict";
import { createGeographicSnapshotCandidate, INDICATOR_DEFINITIONS, TABLE_IDS } from "../../src/domain/communityIntelligence/contracts";
import { ACS_RELEASE, GEOGRAPHIES, type GeographyId } from "../../src/domain/communityIntelligence/geography";
import { createSyntheticVersionSelectionSimulator, type SyntheticVersionSelectionCommand } from "../../src/domain/communityIntelligence/syntheticVersionSelection";
import { projectGeographicReadAvailability } from "../../src/domain/communityIntelligence/geographicReadModel";

// Entirely fictional data; the archive-claim variant tests refusal of a
// non-synthetic candidate rather than claiming any real source validation.
function fixture(geoId: GeographyId = GEOGRAPHIES[0].geoId, estimate = 100,
    evidenceKind: "synthetic_fixture" | "acs_archive_candidate" = "synthetic_fixture") {
  return createGeographicSnapshotCandidate({
    schemaVersion: 1, packageId: "fictional-01T-selection", evidenceKind, ...ACS_RELEASE,
    retrievedDate: "2026-12-17", expectedGeoIds: GEOGRAPHIES.map(g => g.geoId),
    archives: TABLE_IDS.map((tableId, i) => ({
      tableId, archiveName: "fictional-" + tableId + ".zip",
      archiveSha256: String(i + 1).repeat(64), byteLength: 12345,
      members: (["data", "column_metadata", "table_notes"] as const).map((kind, j) => ({
        kind, filename: "ACSDT5Y2024." + tableId + "-" + ["Data.csv", "Column-Metadata.csv", "Table-Notes.txt"][j],
        sha256: (16 + i * 3 + j).toString(16).padStart(64, "0"), byteLength: 4567
      }))
    }))
  }, { geoId, indicators: INDICATOR_DEFINITIONS.map(d => d.id === "population"
    ? { id: d.id, status: "available", estimate, countMoe: { kind: "published_numeric", value: 2, raw: "2" },
      share: null, reason: null }
    : { id: d.id, status: "deferred", estimate: null, countMoe: null, share: null, reason: "Fictional deferred value" }) });
}

const city = fixture(), newer = fixture(city.geography.geoId, 120), unselected = fixture(city.geography.geoId, 130);
const zcta = fixture(GEOGRAPHIES[2].geoId);
const proposal = (revision: number, target: typeof city, operation: "select" | "rollback" = "select",
    reference = String(revision + 1)): SyntheticVersionSelectionCommand => ({
  operation, expectedRevision: revision, targetSnapshotKey: target.snapshotKey, simulatedReviewReference: "synthetic-review-" + reference
});
let cases = 0;
function check(name: string, fn: () => void) { fn(); cases++; console.log("PASS " + name); }
function frozen(value: unknown) {
  if (value && typeof value === "object") {
    assert.ok(Object.isFrozen(value));
    Object.values(value).forEach(frozen);
  }
}
function rejected(model: ReturnType<typeof createSyntheticVersionSelectionSimulator>, input: unknown, candidate: unknown, reason: string) {
  const before = model.inspect();
  assert.deepEqual(model.simulate(input, candidate), { outcome: "rejected", reason, state: before });
  assert.equal(model.inspect(), before);
}

check("initial simulation has no selected or accepted snapshot", () => {
  const model = createSyntheticVersionSelectionSimulator(city.geography.geoId);
  assert.equal(model.inspect().revision, 0);
  assert.equal(model.inspect().simulatedSelection, null);
  assert.equal(model.inspect().actualAcceptance, "not_authorized");
  assert.equal(model.inspect().publicationStatus, "not_published");
  for (const invalid of ["07601", 7601, "1600000us3428680", " 1600000US3428680"]) {
    assert.throws(() => createSyntheticVersionSelectionSimulator(invalid), /INVALID_SYNTHETIC_SELECTION_GEOGRAPHY/);
  }
});
check("exact content identity selected hypothetically without acceptance", () => {
  const model = createSyntheticVersionSelectionSimulator(city.geography.geoId);
  const initial = model.inspect(), result = model.simulate(proposal(0, city), city);
  assert.equal(result.outcome, "simulated_change");
  assert.equal(model.inspect().revision, 1);
  assert.deepEqual(model.inspect().simulatedSelection, {
    geoId: city.geography.geoId, snapshotKey: city.snapshotKey, sourceVersionKey: city.sourceVersionKey
  });
  assert.equal(initial.revision, 0); assert.equal(initial.simulatedSelection, null);
  assert.equal(projectGeographicReadAvailability(city.geography.geoId).snapshot, null);
  assert.equal(city.publicationStatus, "not_published");
  frozen(model.inspect());
});
check("stale competing selection cannot replace the current simulated version", () => {
  const model = createSyntheticVersionSelectionSimulator(city.geography.geoId);
  const competing = proposal(0, newer, "select", "competing");
  model.simulate(proposal(0, city), city);
  rejected(model, competing, newer, "STALE_REVISION");
  assert.equal(model.inspect().simulatedSelection?.snapshotKey, city.snapshotKey);
});
check("same source version with distinct content preserved; rollback appends history", () => {
  const model = createSyntheticVersionSelectionSimulator(city.geography.geoId);
  assert.equal(city.sourceVersionKey, newer.sourceVersionKey);
  assert.notEqual(city.snapshotKey, newer.snapshotKey);
  model.simulate(proposal(0, city), city);
  const first = model.inspect();
  assert.equal(model.simulate(proposal(1, newer), newer).outcome, "simulated_change");
  const second = model.inspect();
  rejected(model, proposal(2, city), city, "ROLLBACK_REQUIRED");
  assert.equal(model.simulate(proposal(2, city, "rollback"), city).outcome, "simulated_change");
  assert.equal(model.inspect().revision, 3);
  assert.deepEqual(model.inspect().history.map(e => e.target.snapshotKey), [city.snapshotKey, newer.snapshotKey, city.snapshotKey]);
  assert.deepEqual(model.inspect().history.map(e => e.operation), ["select", "select", "rollback"]);
  assert.equal(model.inspect().history[2].previousSnapshotKey, newer.snapshotKey);
  assert.equal(first.history.length, 1); assert.equal(second.history.length, 2);
  frozen(model.inspect());
});
check("unselected, foreign and mismatched rollback targets rejected", () => {
  const model = createSyntheticVersionSelectionSimulator(city.geography.geoId);
  rejected(model, proposal(0, city, "rollback"), city, "ROLLBACK_TARGET_NOT_PREVIOUSLY_SELECTED");
  model.simulate(proposal(0, city), city);
  rejected(model, proposal(1, unselected, "rollback"), unselected, "ROLLBACK_TARGET_NOT_PREVIOUSLY_SELECTED");
  rejected(model, proposal(1, zcta, "rollback"), zcta, "GEOGRAPHY_MISMATCH");
  rejected(model, proposal(1, newer), city, "TARGET_MISMATCH");
});
check("non-synthetic and tampered candidate cannot enter simulation", () => {
  const model = createSyntheticVersionSelectionSimulator(city.geography.geoId);
  const claimed = fixture(city.geography.geoId, 100, "acs_archive_candidate");
  rejected(model, proposal(0, claimed), claimed, "NOT_SYNTHETIC");
  rejected(model, proposal(0, city), { ...city, publicationStatus: "published" }, "INVALID_CANDIDATE");
  rejected(model, proposal(0, city), { ...city, snapshotKey: newer.snapshotKey }, "INVALID_CANDIDATE");
});
check("invalid command, caller approval and reused review reference are rejected", () => {
  const model = createSyntheticVersionSelectionSimulator(city.geography.geoId);
  for (const raw of [
    null, { ...proposal(0, city), approved: true }, { ...proposal(0, city), expectedRevision: -1 },
    { ...proposal(0, city), simulatedReviewReference: "real-review" },
    { ...proposal(0, city), operation: "activate" }
  ]) rejected(model, raw, city, "INVALID_COMMAND");
  model.simulate(proposal(0, city), city);
  rejected(model, proposal(1, newer, "select", "1"), newer, "REVIEW_REFERENCE_REUSED");
  const state = model.inspect();
  assert.deepEqual(model.simulate(proposal(1, city), city), { outcome: "unchanged", state });
  assert.equal(model.inspect(), state);
});
check("simulators isolated by geography and never expose accepted data", () => {
  const a = createSyntheticVersionSelectionSimulator(city.geography.geoId);
  const b = createSyntheticVersionSelectionSimulator(zcta.geography.geoId);
  assert.deepEqual(city.indicators, zcta.indicators);
  a.simulate(proposal(0, city), city);
  assert.equal(b.inspect().revision, 0);
  b.simulate(proposal(0, zcta), zcta);
  assert.notEqual(a.inspect().simulatedSelection?.snapshotKey, b.inspect().simulatedSelection?.snapshotKey);
  for (const model of [a,b]) {
    assert.equal(model.inspect().actualAcceptance, "not_authorized");
    assert.equal(model.inspect().publicationStatus, "not_published");
    assert.equal(projectGeographicReadAvailability(model.inspect().geography.geoId).snapshot, null);
  }
});
console.log("HOPE_01T_SYNTHETIC_VERSION_SELECTION_CASES=" + cases);
