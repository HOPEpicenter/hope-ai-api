import assert from "node:assert/strict";
import { ACS_RELEASE, GEOGRAPHIES, findGeography } from "../../src/domain/communityIntelligence/geography";
import { TABLE_IDS, INDICATOR_DEFINITIONS, parseSourceManifestCandidate,
  createGeographicSnapshotCandidate } from "../../src/domain/communityIntelligence/contracts";

// Entirely fictional values and hashes; identifiers/period are the approved catalog.
// No Census archive, credential, storage client, provider or ministry record.
function fixture() {
  return {
    schemaVersion: 1, packageId: "synthetic-01q", evidenceKind: "synthetic_fixture",
    ...ACS_RELEASE, retrievedDate: "2026-12-17",
    expectedGeoIds: GEOGRAPHIES.map(g => g.geoId),
    archives: TABLE_IDS.map((tableId, i) => ({
      tableId, archiveName: "fixture-" + tableId + ".zip",
      archiveSha256: (i + 1).toString().repeat(64), byteLength: 500,
      members: [
        { kind: "data", filename: "ACSDT5Y2024." + tableId + "-Data.csv" },
        { kind: "column_metadata", filename: "ACSDT5Y2024." + tableId + "-Column-Metadata.csv" },
        { kind: "table_notes", filename: "ACSDT5Y2024." + tableId + "-Table-Notes.txt" }
      ].map(m => ({ ...m, sha256: "a".repeat(64), byteLength: 50 }))
    }))
  };
}
function emptyIndicators() {
  return INDICATOR_DEFINITIONS.map(d => ({ id: d.id, status: "unavailable",
    estimate: null, countMoe: null, share: null, reason: "Fictional unavailable sample" }));
}
function snapshotInput(geoId: unknown = GEOGRAPHIES[0].geoId) {
  return { geoId, indicators: emptyIndicators() };
}
const fail = /INVALID_GEOGRAPHIC_CONTRACT/;
let passed = 0;
function check(name: string, fn: () => void): void {
  fn(); passed++; console.log("[PASS] " + name);
}
check("exact typed geography", () => {
  assert.equal(findGeography("1600000US3428680")?.type, "place");
  assert.equal(findGeography("0500000US34003")?.type, "county");
  assert.equal(findGeography("860Z200US07601")?.type, "zcta");
});
check("wrong prefix, ZIP string/number, case, whitespace and unsupported area rejected", () => {
  for (const invalid of ["8600000US07601", "07601", 7601, "860z200us07601", " 860Z200US07601", "1600000US0000000", null]) {
    assert.equal(findGeography(invalid), null);
  }
});
check("exact manifest canonical order and deep immutability", () => {
  const input = fixture(); input.archives.reverse(); input.expectedGeoIds.reverse();
  const output = parseSourceManifestCandidate(input);
  assert.equal(output.status, "synthetic_preview");
  assert.deepEqual(output.archives.map(a => a.tableId), TABLE_IDS);
  assert.deepEqual(output.expectedGeoIds, GEOGRAPHIES.map(g => g.geoId));
  assert.ok(Object.isFrozen(output) && Object.isFrozen(output.archives[0].members[0]));
});
check("wrong vintage, period, invalid date and missing geography rejected", () => {
  assert.throws(() => parseSourceManifestCandidate({ ...fixture(), release: 2023 }), fail);
  assert.throws(() => parseSourceManifestCandidate({ ...fixture(), periodStart: "2019-01-01" }), fail);
  assert.throws(() => parseSourceManifestCandidate({ ...fixture(), retrievedDate: "2026-02-30" }), fail);
  assert.throws(() => parseSourceManifestCandidate({ ...fixture(), expectedGeoIds: GEOGRAPHIES.slice(0,2).map(g => g.geoId) }), fail);
});
check("duplicate geography or table and missing archive member rejected", () => {
  const a = fixture(); a.expectedGeoIds[2] = a.expectedGeoIds[0];
  assert.throws(() => parseSourceManifestCandidate(a), fail);
  const b = fixture(); b.archives[3] = b.archives[0];
  assert.throws(() => parseSourceManifestCandidate(b), fail);
  const c = fixture(); c.archives[0].members.pop();
  assert.throws(() => parseSourceManifestCandidate(c), fail);
});
check("bad archive hash, member path and wrong member vintage rejected", () => {
  const a = fixture(); a.archives[0].archiveSha256 = "not-a-hash";
  assert.throws(() => parseSourceManifestCandidate(a), fail);
  const b = fixture(); b.archives[0].members[0].filename = "../escape.csv";
  assert.throws(() => parseSourceManifestCandidate(b), fail);
  const c = fixture(); c.archives[0].members[0].filename = "ACSDT5Y2023.B01001-Data.csv";
  assert.throws(() => parseSourceManifestCandidate(c), fail);
});
check("no caller asserted verified or accepted manifest/snapshot status", () => {
  assert.throws(() => parseSourceManifestCandidate({ ...fixture(), status: "accepted" }), fail);
  assert.throws(() => parseSourceManifestCandidate({ ...fixture(), evidenceKind: "verified" }), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), { ...snapshotInput(), status: "accepted" }), fail);
  const candidate = createGeographicSnapshotCandidate({ ...fixture(), evidenceKind: "acs_archive_candidate" }, snapshotInput());
  assert.equal(candidate.status, "candidate");
  assert.equal(candidate.publicationStatus, "not_published");
});
check("city and ZCTA identity remain distinct, identical fictional values", () => {
  const city = createGeographicSnapshotCandidate(fixture(), snapshotInput(GEOGRAPHIES[0].geoId));
  const zcta = createGeographicSnapshotCandidate(fixture(), snapshotInput(GEOGRAPHIES[2].geoId));
  assert.notEqual(city.snapshotKey, zcta.snapshotKey);
  assert.equal(city.status, "synthetic_preview");
  assert.equal(zcta.geography.boundaryVintage, "2020");
  assert.deepEqual(city.indicators, zcta.indicators);
  assert.ok(Object.isFrozen(city.indicators[0]));
});
check("manifest order does not affect key; archive hash and provenance do", () => {
  const a = fixture(), b = fixture(); b.archives.reverse();
  const key = createGeographicSnapshotCandidate(a, snapshotInput()).snapshotKey;
  assert.equal(key, createGeographicSnapshotCandidate(b, snapshotInput()).snapshotKey);
  b.archives[0].archiveSha256 = "f".repeat(64);
  assert.notEqual(key, createGeographicSnapshotCandidate(b, snapshotInput()).snapshotKey);
  const c = fixture(); c.archives[0].members[0].sha256 = "b".repeat(64);
  assert.notEqual(key, createGeographicSnapshotCandidate(c, snapshotInput()).snapshotKey);
});
check("unavailable is null, actual fictional zero is not missing", () => {
  const v = snapshotInput();
  const snapshot = createGeographicSnapshotCandidate(fixture(), v);
  assert.equal(snapshot.indicators[0].estimate, null);
  const zero = { id: "population", status: "available", estimate: 0,
    countMoe: { kind: "published_numeric", raw: "0", value: 0 }, share: null, reason: null };
  const inputs: unknown[] = [zero, ...emptyIndicators().slice(1)];
  assert.equal(createGeographicSnapshotCandidate(fixture(), { geoId: v.geoId, indicators: inputs }).indicators[0].estimate, 0);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), {
    ...v, indicators: [{ ...v.indicators[0], estimate: 0 }, ...v.indicators.slice(1)]
  }), fail);
});
check("controlled marker preserved; negative and missing margins rejected", () => {
  const base = { id: "population", status: "available", estimate: 100, share: null, reason: null };
  const input = (countMoe: unknown) => ({ ...snapshotInput(), indicators: [
    { ...base, countMoe }, ...emptyIndicators().slice(1)
  ] });
  const result = createGeographicSnapshotCandidate(fixture(), input({ kind: "controlled_estimate", raw: "*****", value: 0 }));
  assert.deepEqual(result.indicators[0].countMoe, { kind: "controlled_estimate", raw: "*****", value: 0 });
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ kind: "controlled_estimate", raw: "*****", value: 1 })), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ kind: "published_numeric", raw: "-999", value: -999 })), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input(null)), fail);
});
check("share consistency, zero denominator, negative and out-of-range estimates", () => {
  const share = { denominator: 100, denominatorMoe: { kind: "published_numeric", raw: "2", value: 2 },
    percent: 20, moePercentagePoints: 2, method: "subset_approximate" };
  const household = { id: "households_with_under_18", status: "available", estimate: 20,
    countMoe: { kind: "published_numeric", raw: "3", value: 3 }, share, reason: null };
  const input = (patch: object) => ({ ...snapshotInput(), indicators: emptyIndicators().map(item =>
    item.id === household.id ? { ...household, ...patch } : item) });
  const result = createGeographicSnapshotCandidate(fixture(), input({}));
  assert.equal(result.indicators.find(i => i.definition.id === household.id)?.share?.percent, 20);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ share: { ...share, denominator: 0 } })), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ estimate: -1 })), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ estimate: 101 })), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ share: { ...share, percent: 19 } })), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ share: { ...share, moePercentagePoints: -1 } })), fail);
});
check("household measures use separate denominators and no residual category", () => {
  const one = INDICATOR_DEFINITIONS.find(d => d.id === "households_with_under_18");
  const two = INDICATOR_DEFINITIONS.find(d => d.id === "householder_living_alone");
  assert.equal(one?.tableId, "B11005"); assert.equal(two?.tableId, "B11001");
  assert.equal(one?.denominatorLine, 1); assert.equal(two?.denominatorLine, 1);
  assert.equal(INDICATOR_DEFINITIONS.some(d => /residual|other.household|family.density/.test(d.id)), false);
});
check("required indicator identity, no duplicates or caller-supplied definitions", () => {
  const v = snapshotInput();
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), { ...v, indicators: v.indicators.slice(1) }), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), {
    ...v, indicators: [v.indicators[0], ...v.indicators.slice(0,-1)]
  }), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), {
    ...v, indicators: [{ ...v.indicators[0], definition: { tableId: "B11005" } }, ...v.indicators.slice(1)]
  }), fail);
});
check("summed age and income groups exclude published total and sex subtotals", () => {
  const age = INDICATOR_DEFINITIONS.filter(d => d.id.startsWith("age_")).flatMap(d => [...d.lines]);
  const income = INDICATOR_DEFINITIONS.filter(d => d.id.startsWith("income_")).flatMap(d => [...d.lines]);
  const expectedAge = [...Array.from({ length: 23 }, (_, i) => i + 3), ...Array.from({ length: 23 }, (_, i) => i + 27)];
  assert.deepEqual(age.slice().sort((a,b) => a-b), expectedAge);
  assert.deepEqual(income.slice().sort((a,b) => a-b), Array.from({ length: 16 }, (_, i) => i + 2));
});
check("derived estimate and share must preserve approximate method labels", () => {
  const sample = { id: "age_65_plus", status: "available", estimate: 10,
    countMoe: { kind: "derived_approximate", value: 1.5, raw: null },
    share: { denominator: 100, denominatorMoe: { kind: "published_numeric", value: 2, raw: "2" },
      percent: 10, moePercentagePoints: 1.5, method: "subset_approximate" }, reason: null };
  const input = (patch: object) => ({ ...snapshotInput(), indicators: emptyIndicators().map(item =>
    item.id === sample.id ? { ...sample, ...patch } : item) });
  const result = createGeographicSnapshotCandidate(fixture(), input({}));
  assert.equal(result.indicators.find(i => i.definition.id === sample.id)?.countMoe?.kind, "derived_approximate");
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ countMoe: { kind: "published_numeric", value: 2, raw: "2" } })), fail);
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), input({ share: { ...sample.share, method: "exact" } })), fail);
});
check("snapshot key covers complete candidate content, not just source version", () => {
  const make = (estimate: number, moe: number) => createGeographicSnapshotCandidate(fixture(), {
    ...snapshotInput(), indicators: [
      { id: "population", status: "available", estimate,
        countMoe: { kind: "published_numeric", raw: String(moe), value: moe }, share: null, reason: null },
      ...emptyIndicators().slice(1)
    ]
  });
  const a = make(100, 3), b = make(101, 3), uncertainty = make(100, 4);
  assert.match(a.snapshotKey, /^sha256:[0-9a-f]{64}$/);
  assert.equal(a.sourceVersionKey, b.sourceVersionKey);
  assert.equal(a.sourceVersionKey, uncertainty.sourceVersionKey);
  assert.notEqual(a.snapshotKey, b.snapshotKey);
  assert.notEqual(a.snapshotKey, uncertainty.snapshotKey);
  assert.equal(a.snapshotKey, make(100, 3).snapshotKey);
  const unavailable = createGeographicSnapshotCandidate(fixture(), snapshotInput());
  const changedReason = snapshotInput();
  changedReason.indicators[0].reason = "Different fictional unavailable reason";
  const reasonChanged = createGeographicSnapshotCandidate(fixture(), changedReason);
  const deferred = snapshotInput(); deferred.indicators[0].status = "deferred";
  const statusChanged = createGeographicSnapshotCandidate(fixture(), deferred);
  assert.equal(unavailable.sourceVersionKey, a.sourceVersionKey);
  assert.notEqual(unavailable.snapshotKey, a.snapshotKey);
  assert.notEqual(unavailable.snapshotKey, reasonChanged.snapshotKey);
  assert.notEqual(unavailable.snapshotKey, statusChanged.snapshotKey);
});
check("canonical input reordering preserves both identities; callers cannot supply them", () => {
  const a = fixture(), b = fixture();
  b.archives.reverse(); b.expectedGeoIds.reverse();
  for (const archive of b.archives) archive.members.reverse();
  const first = snapshotInput(), second = snapshotInput();
  second.indicators.reverse();
  const x = createGeographicSnapshotCandidate(a, first);
  const y = createGeographicSnapshotCandidate(b, second);
  assert.equal(x.sourceVersionKey, y.sourceVersionKey);
  assert.equal(x.snapshotKey, y.snapshotKey);
  b.archives[0].members[0].sha256 = "b".repeat(64);
  const different = createGeographicSnapshotCandidate(b, second);
  assert.notEqual(x.sourceVersionKey, different.sourceVersionKey);
  assert.notEqual(x.snapshotKey, different.snapshotKey);
  assert.throws(() => createGeographicSnapshotCandidate(a, { ...first, sourceVersionKey: x.sourceVersionKey }), fail);
  assert.throws(() => createGeographicSnapshotCandidate(a, { ...first, snapshotKey: x.snapshotKey }), fail);
});
function shareCandidate(estimate: number, denominator: number, percent: number, moe: number,
  method: string = "subset_approximate", denominatorMoe: number = 2) {
  const household = { id: "households_with_under_18", status: "available", estimate,
    countMoe: { kind: "published_numeric", raw: "3", value: 3 },
    share: { denominator, denominatorMoe: { kind: "published_numeric", raw: String(denominatorMoe), value: denominatorMoe },
      percent, moePercentagePoints: moe, method }, reason: null };
  return { ...snapshotInput(), indicators: emptyIndicators().map(item => item.id === household.id ? household : item) };
}
check("denominator, method and share uncertainty alter snapshot identity", () => {
  const make = (value: unknown) => createGeographicSnapshotCandidate(fixture(), value);
  const base = make(shareCandidate(20, 100, 20, 2));
  const variants = [shareCandidate(20, 200, 10, 2), shareCandidate(20, 100, 20, 3),
    shareCandidate(20, 100, 20, 2, "ratio_fallback_approximate"),
    shareCandidate(20, 100, 20, 2, "subset_approximate", 3)];
  for (const variant of variants) {
    const result = make(variant);
    assert.equal(result.sourceVersionKey, base.sourceVersionKey);
    assert.notEqual(result.snapshotKey, base.snapshotKey);
  }
});
check("finite approximate interval crossing either or both natural bounds is preserved and flagged", () => {
  const examples = [
    { percent: 2, moe: 5, lowerPercent: -3, upperPercent: 7, flagged: true },
    { percent: 98, moe: 5, lowerPercent: 93, upperPercent: 103, flagged: true },
    { percent: 50, moe: 60, lowerPercent: -10, upperPercent: 110, flagged: true },
    { percent: 50, moe: 50, lowerPercent: 0, upperPercent: 100, flagged: false },
    { percent: 20, moe: 2, lowerPercent: 18, upperPercent: 22, flagged: false },
    { percent: 0, moe: 2, lowerPercent: -2, upperPercent: 2, flagged: true },
    { percent: 100, moe: 2, lowerPercent: 98, upperPercent: 102, flagged: true }
  ];
  for (const example of examples) {
    const result = createGeographicSnapshotCandidate(fixture(),
      shareCandidate(example.percent, 100, example.percent, example.moe));
    const share = result.indicators.find(i => i.definition.id === "households_with_under_18")?.share;
    assert.ok(share);
    assert.equal(share.percent, example.percent);
    assert.equal(share.moePercentagePoints, example.moe);
    assert.deepEqual(share.interval, { lowerPercent: example.lowerPercent,
      upperPercent: example.upperPercent, extendsBeyondNaturalBounds: example.flagged });
    assert.ok(Object.isFrozen(share.interval));
    assert.equal(result.status, "synthetic_preview");
    assert.equal(result.publicationStatus, "not_published");
  }
});
check("invalid point estimates, non-finite or negative uncertainty and caller interval rejected", () => {
  for (const invalid of [
    shareCandidate(101, 100, 101, 2), shareCandidate(0, 100, -1, 2),
    shareCandidate(20, 100, Number.NaN, 2), shareCandidate(20, 100, Number.POSITIVE_INFINITY, 2),
    shareCandidate(20, 100, 20, Number.NaN), shareCandidate(20, 100, 20, Number.POSITIVE_INFINITY),
    shareCandidate(20, 100, 20, -1), shareCandidate(20, 0, 20, 2)
  ]) assert.throws(() => createGeographicSnapshotCandidate(fixture(), invalid), fail);
  const input = shareCandidate(20, 100, 20, 2);
  const injected = { ...input, indicators: input.indicators.map(item => item.share ? {
    ...item, share: { ...item.share, interval: { lowerPercent: 0, upperPercent: 100, extendsBeyondNaturalBounds: false } }
  } : item) };
  assert.throws(() => createGeographicSnapshotCandidate(fixture(), injected), fail);
});
console.log("HOPE_COMMUNITY_INTELLIGENCE_01Q_CONTRACT_CASES=" + passed);
