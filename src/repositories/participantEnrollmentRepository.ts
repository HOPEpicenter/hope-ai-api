import type { ParticipantEnrollment } from "../domain/discipleship/participantEnrollment";
import type { StageDecision } from "../domain/discipleship/stageAdvancement";

export interface ParticipantEnrollmentRepository {
  createIfAbsent(enrollment: ParticipantEnrollment): Promise<"created" | "exists">;
  get(visitorId: string, curriculumId: string): Promise<unknown | null>;
}

export type StageDecisionReceipt = Readonly<{ decision: StageDecision; revisionAfter: number }>;

export interface StageAdvancementEnrollmentRepository extends ParticipantEnrollmentRepository {
  getForDecision(visitorId: string, curriculumId: string): Promise<unknown | null>;
  getDecision(visitorId: string, curriculumId: string, requestId: string): Promise<unknown | null>;
  recordDecision(decision: StageDecision): Promise<"recorded" | "exists" | "stale" | "missing" | "uncertain" | "review_required">;
}

type EnrollmentAggregate = {
  enrollment: ParticipantEnrollment;
  revision: number;
  decisions: StageDecisionReceipt[];
};

/** Synthetic only; a live repository must independently guarantee atomic transactions. */
export class InMemoryParticipantEnrollmentRepository implements StageAdvancementEnrollmentRepository {
  private readonly records = new Map<string, EnrollmentAggregate>();

  async createIfAbsent(enrollment: ParticipantEnrollment): Promise<"created" | "exists"> {
    const key = JSON.stringify([enrollment.visitorId, enrollment.curriculumId]);
    if (this.records.has(key)) return "exists";
    this.records.set(key, { enrollment: structuredClone(enrollment), revision: 0, decisions: [] });
    return "created";
  }

  async get(visitorId: string, curriculumId: string): Promise<ParticipantEnrollment | null> {
    const record = this.records.get(JSON.stringify([visitorId, curriculumId]));
    return record ? structuredClone(record.enrollment) : null;
  }

  async getForDecision(visitorId: string, curriculumId: string): Promise<unknown | null> {
    const record = this.records.get(JSON.stringify([visitorId, curriculumId]));
    return record ? structuredClone({ enrollment: record.enrollment, revision: record.revision }) : null;
  }

  async getDecision(visitorId: string, curriculumId: string, requestId: string): Promise<unknown | null> {
    const record = this.records.get(JSON.stringify([visitorId, curriculumId]));
    const receipt = record?.decisions.find(item => item.decision.requestId === requestId);
    return receipt ? structuredClone(receipt) : null;
  }

  async recordDecision(decision: StageDecision): Promise<"recorded" | "exists" | "stale" | "missing"> {
    const key = JSON.stringify([decision.visitorId, decision.curriculumId]);
    const record = this.records.get(key);
    if (!record) return "missing";
    if (record.decisions.some(item => item.decision.requestId === decision.requestId)) return "exists";
    if (record.revision !== decision.expectedRevision || record.enrollment.curriculumVersion !== decision.curriculumVersion ||
        record.enrollment.stageId !== decision.previousStageId || record.enrollment.week !== decision.previousWeek ||
        record.revision >= Number.MAX_SAFE_INTEGER) return "stale";
    const enrollment = decision.outcome === "APPROVE"
      ? { ...record.enrollment, stageId: decision.proposedStageId, week: decision.proposedWeek }
      : record.enrollment;
    const revision = record.revision + 1;
    const replacement: EnrollmentAggregate = structuredClone({
      enrollment, revision, decisions: [...record.decisions, { decision, revisionAfter: revision }]
    });
    this.records.set(key, replacement);
    return "recorded";
  }
}
