import { readCurriculumCatalog, readCurriculumModule, type CurriculumCatalog } from "../curriculum/curriculumCatalog";
import {
  type CompletionEvidenceState, type EvaluatedCompletionEvidence
} from "./digitalDiscipleshipPassport";
import {
  isParticipantEnrollment, validEnrollmentIdentifier, validUtcTimestamp, type ParticipantEnrollment
} from "./participantEnrollment";

export type PastoralDecisionOutcome = "APPROVE" | "DEFER" | "FURTHER_REVIEW";
export type StageDecision = Readonly<{
  requestId: string;
  visitorId: string;
  curriculumId: string;
  curriculumVersion: string;
  expectedRevision: number;
  outcome: PastoralDecisionOutcome;
  actorStaffId: string;
  decidedAt: string;
  previousStageId: string;
  previousWeek: number;
  proposedStageId: string;
  proposedWeek: number;
  evidence: readonly Readonly<{
    moduleId: string;
    week: number;
    state: CompletionEvidenceState;
    evidenceRef: string | null;
  }>[];
}>;

export function enrollmentMatchesCatalog(enrollment: unknown, catalog: CurriculumCatalog): enrollment is ParticipantEnrollment {
  if (!isParticipantEnrollment(enrollment) || enrollment.curriculumId !== catalog.curriculumId ||
      enrollment.curriculumVersion !== catalog.version || enrollment.initialStageId !== catalog.stages[0].stageId) {
    return false;
  }
  try {
    return readCurriculumModule(catalog, enrollment.week).stageId === enrollment.stageId;
  } catch {
    return false;
  }
}

export function createStageDecision(input: {
  catalog: CurriculumCatalog;
  enrollment: ParticipantEnrollment;
  requestId: string;
  expectedRevision: number;
  outcome: PastoralDecisionOutcome;
  actorStaffId: string;
  decidedAt: string;
  proposedStageId: string;
  evidence: readonly EvaluatedCompletionEvidence[];
}): StageDecision {
  const catalog = readCurriculumCatalog(input.catalog);
  if (!enrollmentMatchesCatalog(input.enrollment, catalog) ||
      !validEnrollmentIdentifier(input.requestId) || !validEnrollmentIdentifier(input.actorStaffId) ||
      !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 ||
      input.expectedRevision >= Number.MAX_SAFE_INTEGER || !validUtcTimestamp(input.decidedAt) ||
      !["APPROVE", "DEFER", "FURTHER_REVIEW"].includes(input.outcome) ||
      input.evidence.length !== catalog.modules.length) {
    throw new Error("INVALID_DECISION");
  }
  const stageIndex = catalog.stages.findIndex(stage => stage.stageId === input.enrollment.stageId);
  const nextStage = catalog.stages[stageIndex + 1];
  if (stageIndex < 0 || !nextStage || nextStage.stageId !== input.proposedStageId) {
    throw new Error("INVALID_TRANSITION");
  }
  const evidence = catalog.modules.filter(module => module.stageId === input.enrollment.stageId).map(module =>
    Object.freeze({
      moduleId: module.moduleId, week: module.week,
      state: input.evidence[module.week - 1].state, evidenceRef: input.evidence[module.week - 1].evidenceRef
    })
  );
  if (input.outcome === "APPROVE" && evidence.some(item => item.state === "UNAVAILABLE")) {
    throw new Error("EVIDENCE_UNAVAILABLE");
  }
  if (input.outcome === "APPROVE" && evidence.some(item => item.state !== "COMPLETED")) {
    throw new Error("EVIDENCE_INSUFFICIENT");
  }
  const decision: StageDecision = {
    requestId: input.requestId,
    visitorId: input.enrollment.visitorId,
    curriculumId: input.enrollment.curriculumId,
    curriculumVersion: input.enrollment.curriculumVersion,
    expectedRevision: input.expectedRevision,
    outcome: input.outcome,
    actorStaffId: input.actorStaffId,
    decidedAt: input.decidedAt,
    previousStageId: input.enrollment.stageId,
    previousWeek: input.enrollment.week,
    proposedStageId: nextStage.stageId,
    proposedWeek: nextStage.firstWeek,
    evidence: Object.freeze(evidence)
  };
  if (!isStageDecisionForCatalog(decision, catalog)) throw new Error("INVALID_DECISION");
  return Object.freeze(decision);
}

export function isStageDecisionForCatalog(value: unknown, catalog: CurriculumCatalog): value is StageDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = [
    "requestId", "visitorId", "curriculumId", "curriculumVersion", "expectedRevision", "outcome",
    "actorStaffId", "decidedAt", "previousStageId", "previousWeek", "proposedStageId", "proposedWeek", "evidence"
  ];
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.prototype.hasOwnProperty.call(value, key))) {
    return false;
  }
  const decision = value as Partial<StageDecision>;
  if (!validEnrollmentIdentifier(decision.requestId) || !validEnrollmentIdentifier(decision.visitorId) ||
      decision.curriculumId !== catalog.curriculumId || decision.curriculumVersion !== catalog.version ||
      typeof decision.expectedRevision !== "number" || !Number.isSafeInteger(decision.expectedRevision) ||
      decision.expectedRevision < 0 || decision.expectedRevision >= Number.MAX_SAFE_INTEGER ||
      (decision.outcome !== "APPROVE" && decision.outcome !== "DEFER" && decision.outcome !== "FURTHER_REVIEW") ||
      !validEnrollmentIdentifier(decision.actorStaffId) || !validUtcTimestamp(decision.decidedAt) ||
      typeof decision.previousWeek !== "number" || !Number.isSafeInteger(decision.previousWeek) ||
      !Array.isArray(decision.evidence)) return false;
  const stageIndex = catalog.stages.findIndex(stage => stage.stageId === decision.previousStageId);
  const stage = catalog.stages[stageIndex];
  const next = catalog.stages[stageIndex + 1];
  if (!stage || !next || decision.previousWeek < stage.firstWeek || decision.previousWeek > stage.lastWeek ||
      decision.proposedStageId !== next.stageId || decision.proposedWeek !== next.firstWeek) return false;
  const modules = catalog.modules.filter(module => module.stageId === stage.stageId);
  if (decision.evidence.length !== modules.length) return false;
  const references = new Set<string>();
  return decision.evidence.every((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        Object.keys(item).length !== 4 || !["moduleId", "week", "state", "evidenceRef"]
          .every(key => Object.prototype.hasOwnProperty.call(item, key)) ||
        item.moduleId !== modules[index].moduleId || item.week !== modules[index].week) return false;
    if (item.state === "COMPLETED") {
      if (!validEnrollmentIdentifier(item.evidenceRef) || references.has(item.evidenceRef)) return false;
      references.add(item.evidenceRef);
      return true;
    }
    return decision.outcome !== "APPROVE" && item.evidenceRef === null &&
      (item.state === "OUTSTANDING" || item.state === "UNVERIFIED" || item.state === "UNAVAILABLE");
  });
}
