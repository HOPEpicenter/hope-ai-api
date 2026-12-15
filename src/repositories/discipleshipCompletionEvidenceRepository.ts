import { createHash } from "node:crypto";
import type { TableClient, TransactionAction } from "@azure/data-tables";
import { readCurriculumCatalog, type CurriculumCatalog } from "../domain/curriculum/curriculumCatalog";
import { canonicalCompletion, canonicalSupportingEvidence, canonicalCorrection, canonicalCorrectionIntent, completionIdentity, completionRef, projectVerifiedCompletion,
  type CompletionIdentity, type ModuleIdentity, type VerifiedModuleCompletion, type EvidenceCorrection, type EvidenceCorrectionIntent } from "../domain/discipleship/completionEvidence";
import { enrollmentMatchesCatalog } from "../domain/discipleship/stageAdvancement";
import { enrollmentPartitionKey, enrollmentRevisionAction, ParticipantEnrollmentStorageRepository, StageAdvancementStorageRepository } from "./participantEnrollmentStorageRepository";
import type { StageDecisionReceipt } from "./participantEnrollmentRepository";
import type { SyntheticCompletionEvidence } from "../domain/discipleship/digitalDiscipleshipPassport";

export type CompletionHistory = Readonly<{ records: readonly VerifiedModuleCompletion[]; active: readonly VerifiedModuleCompletion[];
  corrections: readonly EvidenceCorrection[]; pendingReviewRefs: readonly string[] }>;
export interface DiscipleshipCompletionEvidenceRepository {
  readVerified(identity: CompletionIdentity): Promise<readonly VerifiedModuleCompletion[]>;
  readHistory(identity: CompletionIdentity): Promise<CompletionHistory>;
  createIfAbsent(record: VerifiedModuleCompletion): Promise<"created" | "uncertain">;
  readCompletionEvidence(identity: CompletionIdentity): Promise<{ complete: true; records: SyntheticCompletionEvidence[] }>;
}
export type CompletionEvidenceTable = Pick<TableClient, "listEntities" | "submitTransaction" | "getEntity" | "createEntity">;
const MAX_ROWS = 4096;
function legacyPartition(identity: CompletionIdentity): string {
  return `completion-${createHash("sha256").update(JSON.stringify([identity.visitorId, identity.curriculumId, identity.curriculumVersion]), "utf8").digest("hex")}`;
}
function moduleRow(record: VerifiedModuleCompletion): string {
  return record.evidenceRef === completionRef(record) ? `completion-module-${record.week}` : `completion-replacement-${record.requestId}`;
}
function requestRow(record: {requestId: string}): string { return `completion-request-${record.requestId}`; }
function sourceRow(record: VerifiedModuleCompletion): string { return `completion-source-${record.supportingEvidence.sourceRef}`; }
function correctionRow(record: EvidenceCorrection): string { return `completion-${record.action === "withdraw" ? "withdrawal" : "resolution"}-${record.targetEvidenceRef}`; }
function same(a: unknown, b: unknown) { return JSON.stringify(a) === JSON.stringify(b); }
function sameIntent(a: EvidenceCorrection, b: EvidenceCorrectionIntent) {
  const { revisionAfter: _revision, affectedDecisionIds: _affected, correctedAt: _a, ...x } = a;
  const { correctedAt: _b, ...y } = b;
  return same(x, y);
}
type StoredCompletion = { record: VerifiedModuleCompletion; revisionAfter: number };

/** Disconnected append-only authority. All mutations conditionally increment
 * the canonical enrollment revision; immutable evidence and correction receipts
 * never share an effective identity with later replacement evidence. */
export class DiscipleshipCompletionEvidenceStorageRepository implements DiscipleshipCompletionEvidenceRepository {
  private readonly catalog: CurriculumCatalog;
  private readonly enrollments: ParticipantEnrollmentStorageRepository;
  private readonly decisions: StageAdvancementStorageRepository;
  constructor(private readonly table: CompletionEvidenceTable, catalog: CurriculumCatalog,
      private readonly readSupportingEvidence?: (identity: ModuleIdentity, sourceRef: string) => Promise<unknown>) {
    this.catalog = readCurriculumCatalog(catalog);
    this.enrollments = new ParticipantEnrollmentStorageRepository(table);
    this.decisions = new StageAdvancementStorageRepository(table, catalog);
  }
  private affectedDecisions(record: VerifiedModuleCompletion, history: readonly StoredCompletion[], decisions: readonly StageDecisionReceipt[], before: number): string[] {
    // Earlier approvals for the same module are affected even if the withdrawn
    // record was a replacement used during a previous review resolution.
    const result: string[] = [];
    for (const receipt of decisions) {
      if (receipt.revisionAfter > before || receipt.decision.outcome !== "APPROVE") continue;
      const item = receipt.decision.evidence.find(e => e.moduleId === record.moduleId && e.week === record.week);
      if (!item) continue;
      if (!history.some(v => v.record.moduleId === record.moduleId && v.record.evidenceRef === item.evidenceRef && v.revisionAfter < receipt.revisionAfter)) throw new Error("UNKNOWN_APPROVAL_EVIDENCE");
      result.push(receipt.decision.requestId);
    }
    return result.sort();
  }
  private async readSnapshot(value: CompletionIdentity, includeDecisions = false) {
    const identity = completionIdentity(value, this.catalog);
    const key = enrollmentPartitionKey(identity.visitorId, identity.curriculumId);
    const modules = new Map<string, StoredCompletion>(), receipts = new Map<string, StoredCompletion>(), sources = new Map<string, StoredCompletion>();
    const corrections = new Map<string, EvidenceCorrection>(), correctionReceipts = new Map<string, EvidenceCorrection>();
    try {
      const before = await this.enrollments.readHead(identity.visitorId, identity.curriculumId);
      if (!before || !enrollmentMatchesCatalog(before.enrollment, this.catalog) || typeof before.etag !== "string" || !before.etag || before.etag === "*") throw new Error("INVALID_ENROLLMENT_HEAD");
      for await (const _entity of this.table.listEntities({ queryOptions: { filter: `PartitionKey eq '${legacyPartition(identity)}'` } })) throw new Error("LEGACY_COMPLETION_LAYOUT");
      let count = 0;
      for await (const entity of this.table.listEntities({ queryOptions: { filter: `PartitionKey eq '${key}' and RowKey ge 'completion-' and RowKey lt 'completion.'` } })) {
        if (++count > MAX_ROWS || entity.partitionKey !== key || entity.schemaVersion !== 1 || typeof entity.recordJson !== "string" ||
            Buffer.byteLength(entity.recordJson, "utf8") > 16384) throw new Error("INVALID_STORED_COMPLETION");
        if (entity.recordType === "evidence-correction" || entity.recordType === "correction-request") {
          const record = canonicalCorrection(JSON.parse(entity.recordJson), this.catalog);
          if (!same(completionIdentity(record, this.catalog), identity) || JSON.stringify(record) !== entity.recordJson || record.revisionAfter > before.revision) throw new Error("INVALID_STORED_CORRECTION");
          const map = entity.recordType === "evidence-correction" ? corrections : correctionReceipts;
          const row = entity.recordType === "evidence-correction" ? correctionRow(record) : requestRow(record);
          if (entity.rowKey !== row || map.has(row)) throw new Error("DUPLICATE_CORRECTION");
          map.set(row, record);
          continue;
        }
        const record = canonicalCompletion(JSON.parse(entity.recordJson), this.catalog);
        if (!same(completionIdentity(record, this.catalog), identity) || JSON.stringify(record) !== entity.recordJson) throw new Error("INVALID_STORED_COMPLETION");
        // The disconnected B1 layout omitted record revision metadata. It
        // cannot prove ordering relative to historical approvals; reject it
        // rather than guessing or migrating existing records.
        const revisionAfter = entity.revisionAfter;
        if (typeof revisionAfter !== "number" || !Number.isSafeInteger(revisionAfter) || revisionAfter < 1 || revisionAfter > before.revision) throw new Error("INVALID_COMPLETION_REVISION");
        const row = entity.recordType === "module-completion" ? moduleRow(record) : entity.recordType === "completion-request" ? requestRow(record) : entity.recordType === "completion-source" ? sourceRow(record) : null;
        const map = entity.recordType === "module-completion" ? modules : entity.recordType === "completion-request" ? receipts : sources;
        if (!row || entity.rowKey !== row || map.has(row)) throw new Error("DUPLICATE_COMPLETION");
        map.set(row, { record, revisionAfter });
      }
      if (modules.size !== receipts.size || modules.size !== sources.size || corrections.size !== correctionReceipts.size) throw new Error("INCOMPLETE_COMPLETION_HISTORY");
      const history = [...modules.values()];
      const refs = new Map<string, StoredCompletion>();
      const revisions = new Set<number>();
      for (const entry of history) {
        const { record, revisionAfter } = entry;
        if (!same(entry, receipts.get(requestRow(record))) || !same(entry, sources.get(sourceRow(record))) || refs.has(record.evidenceRef) || correctionReceipts.has(requestRow(record)) ||
            revisions.has(revisionAfter) || Date.parse(record.supportingEvidence.recordedAt) < Date.parse(before.enrollment.enrolledAt)) throw new Error("INCONSISTENT_COMPLETION_HISTORY");
        refs.set(record.evidenceRef, entry); revisions.add(revisionAfter);
      }
      const decisions: StageDecisionReceipt[] = [];
      if (includeDecisions || corrections.size || before.pendingReviewRefs.length) {
        for await (const entity of this.table.listEntities({ queryOptions: { filter: `PartitionKey eq '${key}' and RowKey ge 'decision-' and RowKey lt 'decision.'` } })) {
          if (decisions.length >= MAX_ROWS || entity.partitionKey !== key || typeof entity.requestId !== "string" || entity.rowKey !== `decision-${entity.requestId}`) throw new Error("INVALID_DECISION_HISTORY");
          const receipt = await this.decisions.getDecision(identity.visitorId, identity.curriculumId, entity.requestId);
          if (!receipt || receipt.revisionAfter > before.revision || revisions.has(receipt.revisionAfter)) throw new Error("INVALID_DECISION_HISTORY");
          revisions.add(receipt.revisionAfter); decisions.push(receipt);
        }
      }
      const withdrawn = new Map<string, EvidenceCorrection>(), resolved = new Map<string, EvidenceCorrection>();
      const ordered = [...corrections.values()].sort((a,b) => a.revisionAfter - b.revisionAfter);
      for (const correction of ordered) {
        const target = refs.get(correction.targetEvidenceRef);
        if (!same(correction, correctionReceipts.get(requestRow(correction))) || revisions.has(correction.revisionAfter) || !target ||
            target.record.moduleId !== correction.moduleId || target.record.week !== correction.week || target.revisionAfter >= correction.revisionAfter ||
            Date.parse(target.record.verifiedAt) > Date.parse(correction.correctedAt)) throw new Error("INVALID_CORRECTION_HISTORY");
        revisions.add(correction.revisionAfter);
        if (correction.action === "withdraw") {
          if (withdrawn.has(correction.targetEvidenceRef) || !same(correction.affectedDecisionIds, this.affectedDecisions(target.record, history, decisions, correction.expectedRevision))) throw new Error("INVALID_WITHDRAWAL_HISTORY");
          withdrawn.set(correction.targetEvidenceRef, correction);
        } else {
          const original = withdrawn.get(correction.targetEvidenceRef), replacement = refs.get(correction.replacementEvidenceRef!);
          if (!original || resolved.has(correction.targetEvidenceRef) || !same(correction.affectedDecisionIds, original.affectedDecisionIds) || !replacement ||
              replacement.record.moduleId !== correction.moduleId || replacement.revisionAfter <= original.revisionAfter || replacement.revisionAfter >= correction.revisionAfter ||
              withdrawn.has(replacement.record.evidenceRef) || Date.parse(replacement.record.verifiedAt) > Date.parse(correction.correctedAt)) throw new Error("INVALID_REVIEW_HISTORY");
          resolved.set(correction.targetEvidenceRef, correction);
        }
      }
      // Every replacement must follow the withdrawal of its predecessor, and
      // at most one record in each module's chain may remain effective.
      for (const module of this.catalog.modules) {
        const chain = history.filter(v => v.record.moduleId === module.moduleId).sort((a,b) => a.revisionAfter - b.revisionAfter);
        if (chain.length && chain[0].record.evidenceRef !== completionRef(chain[0].record)) throw new Error("MISSING_ORIGINAL_COMPLETION");
        for (let i=1;i<chain.length;i++) {
          const prior = withdrawn.get(chain[i-1].record.evidenceRef);
          if (!prior || prior.revisionAfter >= chain[i].revisionAfter || Date.parse(prior.correctedAt) > Date.parse(chain[i].record.verifiedAt)) throw new Error("INVALID_REPLACEMENT_CHAIN");
        }
      }
      const pendingReviewRefs = [...withdrawn.values()].filter(c => c.affectedDecisionIds.length && !resolved.has(c.targetEvidenceRef)).map(c => c.targetEvidenceRef).sort();
      if (!same(pendingReviewRefs, before.pendingReviewRefs)) throw new Error("INCONSISTENT_REVIEW_HEAD");
      const after = await this.enrollments.readHead(identity.visitorId, identity.curriculumId);
      if (!after || after.revision !== before.revision || after.etag !== before.etag || !same(after.enrollment, before.enrollment) || !same(after.pendingReviewRefs, before.pendingReviewRefs)) throw new Error("EVIDENCE_SNAPSHOT_CHANGED");
      return { head: { ...before, etag: before.etag }, count, decisions, history, records: history.map(v=>v.record),
        active: history.filter(v=>!withdrawn.has(v.record.evidenceRef)).map(v=>v.record).sort((a,b)=>a.week-b.week), corrections: ordered, pendingReviewRefs };
    } catch { throw new Error("COMPLETION_READ_UNAVAILABLE"); }
  }
  async readHistory(value: CompletionIdentity): Promise<CompletionHistory> {
    const { records, active, corrections, pendingReviewRefs } = await this.readSnapshot(value);
    return { records, active, corrections, pendingReviewRefs };
  }
  async readVerified(value: CompletionIdentity): Promise<readonly VerifiedModuleCompletion[]> { return (await this.readSnapshot(value)).active; }
  async createIfAbsent(value: VerifiedModuleCompletion): Promise<"created" | "uncertain"> {
    const record = canonicalCompletion(value, this.catalog);
    const snapshot = await this.readSnapshot(record);
    const {head} = snapshot;
    if (head.revision >= Number.MAX_SAFE_INTEGER || snapshot.count + 3 > MAX_ROWS || Date.parse(record.supportingEvidence.recordedAt) < Date.parse(head.enrollment.enrolledAt)) throw new Error("INVALID_COMPLETION_REVISION");
    const prior = snapshot.records.filter(v=>v.moduleId===record.moduleId);
    const withdrawals = snapshot.corrections.filter(c=>c.action==="withdraw" && c.moduleId===record.moduleId);
    const lastWithdrawal = withdrawals[withdrawals.length-1];
    if (snapshot.active.some(v=>v.moduleId===record.moduleId) || snapshot.records.some(v=>v.requestId===record.requestId || v.supportingEvidence.sourceRef===record.supportingEvidence.sourceRef) ||
        snapshot.corrections.some(c=>c.requestId===record.requestId) || record.evidenceRef !== completionRef(record, prior.length ? record.requestId : undefined) ||
        (prior.length && (!lastWithdrawal || Date.parse(lastWithdrawal.correctedAt)>Date.parse(record.verifiedAt)))) return "uncertain";
    // Durable provider eligibility is checked after the shared head snapshot.
    // A concurrent source withdrawal increments that same conditional head.
    if (this.readSupportingEvidence) {
      const identity = { ...completionIdentity(record, this.catalog), moduleId: record.moduleId, week: record.week };
      const eligible = canonicalSupportingEvidence(await this.readSupportingEvidence(identity, record.supportingEvidence.sourceRef), identity, this.catalog);
      if (!same(eligible, record.supportingEvidence)) throw new Error("SUPPORTING_EVIDENCE_CHANGED");
    }
    const key = enrollmentPartitionKey(record.visitorId, record.curriculumId), recordJson = JSON.stringify(record), revisionAfter=head.revision+1;
    const actions: TransactionAction[] = [
      ["create", { partitionKey: key, rowKey: moduleRow(record), schemaVersion: 1, recordType: "module-completion", recordJson, revisionAfter }],
      ["create", { partitionKey: key, rowKey: requestRow(record), schemaVersion: 1, recordType: "completion-request", recordJson, revisionAfter }],
      ["create", { partitionKey: key, rowKey: sourceRow(record), schemaVersion: 1, recordType: "completion-source", recordJson, revisionAfter }],
      enrollmentRevisionAction(head.enrollment, revisionAfter, head.etag, head.pendingReviewRefs)
    ];
    try { await this.table.submitTransaction(actions); return "created"; } catch { return "uncertain"; }
  }
  async correct(value: EvidenceCorrectionIntent): Promise<{created:boolean; correction: EvidenceCorrection}> {
    const intent = canonicalCorrectionIntent(value, this.catalog);
    const snapshot = await this.readSnapshot(intent, true);
    const {head} = snapshot;
    const existing = snapshot.corrections.find(c=>c.requestId===intent.requestId);
    if (existing) { if (!sameIntent(existing,intent)) throw new Error("RETRY_CONFLICT"); return {created:false,correction:existing}; }
    if (snapshot.records.some(r=>r.requestId===intent.requestId)) throw new Error("RETRY_CONFLICT");
    if (head.revision !== intent.expectedRevision) throw new Error("STALE_REVISION");
    if (snapshot.count+2 > MAX_ROWS) throw new Error("CORRECTION_HISTORY_LIMIT");
    const target = snapshot.records.find(r=>r.evidenceRef===intent.targetEvidenceRef);
    if (!target || target.moduleId!==intent.moduleId || target.week!==intent.week || Date.parse(target.verifiedAt)>Date.parse(intent.correctedAt)) throw new Error("INVALID_CORRECTION_TARGET");
    let affectedDecisionIds: readonly string[], pending = [...snapshot.pendingReviewRefs];
    if (intent.action === "withdraw") {
      if (!snapshot.active.some(r=>r.evidenceRef===target.evidenceRef)) throw new Error("CORRECTION_CONFLICT");
      affectedDecisionIds = this.affectedDecisions(target,snapshot.history,snapshot.decisions,head.revision);
      const targetStage=this.catalog.stages.findIndex(s=>s.stageId===this.catalog.modules[target.week-1].stageId);
      const currentStage=this.catalog.stages.findIndex(s=>s.stageId===head.enrollment.stageId);
      if (targetStage<currentStage && !affectedDecisionIds.length) throw new Error("APPROVAL_HISTORY_UNAVAILABLE");
      if (affectedDecisionIds.length) pending.push(target.evidenceRef);
    } else {
      const original=snapshot.corrections.find(c=>c.action==="withdraw" && c.targetEvidenceRef===target.evidenceRef);
      const replacement=snapshot.history.find(v=>v.record.evidenceRef===intent.replacementEvidenceRef);
      if (!original || !pending.includes(target.evidenceRef) || !replacement || replacement.record.moduleId!==target.moduleId ||
          replacement.revisionAfter<=original.revisionAfter || !snapshot.active.some(r=>r.evidenceRef===replacement.record.evidenceRef) || Date.parse(replacement.record.verifiedAt)>Date.parse(intent.correctedAt)) throw new Error("REVIEW_REQUIRES_VERIFIED_REPLACEMENT");
      affectedDecisionIds=original.affectedDecisionIds; pending=pending.filter(ref=>ref!==target.evidenceRef);
    }
    const correction=canonicalCorrection({...intent,revisionAfter:head.revision+1,affectedDecisionIds:[...affectedDecisionIds]},this.catalog);
    const key=enrollmentPartitionKey(intent.visitorId,intent.curriculumId),recordJson=JSON.stringify(correction);
    const actions: TransactionAction[]=[
      ["create",{partitionKey:key,rowKey:correctionRow(correction),schemaVersion:1,recordType:"evidence-correction",recordJson}],
      ["create",{partitionKey:key,rowKey:requestRow(correction),schemaVersion:1,recordType:"correction-request",recordJson}],
      enrollmentRevisionAction(head.enrollment,correction.revisionAfter,head.etag,pending.sort())
    ];
    let created=true;
    try { await this.table.submitTransaction(actions); } catch { created=false; }
    const after=await this.readSnapshot(intent,true);
    const confirmed=after.corrections.find(c=>c.requestId===intent.requestId);
    if (!confirmed) throw new Error(after.head.revision!==head.revision ? "STALE_REVISION" : "CORRECTION_UNAVAILABLE");
    if (!sameIntent(confirmed,intent) || (created && !same(confirmed,correction))) throw new Error("RETRY_CONFLICT");
    return {created,correction:confirmed};
  }
  async readCompletionEvidence(identity: CompletionIdentity): Promise<{complete:true;records:SyntheticCompletionEvidence[]}> {
    return {complete:true,records:(await this.readVerified(identity)).map(projectVerifiedCompletion)};
  }
}
