import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { TableClient, TransactionAction } from "@azure/data-tables";
import { GEOGRAPHIES } from "../domain/communityIntelligence/geography";
import { prepareSyntheticSourcePackage, prepareSyntheticSourceReviewEvidence } from "../domain/communityIntelligence/syntheticSourcePackageReview";
import type { GeographicSnapshotRepository } from "./geographicSnapshotStorageRepository";

export type SyntheticPackageSelectionTable = Pick<TableClient, "getEntity" | "submitTransaction">;
// Deliberately bounded disconnected simulation. No live storage sizing claim.
export const MAX_SYNTHETIC_PACKAGE_REVISIONS = 64;
const MAX_JSON_BYTES = 16384;
const partitionKey = "synthetic-geographic-package-selection-v1";
const headKey = "simulation-head";
const receiptRow = (revision: number) => `simulation-receipt-${revision}`;
const digest = (value: unknown) => "sha256:" + createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const isKey = (value: unknown): value is string => typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const isRevision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_SYNTHETIC_PACKAGE_REVISIONS;
const diagnosticNames = new Set(["Error", "SyntaxError", "TypeError", "RangeError", "RestError"]);
const diagnosticCodes = new Set([
  "ResourceNotFound", "EntityNotFound", "TableNotFound", "EntityAlreadyExists",
  "UpdateConditionNotSatisfied", "ConditionNotMet", "ECONNRESET", "ETIMEDOUT",
  "INVALID_SYNTHETIC_SELECTION_RECORD", "INVALID_SYNTHETIC_PACKAGE_COMMAND",
  "INVALID_STORED_SELECTION_ENTITY", "INVALID_STORED_HEAD_SHAPE", "NONCANONICAL_STORED_HEAD",
  "NONCANONICAL_STORED_RECEIPT", "STORED_HEAD_RECEIPT_KEY_MISMATCH", "CONFIRMED_RECEIPT_READBACK_MISMATCH"
]);
function errorWithCause(message: string, cause: unknown): Error {
  const error = new Error(message);
  const diagnostic: { name?: string; statusCode?: number; code?: string } = {};
  if (cause !== null && typeof cause === "object") {
    const ownValue = (key: string) => {
      const descriptor = Object.getOwnPropertyDescriptor(cause, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    const name = ownValue("name") ?? (cause instanceof SyntaxError ? "SyntaxError" :
      cause instanceof TypeError ? "TypeError" : cause instanceof RangeError ? "RangeError" :
      cause instanceof Error ? "Error" : undefined);
    const statusCode = ownValue("statusCode");
    const code = ownValue("code");
    const internalMessage = ownValue("message");
    if (typeof name === "string" && diagnosticNames.has(name)) diagnostic.name = name;
    if (typeof statusCode === "number" && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599)
      diagnostic.statusCode = statusCode;
    if (typeof code === "string" && diagnosticCodes.has(code)) diagnostic.code = code;
    else if (typeof internalMessage === "string" && diagnosticCodes.has(internalMessage)) diagnostic.code = internalMessage;
  }
  Object.defineProperty(error, "cause", { value: Object.freeze(diagnostic), writable: true, configurable: true });
  return error;
}
function storedSelectionError(recordType: string, cause: unknown): Error {
  const code = recordType === "synthetic-package-head"
    ? "INVALID_STORED_SYNTHETIC_SELECTION_HEAD"
    : recordType === "synthetic-package-receipt"
      ? "INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT"
      : "INVALID_STORED_SYNTHETIC_SELECTION";
  return errorWithCause(code, cause);
}
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("INVALID_SYNTHETIC_SELECTION_RECORD");
  return value as Record<string, unknown>;
};

export type SyntheticPackageSelectionCommand = Readonly<{
  operation: "select" | "rollback";
  expectedRevision: number;
  targetPackageKey: string;
  snapshotKeys: readonly string[];
  simulatedReviewReference: string;
  rollbackTargetRevision: number | null;
}>;
export type SyntheticPackageSelectionReceipt = Readonly<{
  kind: "synthetic_package_selection_receipt";
  revision: number;
  previousReceiptKey: string | null;
  command: SyntheticPackageSelectionCommand;
  evidenceKey: string;
  receiptKey: string;
  actualAcceptance: "not_authorized";
  publicationStatus: "not_published";
}>;
export type SyntheticPackageSelectionState = Readonly<{
  kind: "synthetic_package_selection_state";
  revision: number;
  simulatedSelection: SyntheticPackageSelectionReceipt | null;
  actualAcceptance: "not_authorized";
  publicationStatus: "not_published";
}>;

type Head = Readonly<{ revision: number; receiptKey: string }>;
type Journal = { history: SyntheticPackageSelectionReceipt[]; etag: string | null };
type Entity = { partitionKey: string; rowKey: string; schemaVersion: number; recordType: string; recordJson: string };
function commandFrom(value: unknown): SyntheticPackageSelectionCommand {
  const v = record(value);
  if (Object.keys(v).length !== 6 || (v.operation !== "select" && v.operation !== "rollback") ||
      !isRevision(v.expectedRevision) || !isKey(v.targetPackageKey) ||
      !Array.isArray(v.snapshotKeys) || v.snapshotKeys.length !== GEOGRAPHIES.length ||
      !Array.from(v.snapshotKeys).every(isKey) || new Set(v.snapshotKeys).size !== GEOGRAPHIES.length ||
      typeof v.simulatedReviewReference !== "string" ||
      !/^synthetic-review-[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(v.simulatedReviewReference) ||
      (v.operation === "select" ? v.rollbackTargetRevision !== null :
        !isRevision(v.rollbackTargetRevision) || v.rollbackTargetRevision < 1 || v.rollbackTargetRevision >= v.expectedRevision)) {
    throw new Error("INVALID_SYNTHETIC_PACKAGE_COMMAND");
  }
  const canonical: SyntheticPackageSelectionCommand = Object.freeze({
    operation: v.operation, expectedRevision: v.expectedRevision, targetPackageKey: v.targetPackageKey,
    snapshotKeys: Object.freeze([...v.snapshotKeys] as string[]), simulatedReviewReference: v.simulatedReviewReference,
    rollbackTargetRevision: v.rollbackTargetRevision as number | null
  });
  if (!isDeepStrictEqual(v, canonical)) throw new Error("INVALID_SYNTHETIC_PACKAGE_COMMAND");
  return canonical;
}
function entity(rowKey: string, recordType: string, value: unknown): Entity {
  const recordJson = JSON.stringify(value);
  if (Buffer.byteLength(recordJson, "utf8") > MAX_JSON_BYTES) throw new Error("SYNTHETIC_SELECTION_RECORD_TOO_LARGE");
  return { partitionKey, rowKey, schemaVersion: 1, recordType, recordJson };
}
function view(history: readonly SyntheticPackageSelectionReceipt[]): SyntheticPackageSelectionState {
  return Object.freeze({ kind: "synthetic_package_selection_state", revision: history.length,
    simulatedSelection: history[history.length - 1] ?? null, actualAcceptance: "not_authorized", publicationStatus: "not_published" });
}

/** Explicitly synthetic, disconnected journal. Only injected immutable snapshot
 * reads and one supplied table are used. A head and new receipt commit in the
 * same partition transaction; snapshots are never written by this adapter.
 * No active/accepted pointer, runtime binding, table lifecycle, approval or
 * publishing capability. A digest is an integrity check, not owner authority. */
export class SyntheticPackageSelectionRepository {
  constructor(private readonly table: SyntheticPackageSelectionTable,
    private readonly snapshots: Pick<GeographicSnapshotRepository, "get">) {}

  private async read(rowKey: string, recordType: string) {
    let row;
    try { row = await this.table.getEntity(partitionKey, rowKey); }
    catch (error) {
      const e = error as { statusCode?: unknown; code?: unknown; details?: { errorCode?: unknown } } | null;
      const code = e?.details?.errorCode ?? e?.code;
      if (e?.statusCode === 404 && (code === "ResourceNotFound" || code === "EntityNotFound")) return null;
      throw errorWithCause("SYNTHETIC_SELECTION_READ_UNAVAILABLE", error);
    }
    if (row.partitionKey !== partitionKey || row.rowKey !== rowKey || row.schemaVersion !== 1 ||
        row.recordType !== recordType || typeof row.recordJson !== "string" ||
        Buffer.byteLength(row.recordJson, "utf8") > MAX_JSON_BYTES ||
        typeof row.etag !== "string" || !row.etag.length || row.etag === "*") {
      throw storedSelectionError(recordType, new Error("INVALID_STORED_SELECTION_ENTITY"));
    }
    let value: Record<string, unknown>;
    try {
      value = record(JSON.parse(row.recordJson));
    } catch (error) {
      throw storedSelectionError(recordType, error);
    }
    return { value, json: row.recordJson, etag: row.etag };
  }

  // Load and validate immutable candidates before trusting a package reference.
  // Cache only the exact key tuple per journal operation, not across requests.
  private async evidence(command: SyntheticPackageSelectionCommand, cache: Map<string, unknown>) {
    const key = JSON.stringify(command.snapshotKeys);
    let snapshots = cache.get(key);
    if (!snapshots) {
      snapshots = await Promise.all(command.snapshotKeys.map(k => this.snapshots.get(k)));
      cache.set(key, snapshots);
    }
    const bundle = prepareSyntheticSourcePackage(snapshots);
    if (bundle.packageKey !== command.targetPackageKey ||
        !isDeepStrictEqual(bundle.references.map(r => r.snapshotKey), command.snapshotKeys)) {
      throw new Error("SYNTHETIC_SELECTION_PACKAGE_MISMATCH");
    }
    return prepareSyntheticSourceReviewEvidence(snapshots, {
      reviewedPackageKey: command.targetPackageKey, simulatedReviewReference: command.simulatedReviewReference
    });
  }

  private async receipt(command: SyntheticPackageSelectionCommand, history: readonly SyntheticPackageSelectionReceipt[], cache: Map<string, unknown>): Promise<SyntheticPackageSelectionReceipt> {
    if (command.expectedRevision !== history.length || history.length >= MAX_SYNTHETIC_PACKAGE_REVISIONS) {
      throw new Error("SYNTHETIC_SELECTION_REVISION_CONFLICT_OR_LIMIT");
    }
    if (history.some(r => r.command.simulatedReviewReference === command.simulatedReviewReference)) {
      throw new Error("SYNTHETIC_SELECTION_REVIEW_REFERENCE_REUSED");
    }
    const previous = history[history.length - 1];
    if (previous?.command.targetPackageKey === command.targetPackageKey) throw new Error("SYNTHETIC_SELECTION_ALREADY_SELECTED");
    if (command.operation === "select") {
      if (history.some(r => r.command.targetPackageKey === command.targetPackageKey)) throw new Error("SYNTHETIC_SELECTION_EXPLICIT_ROLLBACK_REQUIRED");
    } else {
      const target = history[(command.rollbackTargetRevision as number) - 1];
      if (!target || target.command.targetPackageKey !== command.targetPackageKey ||
          !isDeepStrictEqual(target.command.snapshotKeys, command.snapshotKeys)) throw new Error("SYNTHETIC_SELECTION_ROLLBACK_TARGET_MISMATCH");
    }
    const evidence = await this.evidence(command, cache);
    const revision = history.length + 1;
    const previousReceiptKey = previous?.receiptKey ?? null;
    const receiptKey = digest(["synthetic-package-selection-receipt-v1", revision, previousReceiptKey, command, evidence.evidenceKey]);
    return Object.freeze({ kind: "synthetic_package_selection_receipt", revision, previousReceiptKey,
      command, evidenceKey: evidence.evidenceKey, receiptKey, actualAcceptance: "not_authorized", publicationStatus: "not_published" });
  }

  private async journal(cache: Map<string, unknown>): Promise<Journal> {
    const row = await this.read(headKey, "synthetic-package-head");
    const history: SyntheticPackageSelectionReceipt[] = [];
    if (!row) {
      // A concurrent first commit can cause a conservative read failure here;
      // never repair or initialize the journal on read.
      if (await this.read(receiptRow(1), "synthetic-package-receipt")) throw new Error("SYNTHETIC_SELECTION_HEAD_MISSING");
      return { history, etag: null };
    }
    if (!isRevision(row.value.revision) || row.value.revision < 1 || !isKey(row.value.receiptKey)) {
      throw errorWithCause("INVALID_STORED_SYNTHETIC_SELECTION_HEAD",
        new Error("INVALID_STORED_HEAD_SHAPE"));
    }
    const head: Head = { revision: row.value.revision, receiptKey: row.value.receiptKey };
    if (JSON.stringify(head) !== row.json) {
      throw errorWithCause("INVALID_STORED_SYNTHETIC_SELECTION_HEAD",
        new Error("NONCANONICAL_STORED_HEAD"));
    }
    for (let revision = 1; revision <= head.revision; revision++) {
      const stored = await this.read(receiptRow(revision), "synthetic-package-receipt");
      if (!stored) throw new Error("SYNTHETIC_SELECTION_RECEIPT_MISSING");
      let command: SyntheticPackageSelectionCommand;
      try { command = commandFrom(stored.value.command); }
      catch (error) { throw errorWithCause("INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT", error); }
      const canonical = await this.receipt(command, history, cache);
      if (JSON.stringify(canonical) !== stored.json) {
        throw errorWithCause("INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT",
          new Error("NONCANONICAL_STORED_RECEIPT"));
      }
      history.push(canonical);
    }
    if (history[history.length - 1].receiptKey !== head.receiptKey) {
      throw errorWithCause("SYNTHETIC_SELECTION_HEAD_MISMATCH",
        new Error("STORED_HEAD_RECEIPT_KEY_MISMATCH"));
    }
    // A later immutable receipt without the corresponding head is not a valid
    // observed state. Concurrent advancement may require a fresh caller read.
    if (await this.read(receiptRow(head.revision + 1), "synthetic-package-receipt")) throw new Error("SYNTHETIC_SELECTION_HEAD_ADVANCED_OR_REWOUND");
    return { history, etag: row.etag };
  }

  private async journalWithConcurrentReadRetry(cache: Map<string, unknown>): Promise<Journal> {
    try {
      return await this.journal(cache);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "SYNTHETIC_SELECTION_HEAD_ADVANCED_OR_REWOUND") throw error;
      return await this.journal(cache);
    }
  }

  async inspect(): Promise<SyntheticPackageSelectionState> {
    return view((await this.journalWithConcurrentReadRetry(new Map())).history);
  }

  async simulate(value: unknown): Promise<SyntheticPackageSelectionReceipt> {
    const command = commandFrom(value);
    const cache = new Map<string, unknown>();
    const journal = await this.journalWithConcurrentReadRetry(cache);
    const prior = journal.history[command.expectedRevision];
    if (prior) {
      if (!isDeepStrictEqual(prior.command, command)) throw new Error("SYNTHETIC_SELECTION_REVISION_CONFLICT");
      return prior; // exact historic replay, not a new selection
    }
    const receipt = await this.receipt(command, journal.history, cache);
    const next = entity(headKey, "synthetic-package-head", { revision: receipt.revision, receiptKey: receipt.receiptKey });
    const actions: TransactionAction[] = [
      journal.etag === null ? ["create", next] : ["update", next, "Replace", { etag: journal.etag }],
      ["create", entity(receiptRow(receipt.revision), "synthetic-package-receipt", receipt)]
    ];
    let writeError: unknown = null;
    try { await this.table.submitTransaction(actions); }
    catch (error) {
      writeError = error;
      // uncertain or competing write: confirm exact immutable receipt, never resubmit
    }
    let confirmedJournal: Journal;
    try {
      confirmedJournal = await this.journalWithConcurrentReadRetry(new Map());
    } catch (error) {
      throw error;
    }
    const confirmed = confirmedJournal.history[command.expectedRevision];
    if (!confirmed || !isDeepStrictEqual(confirmed, receipt)) {
      throw errorWithCause("SYNTHETIC_SELECTION_WRITE_UNCONFIRMED_OR_CONFLICT",
        writeError ?? new Error("CONFIRMED_RECEIPT_READBACK_MISMATCH"));
    }
    return confirmed;
  }
}
