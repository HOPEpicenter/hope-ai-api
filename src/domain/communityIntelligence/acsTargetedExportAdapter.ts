import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import { ACS_RELEASE, GEOGRAPHIES, findGeography, type GeographyId } from "./geography";
import { INDICATOR_DEFINITIONS, TABLE_IDS, createGeographicSnapshotCandidate,
  type TableId, type GeographicSnapshotCandidate } from "./contracts";
import { APPROVED_ACS_ARCHIVES, APPROVED_ACS_PACKAGE_ID, APPROVED_ACS_RETRIEVED_DATE } from "./acsApprovedPackage";
import { calculateSubsetShare, sumApproximateMoe, type ApproximateShare } from "./acsStatistics";

/** This is only the four-table targeted-export adapter. The expected member
 * digests are independently fixed from the previously approved original ZIPs.
 * No network, ZIP parser, filesystem, activation, or acceptance state. */
type DirectMoe = Readonly<{ kind: "published_numeric" | "controlled_estimate"; value: number; raw: string }>;
type Universe = "total_population" | "households";
export type SourceCell = Readonly<{
  tableId: TableId; geographyId: GeographyId; universe: Universe; line: number;
  estimateField: string; moeField: string; estimateLabel: string; moeLabel: string;
  estimateRaw: string; moeRaw: string; estimate: number | null; moe: DirectMoe | null;
  estimateUnavailable: string | null; moeUnavailable: string | null;
}>;
export type NormalizedRow = Readonly<{
  geographyId: GeographyId; exportLabel: string; cells: readonly SourceCell[];
  estimateReconciliationComplete: boolean;
}>;
export type NormalizedTable = Readonly<{
  tableId: TableId; universe: Universe; rows: readonly NormalizedRow[];
}>;
export type AcsMemberBytes = Readonly<{ filename: string; bytes: Uint8Array }>;
type CandidateBundle = Readonly<{
  tables: readonly NormalizedTable[];
  candidates: readonly GeographicSnapshotCandidate[];
}>;

const range = (start: number, end: number): number[] => Array.from({ length: end - start + 1 }, (_, i) => start + i);
const TABLE_SPEC: Readonly<Record<TableId, Readonly<{
  lines: number; title: string; universe: Universe; groups: readonly (readonly number[])[];
}>>> = Object.freeze({
  B01001: { lines: 49, title: "Sex by Age", universe: "total_population", groups: [
    [1, 2, 26], [2, ...range(3, 25)], [26, ...range(27, 49)]
  ] },
  B11005: { lines: 19, title: "Households by Presence of People Under 18 Years by Household Type", universe: "households", groups: [
    [1, 2, 11], [2, 3, 8], [3, 4, 5], [5, 6, 7], [8, 9, 10],
    [11, 12, 17], [12, 13, 14], [14, 15, 16], [17, 18, 19]
  ] },
  B11001: { lines: 9, title: "Household Type (Including Living Alone)", universe: "households", groups: [
    [1, 2, 7], [2, 3, 4], [4, 5, 6], [7, 8, 9]
  ] },
  B19001: { lines: 17, title: "Household Income in the Past 12 Months (in 2024 Inflation-Adjusted Dollars)",
    universe: "households", groups: [[1, ...range(2, 17)]] }
});
const EXPORT_LABELS: Readonly<Record<GeographyId, string>> = Object.freeze({
  "1600000US3428680": "Hackensack city, New Jersey",
  "0500000US34003": "Bergen County, New Jersey",
  "860Z200US07601": "ZCTA5 07601"
});
const MAX_MEMBER_BYTES = 65536;
const CONTROLLED_NOTES = "A margin of error is not appropriate because the corresponding estimate is controlled to an independent population or housing estimate.";

function reject(reason: string): never { throw new Error("INVALID_ACS_TARGETED_EXPORT: " + reason); }
function decode(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_MEMBER_BYTES)
    return reject("member size/type");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return reject("invalid UTF-8"); }
}

/** Bounded CSV state machine: quoted commas, escaped quotes, embedded LF/CRLF,
 * leading UTF-8 BOM, and the target export's trailing empty data field. */
export function parseTargetedCsv(bytes: Uint8Array): readonly (readonly string[])[] {
  const text = decode(bytes);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let state: "start" | "unquoted" | "quoted" | "after_quote" = "start";
  function endField(): void { row.push(field); field = ""; state = "start"; }
  function endRow(): void { endField(); rows.push(row); row = []; }
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (state === "quoted") {
      if (char === '"') state = "after_quote";
      else field += char;
    } else if (state === "after_quote" && char === '"') {
      field += '"'; state = "quoted";
    } else if (char === ",") {
      endField();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r") { if (text[i + 1] !== "\n") reject("bare CR"); i++; }
      endRow();
    } else if (state === "after_quote") {
      reject("characters after close quote");
    } else if (char === '"') {
      if (state !== "start") reject("quote within unquoted field");
      state = "quoted";
    } else {
      field += char; state = "unquoted";
    }
  }
  if (state === "quoted") reject("unterminated quote");
  if (row.length || field.length || state !== "start") endRow();
  if (!rows.length) reject("empty CSV");
  return Object.freeze(rows.map(r => Object.freeze(r)));
}

function sourceField(table: TableId, line: number, kind: "E" | "M"): string {
  return `${table}_${String(line).padStart(3, "0")}${kind}`;
}
function exactSet(actual: readonly string[], expected: readonly string[], reason: string): void {
  if (actual.length !== expected.length || new Set(actual).size !== expected.length ||
      expected.some(value => !actual.includes(value))) reject(reason);
}
function numeric(raw: string): number | null {
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) reject("unsafe integer");
  return value;
}
function unavailable(raw: string, isMoe: boolean): string | null {
  if (raw === "-" || raw === "N" || raw === "(X)" || raw === " (X)") return raw;
  if (isMoe && (raw === "**" || raw === "***")) return raw;
  return null;
}
function sumCounts(values: readonly number[]): number {
  let result = 0;
  for (const value of values) {
    result += value;
    if (!Number.isSafeInteger(result)) reject("unsafe count sum");
  }
  return result;
}
function reconcile(cells: readonly SourceCell[], groups: readonly (readonly number[])[]): boolean {
  let complete = true;
  for (const group of groups) {
    const parent = cells[group[0] - 1].estimate;
    const children = group.slice(1).map(line => cells[line - 1].estimate);
    if (parent === null || children.some(child => child === null)) { complete = false; continue; }
    if (sumCounts(children as number[]) !== parent) reject("parent/child total mismatch");
  }
  return complete;
}

/** Structural and semantic normalization only. Calling this with arbitrary or
 * synthetic bytes DOES NOT establish their provenance or create a candidate. */
export function normalizeTargetedAcsTable(tableId: TableId, dataBytes: Uint8Array,
  metadataBytes: Uint8Array, notesBytes: Uint8Array): NormalizedTable {
  if (!TABLE_IDS.includes(tableId)) return reject("unsupported table");
  const spec = TABLE_SPEC[tableId];
  const notes = decode(notesBytes).replace(/\r\n/g, "\n");
  if (!notes.includes(`Table ID\n\n  ACSDT5Y2024.${tableId}\n`) ||
      !notes.includes(`Table Title\n\n  ${spec.title}\n`) ||
      !notes.includes("Year\n\n  2024\n") ||
      !notes.includes("Dataset\n\n  ACS 5-Year Estimates Detailed Tables\n")) reject("table notes identity");
  const controlledDocumented = notes.includes(CONTROLLED_NOTES) &&
    notes.includes("the margin of error may be treated as zero");

  const data = parseTargetedCsv(dataBytes);
  const meta = parseTargetedCsv(metadataBytes);
  const fields = ["GEO_ID", "NAME", ...range(1, spec.lines).flatMap(i => [sourceField(tableId, i, "E"), sourceField(tableId, i, "M")])];
  if (data.length !== GEOGRAPHIES.length + 2 || data.some(row => row.length !== fields.length + 1 || row[row.length - 1] !== ""))
    return reject("data row shape/trailing field");
  const header = data[0].slice(0, -1);
  exactSet(header, fields, "data columns");
  const index = new Map(header.map((key, i) => [key, i]));
  const read = (row: readonly string[], field: string): string => row[index.get(field)!];
  if (meta.length !== fields.length + 1 || meta.some(row => row.length !== 2) ||
    meta[0][0] !== "Column Name" || meta[0][1] !== "Label") return reject("metadata shape");
  exactSet(meta.slice(1).map(row => row[0]), fields, "metadata columns");
  const labels = new Map(meta.slice(1).map(row => [row[0], row[1]]));
  if (labels.get("GEO_ID") !== "Geography" || labels.get("NAME") !== "Geographic Area Name")
    reject("geography metadata labels");
  for (const field of fields) {
    if (!labels.get(field) || read(data[1], field) !== labels.get(field)) reject("descriptive/metadata label mismatch");
  }
  for (const line of range(1, spec.lines)) {
    const e = labels.get(sourceField(tableId, line, "E"))!;
    const m = labels.get(sourceField(tableId, line, "M"))!;
    if (!e.startsWith("Estimate!!") || m !== "Margin of Error!!" + e.slice("Estimate!!".length))
      reject("estimate/MOE metadata pairing");
  }
  exactSet(data.slice(2).map(row => read(row, "GEO_ID")), GEOGRAPHIES.map(g => g.geoId), "geography coverage");

  const rows = data.slice(2).map(row => {
    const geo = findGeography(read(row, "GEO_ID"));
    if (!geo) return reject("geoId");
    const exportLabel = read(row, "NAME");
    if (exportLabel !== EXPORT_LABELS[geo.geoId]) reject("exported geography label");
    const cells = range(1, spec.lines).map(line => {
      const estimateField = sourceField(tableId, line, "E"), moeField = sourceField(tableId, line, "M");
      const estimateRaw = read(row, estimateField), moeRaw = read(row, moeField);
      const estimate = numeric(estimateRaw);
      const estimateUnavailable = estimate === null ? unavailable(estimateRaw, false) : null;
      if (estimate === null && estimateUnavailable === null) reject("unknown estimate token");
      let moe: DirectMoe | null = null;
      let moeUnavailable: string | null = null;
      if (moeRaw === "*****") {
        if (!controlledDocumented || tableId !== "B01001" || geo.geoId !== "0500000US34003" ||
            line !== 1 || estimate === null) reject("unverified controlled estimate condition");
        moe = Object.freeze({ kind: "controlled_estimate", value: 0, raw: moeRaw });
      } else {
        const value = numeric(moeRaw);
        if (value !== null) moe = Object.freeze({ kind: "published_numeric", value, raw: moeRaw });
        else {
          moeUnavailable = unavailable(moeRaw, true);
          if (moeUnavailable === null) reject("unknown MOE token");
        }
      }
      return Object.freeze({ tableId, geographyId: geo.geoId, universe: spec.universe, line,
        estimateField, moeField, estimateLabel: labels.get(estimateField)!, moeLabel: labels.get(moeField)!,
        estimateRaw, moeRaw, estimate, moe, estimateUnavailable, moeUnavailable });
    });
    return Object.freeze({ geographyId: geo.geoId, exportLabel, cells: Object.freeze(cells),
      estimateReconciliationComplete: reconcile(cells, spec.groups) });
  });
  return Object.freeze({ tableId, universe: spec.universe,
    rows: Object.freeze(GEOGRAPHIES.map(geo => rows.find(row => row.geographyId === geo.geoId)!)) });
}

/** Pure projection of one normalized table; never an acceptance or candidate
 * factory. Exposed separately so synthetic missing-data cases can be tested. */
export function deriveAcsTableIndicatorInputs(geoId: GeographyId, table: NormalizedTable) {
  const row = table.rows.find(r => r.geographyId === geoId);
  if (!row) return reject("indicator geography absent");
  return INDICATOR_DEFINITIONS.filter(definition => definition.tableId === table.tableId).map(definition => {
    const hidden = (reason: string) => ({ id: definition.id, status: "unavailable", estimate: null,
      countMoe: null, share: null, reason });
    if (!row.estimateReconciliationComplete) return hidden("Source table estimate reconciliation incomplete.");
    const cells = definition.lines.map(line => row.cells[line - 1]);
    if (cells.some(cell => cell.estimate === null || cell.moe === null)) return hidden("Source numerator or MOE unavailable.");
    const estimate = sumCounts(cells.map(cell => cell.estimate!));
    const countMoe = definition.aggregation === "direct" ? cells[0].moe! : {
      kind: "derived_approximate", value: sumApproximateMoe(cells.map(cell => cell.moe!.value)), raw: null
    };
    let share: (ApproximateShare & { denominator: number; denominatorMoe: DirectMoe }) | null = null;
    if (definition.denominatorLine !== null) {
      const cell = row.cells[definition.denominatorLine - 1];
      if (cell.estimate === null || cell.moe === null) return hidden("Source denominator or MOE unavailable.");
      const calculated = calculateSubsetShare(estimate, cell.estimate, countMoe.value, cell.moe.value);
      if (!calculated) return hidden("Source denominator is zero.");
      share = { denominator: cell.estimate, denominatorMoe: cell.moe, ...calculated };
    }
    return { id: definition.id, status: "available", estimate, countMoe, share, reason: null };
  });
}

/** Independently pin the member bytes (not a caller-supplied 'verified' flag).
 * The local archive harness additionally verifies each original ZIP's identity
 * before reading these members; the core never trusts a supplied archive hash.
 * This output remains an unaccepted, non-published candidate only. */
export function buildApprovedAcsCandidates(members: readonly AcsMemberBytes[]): CandidateBundle {
  const allPins: readonly Readonly<{ filename: string; sha256: string; byteLength: number }>[] =
    APPROVED_ACS_ARCHIVES.flatMap<Readonly<{ filename: string; sha256: string; byteLength: number }>>(archive => [...archive.members]);
  if (!Array.isArray(members) || members.length !== allPins.length) return reject("member count");
  if (members.some(m => !m || typeof m.filename !== "string" || !(m.bytes instanceof Uint8Array)))
    return reject("member shape");
  exactSet(members.map(m => m.filename), allPins.map(pin => pin.filename), "member names");
  const checked = new Map<string, Uint8Array>();
  for (const pin of allPins) {
    const bytes = members.find(m => m.filename === pin.filename)!.bytes;
    if (bytes.byteLength !== pin.byteLength) reject("member byte length");
    // Copy once, then hash and parse the same private bytes.
    const privateBytes = Buffer.from(bytes);
    if (createHash("sha256").update(privateBytes).digest("hex") !== pin.sha256) reject("member hash");
    checked.set(pin.filename, privateBytes);
  }
  const tables = APPROVED_ACS_ARCHIVES.map(archive => {
    const get = (kind: "data" | "column_metadata" | "table_notes") =>
      checked.get(archive.members.find(member => member.kind === kind)!.filename)!;
    return normalizeTargetedAcsTable(archive.tableId, get("data"), get("column_metadata"), get("table_notes"));
  });
  const manifest = { schemaVersion: 1, packageId: APPROVED_ACS_PACKAGE_ID, evidenceKind: "acs_archive_candidate",
    ...ACS_RELEASE, retrievedDate: APPROVED_ACS_RETRIEVED_DATE,
    expectedGeoIds: GEOGRAPHIES.map(geo => geo.geoId), archives: APPROVED_ACS_ARCHIVES };
  const candidates = GEOGRAPHIES.map(geo => createGeographicSnapshotCandidate(manifest, {
    geoId: geo.geoId, indicators: tables.flatMap(table => deriveAcsTableIndicatorInputs(geo.geoId, table))
  }));
  return Object.freeze({ tables: Object.freeze(tables), candidates: Object.freeze(candidates) });
}
