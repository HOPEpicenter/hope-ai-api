import { createGeographicSnapshotCandidate, INDICATOR_DEFINITIONS, TABLE_IDS } from "../../src/domain/communityIntelligence/contracts";
import { ACS_RELEASE, GEOGRAPHIES, type GeographyId } from "../../src/domain/communityIntelligence/geography";
// Fictional fixtures only. The archive-claim variant proves that the
// synthetic review contract cannot accept a real or purported ACS package.
export function fixture(geoId: GeographyId, population = 100, packageId = "fictional-01U-package",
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
