import * as assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { GEOGRAPHIES, type GeographyId } from "../../src/domain/communityIntelligence/geography";
import { APPROVED_ACS_ARCHIVES } from "../../src/domain/communityIntelligence/acsApprovedPackage";
import { calculateSubsetShare, sumApproximateMoe } from "../../src/domain/communityIntelligence/acsStatistics";
import { buildApprovedAcsCandidates, deriveAcsTableIndicatorInputs, normalizeTargetedAcsTable, parseTargetedCsv,
  type AcsMemberBytes } from "../../src/domain/communityIntelligence/acsTargetedExportAdapter";

let cases = 0;
const check = (name: string, fn: () => void) => { fn(); cases++; console.log(`PASS ${name}`); };
const invalid = /INVALID_ACS_TARGETED_EXPORT/;
const statisticalInvalid = /INVALID_ACS_STATISTICS/;
const bytes = (value: string) => Buffer.from(value, "utf8");
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) <= 0.000050001,
  `Expected ${expected} at four-decimal reference precision; got ${actual}`);

function csv(rows: string[][]): Buffer {
  return bytes(rows.map(row => row.map(value => '"' + value.replace(/"/g, '""') + '"').join(",")).join("\r\n") + "\r\n");
}
function fixture() {
  const header = ["GEO_ID", "NAME"];
  const descriptive = ["Geography", "Geographic Area Name"];
  const values = [100, 60, 40, 20, 10, 10, 40, 25, 15];
  for (let line = 1; line <= 9; line++) {
    header.push(`B11001_${String(line).padStart(3, "0")}E`, `B11001_${String(line).padStart(3, "0")}M`);
    descriptive.push(`Estimate!!Synthetic line ${line}`, `Margin of Error!!Synthetic line ${line}`);
  }
  const data = [[...header, ""], [...descriptive, ""], ...GEOGRAPHIES.map(geo => [geo.geoId,
    geo.type === "zcta" ? "ZCTA5 07601" : geo.label, ...values.flatMap(v => [String(v), "2"]), ""])];
  const metadata = [["Column Name", "Label"], ...header.map((name, index) => [name, descriptive[index]])];
  const notes = "Table Title\n\n  Household Type (Including Living Alone)\nTable ID\n\n  ACSDT5Y2024.B11001\n" +
    "Year\n\n  2024\nDataset\n\n  ACS 5-Year Estimates Detailed Tables\n";
  return { data, metadata, notes };
}
function normalize(f = fixture()) {
  return normalizeTargetedAcsTable("B11001", csv(f.data), csv(f.metadata), bytes(f.notes));
}
function setCell(f: ReturnType<typeof fixture>, line: number, kind: "E" | "M", value: string) {
  const index = f.data[0].indexOf(`B11001_${String(line).padStart(3, "0")}${kind}`);
  f.data[2][index] = value;
}
check("CSV BOM, quotes, embedded comma/newline, CRLF and trailing empty field", () => {
  assert.deepEqual(parseTargetedCsv(bytes('\ufeff"a","b,c","d""e","x\ny",\r\n')),
    [["a", "b,c", 'd"e', "x\ny", ""]]);
  for (const input of ['"bad', 'abc"def', '"a"z', 'a\rb']) assert.throws(() => parseTargetedCsv(bytes(input)), invalid);
  assert.throws(() => parseTargetedCsv(Uint8Array.from([0xc3, 0x28])), invalid);
});
check("strict targeted schema, exact geography labels, independent household denominator", () => {
  const table = normalize();
  assert.equal(table.rows.length, 3);
  assert.equal(table.universe, "households");
  const zcta = table.rows.find(row => row.geographyId === "860Z200US07601")!;
  assert.equal(zcta.exportLabel, "ZCTA5 07601");
  assert.ok(zcta.estimateReconciliationComplete);
  const [alone] = deriveAcsTableIndicatorInputs("1600000US3428680", table);
  assert.equal(alone.id, "householder_living_alone");
  assert.equal(alone.estimate, 25);
  assert.equal(alone.share?.denominator, 100);
  assert.equal(alone.share?.percent, 25);
});
check("duplicate column, metadata label mismatch, wrong release and wrong geography rejected", () => {
  for (const alter of [
    (f: ReturnType<typeof fixture>) => { f.data[0][3] = f.data[0][2]; },
    (f: ReturnType<typeof fixture>) => { f.metadata[3][1] = "incorrect label"; },
    (f: ReturnType<typeof fixture>) => { f.notes = f.notes.replace("ACSDT5Y2024", "ACSDT5Y2023"); },
    (f: ReturnType<typeof fixture>) => { f.data[2][0] = "8600000US07601"; },
    (f: ReturnType<typeof fixture>) => { f.data[2][1] = "Wrong label"; },
    (f: ReturnType<typeof fixture>) => { f.data[2].pop(); },
    (f: ReturnType<typeof fixture>) => { f.data.pop(); },
    (f: ReturnType<typeof fixture>) => { f.data[2][0] = f.data[3][0]; }
  ]) { const f = fixture(); alter(f); assert.throws(() => normalize(f), invalid); }
});
check("parent/child inconsistency and invalid numeric tokens rejected", () => {
  for (const value of ["26", "-1", "NaN", "1.5", "999999999999999999999", "", "-666666666"]) {
    const f = fixture(); setCell(f, 8, "E", value); assert.throws(() => normalize(f), invalid);
  }
});
check("missing source estimate/MOE withholds, not zero; missing hierarchy does not masquerade as complete", () => {
  const f = fixture(); setCell(f, 8, "E", "N");
  const t = normalize(f), row = t.rows[0];
  assert.equal(row.cells[7].estimate, null); assert.equal(row.cells[7].estimateRaw, "N");
  assert.equal(row.estimateReconciliationComplete, false);
  const [indicator] = deriveAcsTableIndicatorInputs(row.geographyId, t);
  assert.equal(indicator.status, "unavailable"); assert.equal(indicator.estimate, null); assert.equal(indicator.share, null);
  const m = fixture(); setCell(m, 8, "M", "**"); const mt = normalize(m);
  assert.equal(mt.rows[0].cells[7].moeRaw, "**");
  assert.equal(deriveAcsTableIndicatorInputs(mt.rows[0].geographyId, mt)[0].status, "unavailable");
});
check("arbitrary controlled-estimate token and unknown MOE rejected", () => {
  for (const token of ["*****", "-1", "Unknown", "", "Infinity"]) {
    const f = fixture(); setCell(f, 1, "M", token); assert.throws(() => normalize(f), invalid);
  }
});
check("zero estimate retained with published uncertainty; independent zero denominator withheld", () => {
  const f = fixture(); setCell(f, 8, "E", "0"); setCell(f, 9, "E", "40");
  const t = normalize(f); const [v] = deriveAcsTableIndicatorInputs(t.rows[0].geographyId, t);
  assert.equal(v.status, "available"); assert.equal(v.estimate, 0); assert.equal(v.share?.percent, 0);
  const zero = fixture(); for (let i = 1; i <= 9; i++) setCell(zero, i, "E", "0");
  const z = normalize(zero); assert.equal(deriveAcsTableIndicatorInputs(z.rows[0].geographyId, z)[0].status, "unavailable");
});
check("statistical edge cases: RSS, ratio fallback, all-of-denominator, zero denominator and invalid inputs", () => {
  assert.equal(sumApproximateMoe([3, 4]), 5);
  const fallback = calculateSubsetShare(80, 100, 2, 10)!;
  assert.equal(fallback.method, "ratio_fallback_approximate"); near(fallback.moePercentagePoints, 8.2462);
  const all = calculateSubsetShare(100, 100, 2, 10)!;
  assert.equal(all.method, "subset_approximate"); assert.equal(all.moePercentagePoints, 2);
  assert.equal(calculateSubsetShare(0, 0, 2, 2), null);
  assert.equal(calculateSubsetShare(0, 100, 2, 10)?.moePercentagePoints, 2);
  assert.throws(() => calculateSubsetShare(101, 100, 1, 2), statisticalInvalid);
  assert.throws(() => calculateSubsetShare(1, 100, -1, 2), statisticalInvalid);
  assert.throws(() => calculateSubsetShare(1, 100, Number.NaN, 2), statisticalInvalid);
  assert.throws(() => sumApproximateMoe([]), statisticalInvalid);
});
check("approved candidate adapter rejects incomplete or fabricated member bytes", () => {
  assert.throws(() => buildApprovedAcsCandidates([]), invalid);
  const fake = APPROVED_ACS_ARCHIVES.flatMap(archive => archive.members.map(pin => ({ filename: pin.filename, bytes: bytes("fake") })));
  assert.throws(() => buildApprovedAcsCandidates(fake), invalid);
});

// 01J section 14.2, four-decimal review precision. Each geography has its own
// reference even where independently documented values happen to match.
// Actual archive bytes stay outside Git and are passed by a local harness.
type Golden = readonly [id: string, count: number, countMoe: number, share: number, shareMoe: number];
const CITY: readonly Golden[] = [
  ["age_0_17", 6782, 692.4962, 14.7252, 1.5035], ["age_18_34", 11488, 911.9655, 24.9430, 1.9800],
  ["age_35_64", 19472, 1305.5397, 42.2780, 2.8344], ["age_65_plus", 8315, 743.0996, 18.0537, 1.6134],
  ["households_with_under_18", 4220, 390, 20.8766, 1.8240], ["householder_living_alone", 8287, 863, 40.9963, 4.0868],
  ["income_under_35k", 4153, 608.0954, 20.5452, 2.9439], ["income_35k_to_74999", 4904, 680.3727, 24.2604, 3.2855],
  ["income_75k_plus", 11157, 863.9919, 55.1944, 3.9375]
];
const ZCTA_07601: readonly Golden[] = [
  ["age_0_17", 6782, 692.4962, 14.7252, 1.5035], ["age_18_34", 11488, 911.9655, 24.9430, 1.9800],
  ["age_35_64", 19472, 1305.5397, 42.2780, 2.8344], ["age_65_plus", 8315, 743.0996, 18.0537, 1.6134],
  ["households_with_under_18", 4220, 390, 20.8766, 1.8240], ["householder_living_alone", 8287, 863, 40.9963, 4.0868],
  ["income_under_35k", 4153, 608.0954, 20.5452, 2.9439], ["income_35k_to_74999", 4904, 680.3727, 24.2604, 3.2855],
  ["income_75k_plus", 11157, 863.9919, 55.1944, 3.9375]
];
const COUNTY: readonly Golden[] = [
  ["age_0_17", 201193, 2109.5459, 20.9072, 0.2192], ["age_18_34", 186859, 1511.6848, 19.4176, 0.1571],
  ["age_35_64", 399221, 3261.3782, 41.4854, 0.3389], ["age_65_plus", 175043, 2830.5155, 18.1898, 0.2941],
  ["households_with_under_18", 114074, 2053, 32.1220, 0.5701], ["householder_living_alone", 85043, 2333, 23.9472, 0.6530],
  ["income_under_35k", 46922, 1833.0450, 13.2127, 0.5147], ["income_35k_to_74999", 61860, 2023.9669, 17.4191, 0.5676],
  ["income_75k_plus", 246345, 3701.4820, 69.3681, 1.0215]
];
type GeographyGolden = Readonly<{
  indicators: readonly Golden[];
  population: number;
  populationMoe: number;
  populationMoeRaw: string;
  populationMoeKind: "controlled_estimate" | "published_numeric";
  households: number;
  householdsMoe: number;
}>;
const APPROVED_GOLDENS_BY_GEOGRAPHY: Readonly<Record<GeographyId, GeographyGolden>> = {
  "1600000US3428680": {
    indicators: CITY, population: 46057, populationMoe: 38, populationMoeRaw: "38",
    populationMoeKind: "published_numeric", households: 20214, householdsMoe: 609
  },
  "0500000US34003": {
    indicators: COUNTY, population: 962316, populationMoe: 0, populationMoeRaw: "*****",
    populationMoeKind: "controlled_estimate", households: 355127, householdsMoe: 1060
  },
  "860Z200US07601": {
    indicators: ZCTA_07601, population: 46057, populationMoe: 38, populationMoeRaw: "38",
    populationMoeKind: "published_numeric", households: 20214, householdsMoe: 609
  }
};

check("01J golden references are independently keyed for all three geographies", () => {
  const geographyIds = GEOGRAPHIES.map(geography => geography.geoId);
  assert.deepEqual(Object.keys(APPROVED_GOLDENS_BY_GEOGRAPHY).sort(), [...geographyIds].sort());
  assert.equal(geographyIds.reduce((total, id) => total + APPROVED_GOLDENS_BY_GEOGRAPHY[id].indicators.length, 0), 27);
  assert.notEqual(APPROVED_GOLDENS_BY_GEOGRAPHY["1600000US3428680"].indicators,
    APPROVED_GOLDENS_BY_GEOGRAPHY["860Z200US07601"].indicators);
});

const packet = process.env.HOPE_ACS_01R_MEMBER_PACKET;
if (packet) {
  check("actual approved package: 12 records / 564 raw measure cells / all 27 geography-specific proportions", () => {
    assert.ok(statSync(packet).size < 250000);
    const raw = JSON.parse(readFileSync(packet, "utf8")) as unknown;
    assert.ok(Array.isArray(raw)); assert.equal(raw.length, 12);
    const members: AcsMemberBytes[] = raw.map((m: unknown) => {
      assert.ok(m !== null && typeof m === "object" && !Array.isArray(m));
      const r = m as { filename?: unknown; base64?: unknown };
      assert.equal(Object.keys(r).length, 2); assert.equal(typeof r.filename, "string"); assert.equal(typeof r.base64, "string");
      const decoded = Buffer.from(r.base64 as string, "base64");
      assert.equal(decoded.toString("base64"), r.base64);
      return { filename: r.filename as string, bytes: decoded };
    });
    const actual = buildApprovedAcsCandidates(members);
    assert.equal(actual.tables.reduce((n, table) => n + table.rows.length, 0), 12);
    assert.equal(actual.tables.reduce((n, table) => n + table.rows.reduce((m, row) => m + row.cells.length * 2, 0), 0), 564);
    assert.equal(actual.candidates.length, 3);
    assert.equal(new Set(actual.candidates.map(c => c.snapshotKey)).size, 3);
    assert.deepEqual(actual.candidates.map(c => c.geography), GEOGRAPHIES);
    let proportions = 0;
    for (const candidate of actual.candidates) {
      assert.equal(candidate.status, "candidate"); assert.equal(candidate.publicationStatus, "not_published");
      assert.ok(Object.isFrozen(candidate)); assert.equal(candidate.indicators.length, 10);
      const reference = APPROVED_GOLDENS_BY_GEOGRAPHY[candidate.geography.geoId];
      const population = candidate.indicators.find(i => i.definition.id === "population")!;
      assert.equal(population.status, "available"); assert.equal(population.estimate, reference.population);
      assert.equal(population.countMoe?.value, reference.populationMoe);
      assert.equal(population.countMoe?.raw, reference.populationMoeRaw);
      assert.equal(population.countMoe?.kind, reference.populationMoeKind);
      assert.equal(population.share, null);
      for (const [id, count, countMoe, share, shareMoe] of reference.indicators) {
        const value = candidate.indicators.find(i => i.definition.id === id)!;
        assert.equal(value.status, "available"); assert.equal(value.estimate, count);
        near(value.countMoe!.value, countMoe); near(value.share!.percent, share); near(value.share!.moePercentagePoints, shareMoe);
        assert.equal(value.share!.method, "subset_approximate");
        assert.equal(value.share!.denominator, value.definition.unit === "people" ? reference.population : reference.households);
        assert.equal(value.share!.denominatorMoe.value,
          value.definition.unit === "people" ? reference.populationMoe : reference.householdsMoe);
        assert.equal(value.share!.interval.extendsBeyondNaturalBounds, false);
        proportions++;
      }
    }
    assert.equal(proportions, 27);
    const replay = buildApprovedAcsCandidates([...members].reverse());
    assert.deepEqual(replay.candidates.map(c => c.snapshotKey), actual.candidates.map(c => c.snapshotKey));
    const altered = Buffer.from(members[0].bytes); altered[0] ^= 1;
    assert.throws(() => buildApprovedAcsCandidates([{ filename: members[0].filename, bytes: altered }, ...members.slice(1)]), /member hash/);
    console.log("HOPE_ACS_01R_APPROVED_GOLDEN_PROPORTIONS=27/27");
    console.log("HOPE_ACS_01R_PACKAGE_CELL_COUNT=564");
  });
  console.log("HOPE_ACS_01R_ACTUAL_PACKAGE=PASS");
} else {
  console.log("HOPE_ACS_01R_ACTUAL_PACKAGE=NOT_RUN_LOCAL_PACKET_NOT_SUPPLIED");
}
console.log("HOPE_ACS_01R_ZCTA_07601_REFERENCE=DOCUMENTED_01J_14_1_14_2");
console.log(`HOPE_ACS_01R_CASES=${cases}`);
