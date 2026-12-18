import { createHash } from "node:crypto";
import { ACS_RELEASE, GEOGRAPHIES, findGeography, type GeographyId, type GeographyRef } from "./geography";

/** 01Q contract checks only. No archive reading, trust promotion, persistence,
 * statistical calculation engine, staff records, network or runtime wiring. */
export const TABLE_IDS = Object.freeze(["B01001", "B11005", "B11001", "B19001"] as const);
export type TableId = typeof TABLE_IDS[number];
type EvidenceKind = "synthetic_fixture" | "acs_archive_candidate";
type CandidateStatus = "synthetic_preview" | "candidate";
type RecordValue = Record<string, unknown>;

function invalid(field: string): never { throw new Error("INVALID_GEOGRAPHIC_CONTRACT: " + field); }
function record(value: unknown, field: string, keys: readonly string[]): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(field);
  const obj = value as RecordValue;
  if (Object.keys(obj).length !== keys.length ||
      keys.some(key => !Object.prototype.hasOwnProperty.call(obj, key))) return invalid(field);
  return obj;
}
function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) return invalid(field);
  return value;
}
function token(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(value)) return invalid(field);
  return value;
}
function reason(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() !== value || value.length === 0 || value.length > 240)
    return invalid(field);
  return value;
}
function sha256(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value)) return invalid(field);
  return value.toLowerCase();
}
function integer(value: unknown, field: string, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) return invalid(field);
  return value;
}
function nonnegative(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return invalid(field);
  return value;
}
function filename(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 200 ||
      !/^[A-Za-z0-9][A-Za-z0-9._() -]*$/.test(value) || value.includes("..")) return invalid(field);
  return value;
}
function date(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return invalid(field);
  const timestamp = Date.parse(value + "T00:00:00.000Z");
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString().slice(0, 10) !== value) return invalid(field);
  return value;
}
function exactSet<T extends string>(items: readonly T[], expected: readonly T[], field: string): void {
  if (items.length !== expected.length || new Set(items).size !== expected.length ||
      expected.some(item => !items.includes(item))) invalid(field);
}
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const MEMBER_KINDS = ["data", "column_metadata", "table_notes"] as const;
type MemberKind = typeof MEMBER_KINDS[number];
const MEMBER_SUFFIX: Readonly<Record<MemberKind, string>> = Object.freeze({
  data: "Data.csv", column_metadata: "Column-Metadata.csv", table_notes: "Table-Notes.txt"
});
type ArchiveMember = Readonly<{ kind: MemberKind; filename: string; sha256: string; byteLength: number }>;
type ArchiveCandidate = Readonly<{
  tableId: TableId; archiveName: string; archiveSha256: string; byteLength: number;
  sourceReference: string; members: readonly ArchiveMember[];
}>;
export type SourceManifestCandidate = Readonly<{
  schemaVersion: 1;
  packageId: string;
  evidenceKind: EvidenceKind;
  status: CandidateStatus;
  dataset: typeof ACS_RELEASE;
  retrievedDate: string;
  expectedGeoIds: readonly GeographyId[];
  archives: readonly ArchiveCandidate[];
}>;

/** Shapes and identities only; the listed hashes and dates have NOT been verified
 * against bytes. A caller cannot assert validation, acceptance or publication. */
export function parseSourceManifestCandidate(value: unknown): SourceManifestCandidate {
  const v = record(value, "manifest",
    ["schemaVersion", "packageId", "evidenceKind", "datasetId", "release",
      "periodStart", "periodEnd", "retrievedDate", "expectedGeoIds", "archives"]);
  if (v.schemaVersion !== 1 || v.datasetId !== ACS_RELEASE.datasetId || v.release !== ACS_RELEASE.release ||
      v.periodStart !== ACS_RELEASE.periodStart || v.periodEnd !== ACS_RELEASE.periodEnd) invalid("manifest.release");
  if (v.evidenceKind !== "synthetic_fixture" && v.evidenceKind !== "acs_archive_candidate") invalid("manifest.evidenceKind");
  const geoIds = list(v.expectedGeoIds, "manifest.expectedGeoIds").map(id => {
    const geo = findGeography(id); if (!geo) return invalid("manifest.geoId"); return geo.geoId;
  });
  exactSet(geoIds, GEOGRAPHIES.map(geo => geo.geoId), "manifest.expectedGeoIds");
  const archives = list(v.archives, "manifest.archives").map(raw => {
    const a = record(raw, "archive", ["tableId", "archiveName", "archiveSha256", "byteLength", "members"]);
    const tableId = TABLE_IDS.find(id => id === a.tableId);
    if (!tableId) return invalid("archive.tableId");
    const archiveName = filename(a.archiveName, "archive.archiveName");
    if (!archiveName.toLowerCase().endsWith(".zip")) return invalid("archive.archiveName");
    const members = list(a.members, "archive.members").map(rawMember => {
      const m = record(rawMember, "member", ["kind", "filename", "sha256", "byteLength"]);
      const kind = MEMBER_KINDS.find(item => item === m.kind);
      if (!kind) return invalid("member.kind");
      const memberName = filename(m.filename, "member.filename");
      if (memberName !== "ACSDT5Y2024." + tableId + "-" + MEMBER_SUFFIX[kind]) return invalid("member.filename");
      return { kind, filename: memberName, sha256: sha256(m.sha256, "member.sha256"),
        byteLength: integer(m.byteLength, "member.byteLength", 1) };
    });
    exactSet(members.map(m => m.kind), MEMBER_KINDS, "archive.members");
    return { tableId, archiveName, archiveSha256: sha256(a.archiveSha256, "archive.sha256"),
      byteLength: integer(a.byteLength, "archive.byteLength", 1),
      sourceReference: "https://data.census.gov/table/ACSDT5Y2024." + tableId,
      members: MEMBER_KINDS.map(kind => members.find(m => m.kind === kind)!) };
  });
  exactSet(archives.map(a => a.tableId), TABLE_IDS, "manifest.archives");
  if (new Set(archives.map(a => a.archiveName.toLowerCase())).size !== archives.length ||
      new Set(archives.map(a => a.archiveSha256)).size !== archives.length) invalid("manifest.duplicateArchive");
  const retrievedDate = date(v.retrievedDate, "manifest.retrievedDate");
  if (retrievedDate < ACS_RELEASE.periodEnd) invalid("manifest.retrievedDate");
  return deepFreeze({
    schemaVersion: 1 as const, packageId: token(v.packageId, "manifest.packageId"),
    evidenceKind: v.evidenceKind,
    status: v.evidenceKind === "synthetic_fixture" ? "synthetic_preview" as const : "candidate" as const,
    dataset: ACS_RELEASE, retrievedDate,
    expectedGeoIds: GEOGRAPHIES.map(geo => geo.geoId),
    archives: TABLE_IDS.map(id => archives.find(a => a.tableId === id)!)
  });
}

type Unit = "people" | "households";
type IndicatorDefinition = Readonly<{
  id: string; tableId: TableId; lines: readonly number[]; denominatorLine: 1 | null;
  unit: Unit; label: string; aggregation: "direct" | "sum";
}>;
function range(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}
const definitions = [
  { id: "population", tableId: "B01001", lines: [1], denominatorLine: null, unit: "people",
    label: "Total population", aggregation: "direct" },
  { id: "age_0_17", tableId: "B01001", lines: [...range(3,6), ...range(27,30)], denominatorLine: 1,
    unit: "people", label: "Residents ages 0–17", aggregation: "sum" },
  { id: "age_18_34", tableId: "B01001", lines: [...range(7,12), ...range(31,36)], denominatorLine: 1,
    unit: "people", label: "Residents ages 18–34", aggregation: "sum" },
  { id: "age_35_64", tableId: "B01001", lines: [...range(13,19), ...range(37,43)], denominatorLine: 1,
    unit: "people", label: "Residents ages 35–64", aggregation: "sum" },
  { id: "age_65_plus", tableId: "B01001", lines: [...range(20,25), ...range(44,49)], denominatorLine: 1,
    unit: "people", label: "Residents ages 65 and older", aggregation: "sum" },
  { id: "households_with_under_18", tableId: "B11005", lines: [2], denominatorLine: 1,
    unit: "households", label: "Households with people under 18", aggregation: "direct" },
  { id: "householder_living_alone", tableId: "B11001", lines: [8], denominatorLine: 1,
    unit: "households", label: "Householder living alone", aggregation: "direct" },
  { id: "income_under_35k", tableId: "B19001", lines: range(2,7), denominatorLine: 1,
    unit: "households", label: "Household income under $35,000 (2024 inflation-adjusted USD)", aggregation: "sum" },
  { id: "income_35k_to_74999", tableId: "B19001", lines: range(8,12), denominatorLine: 1,
    unit: "households", label: "Household income $35,000–$74,999 (2024 inflation-adjusted USD)", aggregation: "sum" },
  { id: "income_75k_plus", tableId: "B19001", lines: range(13,17), denominatorLine: 1,
    unit: "households", label: "Household income $75,000 or more (2024 inflation-adjusted USD)", aggregation: "sum" }
] as const satisfies readonly IndicatorDefinition[];
export const INDICATOR_DEFINITIONS = deepFreeze(definitions);
export type IndicatorId = typeof definitions[number]["id"];
export const DEFINITION_REVISION = "01Q-candidate-v1";
export const METHODOLOGY_REVISION = "01H-01J-candidate-v1";

type DirectMoe = Readonly<{ kind: "published_numeric" | "controlled_estimate"; value: number; raw: string }>;
type CountMoe = DirectMoe | Readonly<{ kind: "derived_approximate"; value: number; raw: null }>;
type Share = Readonly<{
  numerator: number; denominator: number; denominatorMoe: DirectMoe; percent: number;
  moePercentagePoints: number; method: "subset_approximate" | "ratio_fallback_approximate";
  /** Raw symmetric approximate interval, not a new statistical method or a clipped display range. */
  interval: Readonly<{ lowerPercent: number; upperPercent: number; extendsBeyondNaturalBounds: boolean }>;
}>;
type IndicatorCandidate = Readonly<{
  definition: IndicatorDefinition;
  confidenceLevel: 90;
}> & (
  Readonly<{ status: "available"; estimate: number; countMoe: CountMoe; share: Share | null; reason: null }> |
  Readonly<{ status: "unavailable" | "deferred"; estimate: null; countMoe: null; share: null; reason: string }>
);
export type GeographicSnapshotCandidate = Readonly<{
  /** Stable provenance/version identity; multiple different candidates may share it. */
  sourceVersionKey: string;
  /** Content-sensitive identity of the complete canonical candidate. Not an approval or authenticity proof. */
  snapshotKey: string; status: CandidateStatus; manifest: SourceManifestCandidate;
  geography: GeographyRef; definitionRevision: typeof DEFINITION_REVISION;
  methodologyRevision: typeof METHODOLOGY_REVISION;
  indicators: readonly IndicatorCandidate[];
  /** Candidate only: no source validation, statistical acceptance or live availability asserted. */
  publicationStatus: "not_published";
}>;

function directMoe(raw: unknown): DirectMoe {
  const v = record(raw, "moe", ["kind", "value", "raw"]);
  const value = nonnegative(v.value, "moe.value");
  if (v.kind === "controlled_estimate" && v.raw === "*****" && value === 0) {
    // Preserves the source claim only. Later adapter must verify Census metadata.
    return { kind: "controlled_estimate", value, raw: "*****" };
  }
  if (v.kind === "published_numeric" && typeof v.raw === "string" && /^\d+$/.test(v.raw) &&
      Number.isSafeInteger(value) && Number(v.raw) === value) return { kind: "published_numeric", value, raw: v.raw };
  return invalid("moe.direct");
}
function countMoe(raw: unknown, aggregation: IndicatorDefinition["aggregation"]): CountMoe {
  if (aggregation === "direct") return directMoe(raw);
  const v = record(raw, "moe", ["kind", "value", "raw"]);
  if (v.kind !== "derived_approximate" || v.raw !== null) return invalid("moe.derived");
  return { kind: "derived_approximate", value: nonnegative(v.value, "moe.value"), raw: null };
}
function candidateShare(raw: unknown, numerator: number): Share {
  const v = record(raw, "share", ["denominator", "denominatorMoe", "percent", "moePercentagePoints", "method"]);
  const denominator = integer(v.denominator, "share.denominator", 1);
  const percent = nonnegative(v.percent, "share.percent");
  const moePercentagePoints = nonnegative(v.moePercentagePoints, "share.moePercentagePoints");
  // The point estimate must be a valid proportion. A finite approximate interval
  // may cross its natural bounds; preserve it without clipping or declaring acceptance.
  if (numerator > denominator || percent > 100 || Math.abs(percent - 100 * numerator / denominator) > 1e-9)
    return invalid("share.bounds");
  const lowerPercent = percent - moePercentagePoints;
  const upperPercent = percent + moePercentagePoints;
  if (!Number.isFinite(lowerPercent) || !Number.isFinite(upperPercent)) return invalid("share.interval");
  if (v.method !== "subset_approximate" && v.method !== "ratio_fallback_approximate") return invalid("share.method");
  return { numerator, denominator, denominatorMoe: directMoe(v.denominatorMoe), percent,
    moePercentagePoints, method: v.method,
    interval: { lowerPercent, upperPercent, extendsBeyondNaturalBounds: lowerPercent < 0 || upperPercent > 100 } };
}

function parseIndicator(raw: unknown): IndicatorCandidate {
  const v = record(raw, "indicator", ["id", "status", "estimate", "countMoe", "share", "reason"]);
  const definition = INDICATOR_DEFINITIONS.find(d => d.id === v.id);
  if (!definition) return invalid("indicator.id");
  if (v.status === "unavailable" || v.status === "deferred") {
    if (v.estimate !== null || v.countMoe !== null || v.share !== null) return invalid("indicator.unavailable");
    return { definition, confidenceLevel: 90, status: v.status, estimate: null, countMoe: null,
      share: null, reason: reason(v.reason, "indicator.reason") };
  }
  if (v.status !== "available" || v.reason !== null) return invalid("indicator.status");
  const estimate = integer(v.estimate, "indicator.estimate");
  let share: Share | null;
  if (definition.denominatorLine === null) {
    if (v.share !== null) return invalid("indicator.populationShare");
    share = null;
  } else {
    share = candidateShare(v.share, estimate);
  }
  return { definition, confidenceLevel: 90, status: "available", estimate,
    countMoe: countMoe(v.countMoe, definition.aggregation), share, reason: null };
}

/** Deliberately no accepted/verified/live state or approval function in 01Q.
 * Identity is deterministic; source trust is not inferred from metadata. */
export function createGeographicSnapshotCandidate(manifestInput: unknown, input: unknown): GeographicSnapshotCandidate {
  const manifest = parseSourceManifestCandidate(manifestInput);
  const v = record(input, "snapshot", ["geoId", "indicators"]);
  const geography = findGeography(v.geoId);
  if (!geography || !manifest.expectedGeoIds.includes(geography.geoId)) return invalid("snapshot.geoId");
  const indicators = list(v.indicators, "snapshot.indicators").map(parseIndicator);
  const ids = indicators.map(item => item.definition.id);
  exactSet(ids, INDICATOR_DEFINITIONS.map(item => item.id), "snapshot.indicators");
  const sourceVersionKey = JSON.stringify([
    ACS_RELEASE.datasetId, ACS_RELEASE.release, ACS_RELEASE.periodStart, ACS_RELEASE.periodEnd,
    geography.geoId, geography.type, geography.boundaryVintage, manifest.packageId, manifest.evidenceKind,
    manifest.retrievedDate, manifest.archives.map(a => [a.tableId, a.archiveName, a.archiveSha256, a.byteLength,
      a.members.map(m => [m.kind, m.filename, m.sha256, m.byteLength])]),
    DEFINITION_REVISION, METHODOLOGY_REVISION
  ]);
  // All objects are built by the strict parser and indicators have fixed order.
  // Hash normalized contents, including uncertainty, statuses, reasons, units,
  // definitions and provenance, rather than caller ordering or metadata alone.
  const canonicalIndicators = INDICATOR_DEFINITIONS.map(d => indicators.find(item => item.definition.id === d.id)!);
  const snapshotKey = "sha256:" + createHash("sha256").update(JSON.stringify([
    "geographic-snapshot-candidate-v2", sourceVersionKey, canonicalIndicators
  ]), "utf8").digest("hex");
  return deepFreeze({
    sourceVersionKey, snapshotKey, status: manifest.status, manifest, geography,
    definitionRevision: DEFINITION_REVISION, methodologyRevision: METHODOLOGY_REVISION,
    indicators: canonicalIndicators,
    publicationStatus: "not_published" as const
  });
}
