import { readCurriculumCatalog, type CurriculumCatalog } from "../curriculum/curriculumCatalog";
import { validEnrollmentIdentifier, validUtcTimestamp, type ParticipantEnrollment } from "./participantEnrollment";

export type CompletionEvidenceState = "COMPLETED" | "OUTSTANDING" | "UNVERIFIED" | "UNAVAILABLE";

export type SyntheticCompletionEvidence = Readonly<{
  visitorId: string;
  curriculumId: string;
  curriculumVersion: string;
  moduleId: string;
  week: number;
  status: "verified";
  evidenceRef: string;
  verifiedByStaffId: string;
  verifiedAt: string;
}>;

export type DigitalDiscipleshipPassport = Readonly<{
  visitorId: string;
  curriculumId: string;
  curriculumVersion: string;
  recordedEnrollmentStageId: string;
  recordedEnrollmentWeek: number;
  cohortId: string | null;
  mentorStaffId: string | null;
  stages: readonly Readonly<{
    stageId: string;
    order: number;
    modules: readonly Readonly<{ moduleId: string; week: number; evidenceState: CompletionEvidenceState }>[];
  }>[];
  totals: Readonly<Record<CompletionEvidenceState, number>>;
}>;

export type EvidenceRead = { status: "available"; snapshot: unknown } | { status: "unavailable" };
export type EvaluatedCompletionEvidence = Readonly<{
  state: CompletionEvidenceState;
  evidenceRef: string | null;
}>;

function hasExactKeys(value: object, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

export function evaluateCompletionEvidence(
  catalog: CurriculumCatalog, enrollment: ParticipantEnrollment, read: EvidenceRead
): EvaluatedCompletionEvidence[] {
  readCurriculumCatalog(catalog);
  const all = (state: CompletionEvidenceState) => catalog.modules.map(() => ({ state, evidenceRef: null }));
  if (read.status === "unavailable") return all("UNAVAILABLE");
  const snapshot = read.snapshot;
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot) ||
      !hasExactKeys(snapshot, ["complete", "records"])) return all("UNVERIFIED");
  const value = snapshot as { complete?: unknown; records?: unknown };
  if (value.complete !== true || !Array.isArray(value.records)) return all("UNVERIFIED");

  const byWeek = new Map<number, SyntheticCompletionEvidence[]>();
  const byReference = new Map<string, number>();
  for (const item of value.records) {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        !hasExactKeys(item, [
          "visitorId", "curriculumId", "curriculumVersion", "moduleId", "week",
          "status", "evidenceRef", "verifiedByStaffId", "verifiedAt"
        ])) return all("UNVERIFIED");
    const record = item as Partial<SyntheticCompletionEvidence>;
    const module = typeof record.week === "number" && Number.isSafeInteger(record.week) && record.week >= 1
      ? catalog.modules[record.week - 1] : undefined;
    if (record.visitorId !== enrollment.visitorId || record.curriculumId !== enrollment.curriculumId ||
        record.curriculumVersion !== enrollment.curriculumVersion || record.status !== "verified" ||
        !validEnrollmentIdentifier(record.evidenceRef) || !validEnrollmentIdentifier(record.verifiedByStaffId) ||
        !validUtcTimestamp(record.verifiedAt) || !module || module.moduleId !== record.moduleId) {
      return all("UNVERIFIED");
    }
    const evidence = record as SyntheticCompletionEvidence;
    byWeek.set(evidence.week, [...(byWeek.get(evidence.week) ?? []), evidence]);
    byReference.set(evidence.evidenceRef, (byReference.get(evidence.evidenceRef) ?? 0) + 1);
  }
  return catalog.modules.map(module => {
    const records = byWeek.get(module.week) ?? [];
    if (records.length === 0) return { state: "OUTSTANDING", evidenceRef: null };
    return records.length === 1 && byReference.get(records[0].evidenceRef) === 1
      ? { state: "COMPLETED", evidenceRef: records[0].evidenceRef }
      : { state: "UNVERIFIED", evidenceRef: null };
  });
}

export function projectDigitalDiscipleshipPassport(input: {
  catalog: CurriculumCatalog;
  enrollment: ParticipantEnrollment;
  cohortId: string | null;
  mentorStaffId: string | null;
  evidence: EvidenceRead;
}): DigitalDiscipleshipPassport {
  const catalog = readCurriculumCatalog(input.catalog);
  const states = evaluateCompletionEvidence(catalog, input.enrollment, input.evidence);
  const totals: Record<CompletionEvidenceState, number> = {
    COMPLETED: 0, OUTSTANDING: 0, UNVERIFIED: 0, UNAVAILABLE: 0
  };
  const stages = catalog.stages.map(stage => ({
    stageId: stage.stageId,
    order: stage.order,
    modules: catalog.modules.filter(module => module.stageId === stage.stageId).map(module => {
      const evidenceState = states[module.week - 1].state;
      totals[evidenceState]++;
      return { moduleId: module.moduleId, week: module.week, evidenceState };
    })
  }));
  return {
    visitorId: input.enrollment.visitorId,
    curriculumId: input.enrollment.curriculumId,
    curriculumVersion: input.enrollment.curriculumVersion,
    recordedEnrollmentStageId: input.enrollment.stageId,
    recordedEnrollmentWeek: input.enrollment.week,
    cohortId: input.cohortId,
    mentorStaffId: input.mentorStaffId,
    stages,
    totals
  };
}
