import { isDeepStrictEqual } from "node:util";
import { readCurriculumCatalog, type CurriculumCatalog } from "../../domain/curriculum/curriculumCatalog";
import { evaluateCompletionEvidence, type EvidenceRead } from "../../domain/discipleship/digitalDiscipleshipPassport";
import { validEnrollmentIdentifier, validUtcTimestamp } from "../../domain/discipleship/participantEnrollment";
import {
  createStageDecision, enrollmentMatchesCatalog, isStageDecisionForCatalog,
  type PastoralDecisionOutcome, type StageDecision
} from "../../domain/discipleship/stageAdvancement";
import type { StageAdvancementEnrollmentRepository } from "../../repositories/participantEnrollmentRepository";
import {
  resolveTrustedMinistryAuthorizationContext,
  type ResolveTrustedMinistryAuthorizationContextDependencies
} from "../authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

export type DecideStageAdvancementDependencies = {
  verification: EntraStaffTokenVerificationConfiguration;
  authorization: Required<ResolveTrustedMinistryAuthorizationContextDependencies>;
  enrollments: StageAdvancementEnrollmentRepository;
  catalog: CurriculumCatalog;
  readCompletionEvidence: (identity: Readonly<{
    visitorId: string; curriculumId: string; curriculumVersion: string;
  }>) => Promise<unknown>;
  now: () => string;
};

export type StageAdvancementRequest = {
  accessToken: string;
  visitorId: string;
  curriculumId: string;
  curriculumVersion: string;
  requestId: string;
  expectedRevision: number;
  expectedStageId: string;
  proposedStageId: string;
  outcome: PastoralDecisionOutcome;
};

type StageAdvancementErrorCode = "ACCESS_DENIED" | "INVALID_INPUT" | "INVALID_CURRICULUM" |
  "ENROLLMENT_UNAVAILABLE" | "CURRICULUM_MISMATCH" | "INVALID_TRANSITION" | "STALE_REVISION" |
  "EVIDENCE_UNAVAILABLE" | "EVIDENCE_INSUFFICIENT" | "RETRY_CONFLICT" | "UNAVAILABLE" | "PASTORAL_REVIEW_REQUIRED";

export class StageAdvancementError extends Error {
  constructor(readonly code: StageAdvancementErrorCode) {
    super(code);
    this.name = "StageAdvancementError";
  }
}

async function authorize(accessToken: string, dependencies: DecideStageAdvancementDependencies): Promise<string> {
  if (typeof accessToken !== "string" || !accessToken.trim() ||
      !dependencies?.authorization?.readStaffDirectory || !dependencies.authorization.resolveSigningKey ||
      !dependencies.authorization.readMinistryAreas) throw new StageAdvancementError("ACCESS_DENIED");
  try {
    const actor = await resolveTrustedMinistryAuthorizationContext(accessToken, dependencies.verification, {
      readStaffDirectory: dependencies.authorization.readStaffDirectory,
      resolveSigningKey: dependencies.authorization.resolveSigningKey,
      readMinistryAreas: async () => { throw new StageAdvancementError("ACCESS_DENIED"); }
    });
    if (actor.active === true && actor.role === "pastor" && validEnrollmentIdentifier(actor.verifiedStaffId)) {
      return actor.verifiedStaffId;
    }
  } catch {
    throw new StageAdvancementError("ACCESS_DENIED");
  }
  throw new StageAdvancementError("ACCESS_DENIED");
}

function sameRequest(decision: StageDecision, input: StageAdvancementRequest, actor: string): boolean {
  return decision.requestId === input.requestId && decision.visitorId === input.visitorId &&
    decision.curriculumId === input.curriculumId && decision.curriculumVersion === input.curriculumVersion &&
    decision.expectedRevision === input.expectedRevision && decision.outcome === input.outcome &&
    decision.actorStaffId === actor && decision.previousStageId === input.expectedStageId &&
    decision.proposedStageId === input.proposedStageId;
}

async function readReceipt(
  input: StageAdvancementRequest, actor: string, catalog: CurriculumCatalog,
  dependencies: DecideStageAdvancementDependencies, expected?: StageDecision
): Promise<StageDecision> {
  let raw: unknown;
  let current: unknown;
  try {
    raw = await dependencies.enrollments.getDecision(input.visitorId, input.curriculumId, input.requestId);
    current = await dependencies.enrollments.getForDecision(input.visitorId, input.curriculumId);
  } catch {
    throw new StageAdvancementError("UNAVAILABLE");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).length !== 2 || !("decision" in raw) || !("revisionAfter" in raw) ||
      !isStageDecisionForCatalog(raw.decision, catalog) ||
      raw.revisionAfter !== raw.decision.expectedRevision + 1) throw new StageAdvancementError("UNAVAILABLE");
  const decision = raw.decision;
  if (!sameRequest(decision, input, actor)) throw new StageAdvancementError("RETRY_CONFLICT");
  if (expected && !isDeepStrictEqual(decision, expected)) throw new StageAdvancementError("UNAVAILABLE");
  if (!current || typeof current !== "object" || Array.isArray(current) ||
      !("enrollment" in current) || !("revision" in current) ||
      !enrollmentMatchesCatalog(current.enrollment, catalog) ||
      current.enrollment.visitorId !== input.visitorId ||
      typeof current.revision !== "number" || !Number.isSafeInteger(current.revision) ||
      current.revision < decision.expectedRevision + 1) throw new StageAdvancementError("UNAVAILABLE");
  const requiredWeek = decision.outcome === "APPROVE" ? decision.proposedWeek : decision.previousWeek;
  if (current.enrollment.week < requiredWeek) throw new StageAdvancementError("UNAVAILABLE");
  return decision;
}

export async function decideStageAdvancement(
  input: StageAdvancementRequest, dependencies: DecideStageAdvancementDependencies
): Promise<{ created: boolean; decision: StageDecision }> {
  input = Object.freeze({ ...input });
  const actor = await authorize(input?.accessToken, dependencies);
  if (!validEnrollmentIdentifier(input.visitorId) || !validEnrollmentIdentifier(input.requestId) ||
      typeof input.curriculumId !== "string" || !input.curriculumId.trim() ||
      typeof input.curriculumVersion !== "string" || !input.curriculumVersion.trim() ||
      typeof input.expectedStageId !== "string" || !input.expectedStageId.trim() ||
      typeof input.proposedStageId !== "string" || !input.proposedStageId.trim() ||
      !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 ||
      input.expectedRevision >= Number.MAX_SAFE_INTEGER ||
      (input.outcome !== "APPROVE" && input.outcome !== "DEFER" && input.outcome !== "FURTHER_REVIEW")) {
    throw new StageAdvancementError("INVALID_INPUT");
  }
  let catalog: CurriculumCatalog;
  try {
    catalog = readCurriculumCatalog(dependencies.catalog);
  } catch {
    throw new StageAdvancementError("INVALID_CURRICULUM");
  }
  if (input.curriculumId !== catalog.curriculumId || input.curriculumVersion !== catalog.version) {
    throw new StageAdvancementError("CURRICULUM_MISMATCH");
  }

  let existing: unknown;
  try {
    existing = await dependencies.enrollments.getDecision(input.visitorId, input.curriculumId, input.requestId);
  } catch {
    throw new StageAdvancementError("UNAVAILABLE");
  }
  if (existing !== null) {
    return { created: false, decision: await readReceipt(input, actor, catalog, dependencies) };
  }

  let raw: unknown;
  try {
    raw = await dependencies.enrollments.getForDecision(input.visitorId, input.curriculumId);
  } catch {
    throw new StageAdvancementError("UNAVAILABLE");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("enrollment" in raw) || !("revision" in raw) ||
      !enrollmentMatchesCatalog(raw.enrollment, catalog) || raw.enrollment.visitorId !== input.visitorId ||
      typeof raw.revision !== "number" || !Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    throw new StageAdvancementError("ENROLLMENT_UNAVAILABLE");
  }
  if (raw.revision !== input.expectedRevision || raw.enrollment.stageId !== input.expectedStageId) {
    try {
      existing = await dependencies.enrollments.getDecision(input.visitorId, input.curriculumId, input.requestId);
    } catch {
      throw new StageAdvancementError("UNAVAILABLE");
    }
    if (existing !== null) {
      return { created: false, decision: await readReceipt(input, actor, catalog, dependencies) };
    }
    throw new StageAdvancementError("STALE_REVISION");
  }
  const enrollment = Object.freeze({ ...raw.enrollment });
  const stageIndex = catalog.stages.findIndex(stage => stage.stageId === enrollment.stageId);
  if (!catalog.stages[stageIndex + 1] || catalog.stages[stageIndex + 1].stageId !== input.proposedStageId) {
    throw new StageAdvancementError("INVALID_TRANSITION");
  }
  let evidence: EvidenceRead;
  try {
    const snapshot = await dependencies.readCompletionEvidence(Object.freeze({
      visitorId: enrollment.visitorId, curriculumId: enrollment.curriculumId, curriculumVersion: enrollment.curriculumVersion
    }));
    evidence = { status: "available", snapshot: structuredClone(snapshot) };
  } catch {
    evidence = { status: "unavailable" };
  }
  const evaluated = evaluateCompletionEvidence(catalog, enrollment, evidence);
  let decidedAt: string;
  try {
    decidedAt = dependencies.now();
  } catch {
    throw new StageAdvancementError("UNAVAILABLE");
  }
  if (!validUtcTimestamp(decidedAt)) throw new StageAdvancementError("UNAVAILABLE");
  let decision: StageDecision;
  try {
    decision = createStageDecision({
      catalog, enrollment, requestId: input.requestId, expectedRevision: input.expectedRevision,
      outcome: input.outcome, actorStaffId: actor, decidedAt, proposedStageId: input.proposedStageId,
      evidence: evaluated
    });
  } catch (error) {
    if (error instanceof Error && (error.message === "EVIDENCE_UNAVAILABLE" || error.message === "EVIDENCE_INSUFFICIENT")) {
      try {
        existing = await dependencies.enrollments.getDecision(input.visitorId, input.curriculumId, input.requestId);
      } catch {
        throw new StageAdvancementError("UNAVAILABLE");
      }
      if (existing !== null) {
        return { created: false, decision: await readReceipt(input, actor, catalog, dependencies) };
      }
      throw new StageAdvancementError(error.message);
    }
    throw new StageAdvancementError("UNAVAILABLE");
  }
  let result: "recorded" | "exists" | "stale" | "missing" | "uncertain" | "review_required";
  try {
    result = await dependencies.enrollments.recordDecision(decision);
  } catch {
    result = "uncertain";
  }
  if (result === "recorded") return { created: true, decision };
  if (result === "review_required") throw new StageAdvancementError("PASTORAL_REVIEW_REQUIRED");
  if (result === "stale") throw new StageAdvancementError("STALE_REVISION");
  if (result !== "exists" && result !== "uncertain") throw new StageAdvancementError("UNAVAILABLE");
  return {
    created: false,
    decision: await readReceipt(input, actor, catalog, dependencies, result === "uncertain" ? decision : undefined)
  };
}
