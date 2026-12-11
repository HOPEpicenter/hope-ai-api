import type {
  CompletionEvidenceState,
  DigitalDiscipleshipPassport
} from "../../domain/discipleship/digitalDiscipleshipPassport";
import { validEnrollmentIdentifier } from "../../domain/discipleship/participantEnrollment";

export type PassportPresentation = Readonly<{
  curriculumVersion: DigitalDiscipleshipPassport["curriculumVersion"];
  evidence: readonly Readonly<{ label: string; state: CompletionEvidenceState }>[];
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

function isEvidenceState(value: unknown): value is CompletionEvidenceState {
  return value === "COMPLETED" || value === "OUTSTANDING" ||
    value === "UNVERIFIED" || value === "UNAVAILABLE";
}

function invalid(): never {
  throw new Error("INVALID_PASSPORT_PRESENTATION_INPUT");
}

/** Synthetic presentation only; this projection does not authorize access. */
export function projectPassportPresentation(passport: unknown): PassportPresentation | null {
  if (passport === null || passport === undefined) return null;
  if (!isRecord(passport) || !validEnrollmentIdentifier(passport.visitorId) || !isText(passport.curriculumId) ||
      typeof passport.curriculumVersion !== "string" ||
      !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(passport.curriculumVersion) ||
      !isText(passport.recordedEnrollmentStageId) ||
      typeof passport.recordedEnrollmentWeek !== "number" ||
      !Number.isSafeInteger(passport.recordedEnrollmentWeek) || passport.recordedEnrollmentWeek < 1 ||
      (passport.cohortId !== null && !validEnrollmentIdentifier(passport.cohortId)) ||
      (passport.mentorStaffId !== null && !validEnrollmentIdentifier(passport.mentorStaffId)) ||
      !isRecord(passport.totals) || !Array.isArray(passport.stages)) {
    return invalid();
  }
  const totals = passport.totals;
  const remaining = new Map<CompletionEvidenceState, number>();
  for (const state of ["COMPLETED", "OUTSTANDING", "UNVERIFIED", "UNAVAILABLE"] as const) {
    const total = totals[state];
    if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0) return invalid();
    remaining.set(state, total);
  }

  const evidence: { label: string; state: CompletionEvidenceState }[] = [];
  const stageIds = new Set<string>();
  const moduleIds = new Set<string>();
  let enrollmentBound = false;
  let nextWeek = 1;
  for (const [index, stage] of passport.stages.entries()) {
    if (!isRecord(stage) || !isText(stage.stageId) || stageIds.has(stage.stageId) ||
        stage.order !== index + 1 || !Array.isArray(stage.modules) || stage.modules.length === 0) return invalid();
    stageIds.add(stage.stageId);
    for (const module of stage.modules) {
      if (!isRecord(module) || !isText(module.moduleId) || moduleIds.has(module.moduleId) ||
          module.week !== nextWeek || !isEvidenceState(module.evidenceState)) return invalid();
      moduleIds.add(module.moduleId);
      const count = remaining.get(module.evidenceState);
      if (count === undefined || count === 0) return invalid();
      remaining.set(module.evidenceState, count - 1);
      if (stage.stageId === passport.recordedEnrollmentStageId &&
          module.week === passport.recordedEnrollmentWeek) enrollmentBound = true;
      evidence.push({ label: `Week ${module.week}`, state: module.evidenceState });
      nextWeek++;
    }
  }
  if (!enrollmentBound || [...remaining.values()].some(count => count !== 0)) {
    return invalid();
  }
  return { curriculumVersion: passport.curriculumVersion, evidence };
}
