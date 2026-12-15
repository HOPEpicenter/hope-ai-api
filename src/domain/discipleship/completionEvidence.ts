import { createHash } from "node:crypto";
import { readCurriculumCatalog, readCurriculumModule, type CurriculumCatalog } from "../curriculum/curriculumCatalog";
import { validEnrollmentIdentifier, validUtcTimestamp } from "./participantEnrollment";
import type { SyntheticCompletionEvidence } from "./digitalDiscipleshipPassport";

export type CompletionIdentity = Readonly<{ visitorId: string; curriculumId: string; curriculumVersion: string }>;
export type ModuleIdentity = CompletionIdentity & Readonly<{ moduleId: string; week: number }>;
// Only a trusted server-side provider may resolve these records. Attendance and
// staff activity records are not learning evidence. This is not a live provider.
export type SupportingLearningEvidence = ModuleIdentity & Readonly<{
  kind: "module_learning_evidence"; sourceRef: string; recordedAt: string;
}>;
export type VerifiedModuleCompletion = SyntheticCompletionEvidence & Readonly<{
  requestId: string; supportingEvidence: SupportingLearningEvidence;
  attestation: "reviewed_module_completion";
}>;
const MAX_BYTES = 16384;
function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(value, k));
}
export function completionIdentity(value: CompletionIdentity, catalog: CurriculumCatalog): CompletionIdentity {
  readCurriculumCatalog(catalog);
  if (!validEnrollmentIdentifier(value.visitorId) || value.curriculumId !== catalog.curriculumId ||
      value.curriculumVersion !== catalog.version) throw new Error("INVALID_COMPLETION_IDENTITY");
  return { visitorId: value.visitorId, curriculumId: value.curriculumId, curriculumVersion: value.curriculumVersion };
}
export function moduleIdentity(value: ModuleIdentity, catalog: CurriculumCatalog): ModuleIdentity {
  const identity = completionIdentity(value, catalog);
  const module = readCurriculumModule(catalog, value.week);
  if (module.moduleId !== value.moduleId) throw new Error("INVALID_MODULE_IDENTITY");
  return { ...identity, moduleId: module.moduleId, week: module.week };
}
export function completionRef(value: ModuleIdentity): string {
  return `completion-${createHash("sha256").update(JSON.stringify([value.visitorId, value.curriculumId,
    value.curriculumVersion, value.moduleId]), "utf8").digest("hex")}`;
}
export function canonicalSupportingEvidence(value: unknown, expected: ModuleIdentity, catalog: CurriculumCatalog): SupportingLearningEvidence {
  if (!exact(value, ["visitorId", "curriculumId", "curriculumVersion", "moduleId", "week", "kind", "sourceRef", "recordedAt"]) ||
      value.kind !== "module_learning_evidence" || !validEnrollmentIdentifier(value.sourceRef) || !validUtcTimestamp(value.recordedAt) ||
      value.visitorId !== expected.visitorId || value.curriculumId !== expected.curriculumId ||
      value.curriculumVersion !== expected.curriculumVersion || value.moduleId !== expected.moduleId || value.week !== expected.week) {
    throw new Error("INVALID_SUPPORTING_EVIDENCE");
  }
  return { ...moduleIdentity(expected, catalog), kind: "module_learning_evidence", sourceRef: value.sourceRef, recordedAt: value.recordedAt };
}
export function canonicalCompletion(value: unknown, catalog: CurriculumCatalog): VerifiedModuleCompletion {
  if (!exact(value, ["visitorId", "curriculumId", "curriculumVersion", "moduleId", "week", "status", "evidenceRef",
      "verifiedByStaffId", "verifiedAt", "requestId", "supportingEvidence", "attestation"]) ||
      typeof value.curriculumId !== "string" || typeof value.curriculumVersion !== "string" || typeof value.moduleId !== "string" ||
      typeof value.week !== "number" || !validEnrollmentIdentifier(value.visitorId) || value.status !== "verified" ||
      !validEnrollmentIdentifier(value.verifiedByStaffId) || !validUtcTimestamp(value.verifiedAt) ||
      !validEnrollmentIdentifier(value.requestId) || value.attestation !== "reviewed_module_completion") throw new Error("INVALID_COMPLETION_RECORD");
  const identity = moduleIdentity({ visitorId: value.visitorId, curriculumId: value.curriculumId,
    curriculumVersion: value.curriculumVersion, moduleId: value.moduleId, week: value.week }, catalog);
  const evidenceRef = completionRef(identity);
  const supportingEvidence = canonicalSupportingEvidence(value.supportingEvidence, identity, catalog);
  if (value.evidenceRef !== evidenceRef || Date.parse(supportingEvidence.recordedAt) > Date.parse(value.verifiedAt)) throw new Error("INVALID_COMPLETION_PROVENANCE");
  const result: VerifiedModuleCompletion = { ...identity, status: "verified", evidenceRef, verifiedByStaffId: value.verifiedByStaffId,
    verifiedAt: value.verifiedAt, requestId: value.requestId, supportingEvidence, attestation: "reviewed_module_completion" };
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > MAX_BYTES) throw new Error("COMPLETION_RECORD_TOO_LARGE");
  return result;
}
export function projectVerifiedCompletion(value: VerifiedModuleCompletion): SyntheticCompletionEvidence {
  const { visitorId, curriculumId, curriculumVersion, moduleId, week, status, evidenceRef, verifiedByStaffId, verifiedAt } = value;
  return { visitorId, curriculumId, curriculumVersion, moduleId, week, status, evidenceRef, verifiedByStaffId, verifiedAt };
}
