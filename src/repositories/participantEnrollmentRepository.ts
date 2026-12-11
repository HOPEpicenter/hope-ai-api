import type { ParticipantEnrollment } from "../domain/discipleship/participantEnrollment";

export interface ParticipantEnrollmentRepository {
  createIfAbsent(enrollment: ParticipantEnrollment): Promise<"created" | "exists">;
  get(visitorId: string, curriculumId: string): Promise<unknown | null>;
}

/** Synthetic only; a live repository must independently guarantee atomic creation. */
export class InMemoryParticipantEnrollmentRepository implements ParticipantEnrollmentRepository {
  private readonly records = new Map<string, ParticipantEnrollment>();

  async createIfAbsent(enrollment: ParticipantEnrollment): Promise<"created" | "exists"> {
    const key = JSON.stringify([enrollment.visitorId, enrollment.curriculumId]);
    if (this.records.has(key)) return "exists";
    this.records.set(key, structuredClone(enrollment));
    return "created";
  }

  async get(visitorId: string, curriculumId: string): Promise<ParticipantEnrollment | null> {
    const record = this.records.get(JSON.stringify([visitorId, curriculumId]));
    return record ? structuredClone(record) : null;
  }
}
