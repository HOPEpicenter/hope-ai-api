import type { GeographicSnapshotCandidate } from "./contracts";
import { findGeography, type GeographyId, type GeographyRef } from "./geography";
import { canonicalGeographicSnapshot } from "./snapshotPersistence";

type Reference = Readonly<{
  geoId: GeographyId; snapshotKey: string; sourceVersionKey: string;
}>;
type Operation = "select" | "rollback";
type HistoryEntry = Readonly<{
  revision: number; operation: Operation; previousSnapshotKey: string | null;
  target: Reference; simulatedReviewReference: string;
}>;
export type SyntheticVersionSelectionState = Readonly<{
  kind: "synthetic_selection_simulation";
  geography: GeographyRef;
  revision: number;
  simulatedSelection: Reference | null;
  history: readonly HistoryEntry[];
  actualAcceptance: "not_authorized";
  publicationStatus: "not_published";
}>;
export type SyntheticVersionSelectionCommand = Readonly<{
  operation: Operation;
  expectedRevision: number;
  targetSnapshotKey: string;
  simulatedReviewReference: string;
}>;
type RejectionReason = "INVALID_COMMAND" | "STALE_REVISION" | "INVALID_CANDIDATE" |
  "NOT_SYNTHETIC" | "GEOGRAPHY_MISMATCH" | "TARGET_MISMATCH" |
  "REVIEW_REFERENCE_REUSED" | "ROLLBACK_REQUIRED" | "ROLLBACK_TARGET_NOT_PREVIOUSLY_SELECTED" |
  "REVISION_LIMIT";
export type SyntheticVersionSelectionResult =
  Readonly<{ outcome: "simulated_change" | "unchanged"; state: SyntheticVersionSelectionState }> |
  Readonly<{ outcome: "rejected"; reason: RejectionReason; state: SyntheticVersionSelectionState }>;

function command(value: unknown): SyntheticVersionSelectionCommand | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const keys = ["operation", "expectedRevision", "targetSnapshotKey", "simulatedReviewReference"];
  if (Object.keys(v).length !== keys.length || keys.some(k => !Object.prototype.hasOwnProperty.call(v, k)) ||
      (v.operation !== "select" && v.operation !== "rollback") ||
      typeof v.expectedRevision !== "number" || !Number.isSafeInteger(v.expectedRevision) || v.expectedRevision < 0 ||
      typeof v.targetSnapshotKey !== "string" || !/^sha256:[a-f0-9]{64}$/.test(v.targetSnapshotKey) ||
      typeof v.simulatedReviewReference !== "string" ||
      !/^synthetic-review-[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(v.simulatedReviewReference)) return null;
  return Object.freeze({ operation: v.operation, expectedRevision: v.expectedRevision,
    targetSnapshotKey: v.targetSnapshotKey, simulatedReviewReference: v.simulatedReviewReference });
}

/** Local, in-memory simulation ONLY. It models revision comparison and an
 * append-only hypothetical selection history; it cannot select a real ACS
 * candidate, authorize a person, accept a source, publish data, or write an
 * active pointer. A simulated review reference is NOT evidence of approval.
 * No storage/HTTP/configuration/clock dependencies. Not an atomic storage CAS. */
export function createSyntheticVersionSelectionSimulator(geoId: unknown) {
  const resolvedGeography = findGeography(geoId);
  if (!resolvedGeography) throw new Error("INVALID_SYNTHETIC_SELECTION_GEOGRAPHY");
  const geography: GeographyRef = resolvedGeography;
  let state: SyntheticVersionSelectionState = Object.freeze({
    kind: "synthetic_selection_simulation", geography, revision: 0,
    simulatedSelection: null, history: Object.freeze([]),
    actualAcceptance: "not_authorized", publicationStatus: "not_published"
  });
  const reject = (reason: RejectionReason): SyntheticVersionSelectionResult =>
    Object.freeze({ outcome: "rejected", reason, state });

  function simulate(rawCommand: unknown, rawCandidate: unknown): SyntheticVersionSelectionResult {
    const request = command(rawCommand);
    if (!request) return reject("INVALID_COMMAND");
    if (request.expectedRevision !== state.revision) return reject("STALE_REVISION");

    let candidate: GeographicSnapshotCandidate;
    try { candidate = canonicalGeographicSnapshot(rawCandidate); }
    catch { return reject("INVALID_CANDIDATE"); }
    if (candidate.status !== "synthetic_preview" || candidate.manifest.evidenceKind !== "synthetic_fixture") {
      return reject("NOT_SYNTHETIC");
    }
    if (candidate.geography.geoId !== geography.geoId) return reject("GEOGRAPHY_MISMATCH");
    if (candidate.snapshotKey !== request.targetSnapshotKey) return reject("TARGET_MISMATCH");
    if (state.history.some(entry => entry.simulatedReviewReference === request.simulatedReviewReference)) {
      return reject("REVIEW_REFERENCE_REUSED");
    }
    if (state.simulatedSelection?.snapshotKey === candidate.snapshotKey) {
      return Object.freeze({ outcome: "unchanged", state });
    }

    const previous = state.history.find(entry => entry.target.snapshotKey === candidate.snapshotKey);
    if (request.operation === "rollback") {
      if (!previous || previous.target.sourceVersionKey !== candidate.sourceVersionKey ||
          previous.target.geoId !== geography.geoId) return reject("ROLLBACK_TARGET_NOT_PREVIOUSLY_SELECTED");
    } else if (previous) {
      // Returning to a historical version must be an explicit rollback.
      return reject("ROLLBACK_REQUIRED");
    }
    if (state.revision >= Number.MAX_SAFE_INTEGER) return reject("REVISION_LIMIT");

    const target: Reference = Object.freeze({
      geoId: candidate.geography.geoId, snapshotKey: candidate.snapshotKey, sourceVersionKey: candidate.sourceVersionKey
    });
    const revision = state.revision + 1;
    const entry: HistoryEntry = Object.freeze({
      revision, operation: request.operation, previousSnapshotKey: state.simulatedSelection?.snapshotKey ?? null,
      target, simulatedReviewReference: request.simulatedReviewReference
    });
    state = Object.freeze({
      kind: "synthetic_selection_simulation", geography, revision,
      simulatedSelection: target, history: Object.freeze([...state.history, entry]),
      actualAcceptance: "not_authorized", publicationStatus: "not_published"
    });
    return Object.freeze({ outcome: "simulated_change", state });
  }

  return Object.freeze({ inspect: (): SyntheticVersionSelectionState => state, simulate });
}
