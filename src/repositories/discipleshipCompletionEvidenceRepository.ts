import { createHash } from "node:crypto";
import type { TableClient, TransactionAction } from "@azure/data-tables";
import { readCurriculumCatalog, type CurriculumCatalog } from "../domain/curriculum/curriculumCatalog";
import { canonicalCompletion, completionIdentity, projectVerifiedCompletion,
  type CompletionIdentity, type VerifiedModuleCompletion } from "../domain/discipleship/completionEvidence";
import type { SyntheticCompletionEvidence } from "../domain/discipleship/digitalDiscipleshipPassport";

export interface DiscipleshipCompletionEvidenceRepository {
  readVerified(identity: CompletionIdentity): Promise<readonly VerifiedModuleCompletion[]>;
  createIfAbsent(record: VerifiedModuleCompletion): Promise<"created" | "uncertain">;
  readCompletionEvidence(identity: CompletionIdentity): Promise<{ complete: true; records: SyntheticCompletionEvidence[] }>;
}
export type CompletionEvidenceTable = Pick<TableClient, "listEntities" | "submitTransaction">;
function partition(identity: CompletionIdentity): string {
  return `completion-${createHash("sha256").update(JSON.stringify([identity.visitorId, identity.curriculumId, identity.curriculumVersion]), "utf8").digest("hex")}`;
}
function moduleRow(record: VerifiedModuleCompletion): string { return `module-${record.week}`; }
function requestRow(record: VerifiedModuleCompletion): string { return `request-${record.requestId}`; }
function sourceRow(record: VerifiedModuleCompletion): string { return `source-${record.supportingEvidence.sourceRef}`; }

/** Disconnected append-only authority. A transaction creates the module record
 * and request and source receipts together, so neither a duplicate module nor a reused
 * request can create another authoritative completion. No live configuration,
 * role decisions, progress writes, deletion, replacement or table lifecycle. */
export class DiscipleshipCompletionEvidenceStorageRepository implements DiscipleshipCompletionEvidenceRepository {
  private readonly catalog: CurriculumCatalog;
  constructor(private readonly table: CompletionEvidenceTable, catalog: CurriculumCatalog) {
    this.catalog = readCurriculumCatalog(catalog);
  }
  async readVerified(value: CompletionIdentity): Promise<readonly VerifiedModuleCompletion[]> {
    const identity = completionIdentity(value, this.catalog);
    const key = partition(identity);
    const modules = new Map<string, VerifiedModuleCompletion>();
    const receipts = new Map<string, VerifiedModuleCompletion>();
    const sources = new Map<string, VerifiedModuleCompletion>();
    try {
      // Drain the entire partition query, including continuation pages. Unlike
      // treating a 404 as empty, missing tables and failed queries throw.
      // This is a monotonic traversal, not a point-in-time snapshot. Any torn
      // pair is rejected; a concurrent addition may be observed on the next read.
      let count = 0;
      for await (const entity of this.table.listEntities({ queryOptions: { filter: `PartitionKey eq '${key}'` } })) {
        if (++count > this.catalog.modules.length * 3 || entity.partitionKey !== key ||
            entity.schemaVersion !== 1 || typeof entity.recordJson !== "string" ||
            Buffer.byteLength(entity.recordJson, "utf8") > 16384) throw new Error("INVALID_STORED_COMPLETION");
        const record = canonicalCompletion(JSON.parse(entity.recordJson), this.catalog);
        if (record.visitorId !== identity.visitorId || record.curriculumId !== identity.curriculumId ||
            record.curriculumVersion !== identity.curriculumVersion || JSON.stringify(record) !== entity.recordJson) throw new Error("INVALID_STORED_COMPLETION");
        if (entity.recordType === "module-completion" && entity.rowKey === moduleRow(record)) {
          if (modules.has(entity.rowKey)) throw new Error("DUPLICATE_COMPLETION");
          modules.set(entity.rowKey, record);
        } else if (entity.recordType === "completion-request" && entity.rowKey === requestRow(record)) {
          if (receipts.has(entity.rowKey)) throw new Error("DUPLICATE_COMPLETION_REQUEST");
          receipts.set(entity.rowKey, record);
        } else if (entity.recordType === "completion-source" && entity.rowKey === sourceRow(record)) {
          if (sources.has(entity.rowKey)) throw new Error("DUPLICATE_COMPLETION_SOURCE");
          sources.set(entity.rowKey, record);
        } else throw new Error("INVALID_STORED_COMPLETION");
      }
      if (modules.size !== receipts.size || modules.size !== sources.size) throw new Error("INCOMPLETE_COMPLETION_HISTORY");
      for (const record of modules.values()) {
        const receipt = receipts.get(requestRow(record));
        const source = sources.get(sourceRow(record));
        if (!receipt || !source || JSON.stringify(source) !== JSON.stringify(record) || JSON.stringify(receipt) !== JSON.stringify(record)) throw new Error("INCONSISTENT_COMPLETION_HISTORY");
      }
      return [...modules.values()].sort((a, b) => a.week - b.week);
    } catch { throw new Error("COMPLETION_READ_UNAVAILABLE"); }
  }
  async createIfAbsent(value: VerifiedModuleCompletion): Promise<"created" | "uncertain"> {
    const record = canonicalCompletion(value, this.catalog);
    const key = partition(record), recordJson = JSON.stringify(record);
    const actions: TransactionAction[] = [
      ["create", { partitionKey: key, rowKey: moduleRow(record), schemaVersion: 1, recordType: "module-completion", recordJson }],
      ["create", { partitionKey: key, rowKey: requestRow(record), schemaVersion: 1, recordType: "completion-request", recordJson }],
      ["create", { partitionKey: key, rowKey: sourceRow(record), schemaVersion: 1, recordType: "completion-source", recordJson }]
    ];
    try { await this.table.submitTransaction(actions); return "created"; }
    catch { return "uncertain"; } // No resubmission; the service owns validated readback.
  }
  async readCompletionEvidence(identity: CompletionIdentity): Promise<{ complete: true; records: SyntheticCompletionEvidence[] }> {
    return { complete: true, records: (await this.readVerified(identity)).map(projectVerifiedCompletion) };
  }
}
