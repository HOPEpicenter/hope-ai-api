/** Disconnected geographic Community Intelligence scope. No I/O. */
export const ACS_RELEASE = Object.freeze({
  datasetId: "ACS5_DETAILED_TABLES",
  release: 2024,
  periodStart: "2020-01-01",
  periodEnd: "2024-12-31"
} as const);

export const GEOGRAPHIES = Object.freeze([
  Object.freeze({ geoId: "1600000US3428680", type: "place", summaryLevel: "160",
    label: "Hackensack city, New Jersey", boundaryVintage: "2024-01-01" } as const),
  Object.freeze({ geoId: "0500000US34003", type: "county", summaryLevel: "050",
    label: "Bergen County, New Jersey", boundaryVintage: "2024-01-01" } as const),
  Object.freeze({ geoId: "860Z200US07601", type: "zcta", summaryLevel: "860",
    label: "ZCTA 07601", boundaryVintage: "2020" } as const)
] as const);

export type GeographyRef = typeof GEOGRAPHIES[number];
export type GeographyId = GeographyRef["geoId"];

/** Resolve exact exported identifiers only. No guessed prefix, ZIP coercion,
 * name search, nearest-area fallback or geographical equivalence inference. */
export function findGeography(geoId: unknown): GeographyRef | null {
  if (typeof geoId !== "string") return null;
  return GEOGRAPHIES.find(item => item.geoId === geoId) ?? null;
}
