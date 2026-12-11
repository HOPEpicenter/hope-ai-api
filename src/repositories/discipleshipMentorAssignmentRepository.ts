import type { MentorAssignment } from "../domain/discipleship/mentorAssignment";

export interface DiscipleshipMentorAssignmentRepository {
  createIfAbsent(assignment: MentorAssignment): Promise<"created" | "exists">;
  get(visitorId: string, curriculumId: string): Promise<unknown | null>;
}

/** Synthetic only; future persistent implementations must provide atomic uniqueness. */
export class InMemoryDiscipleshipMentorAssignmentRepository implements DiscipleshipMentorAssignmentRepository {
  private readonly assignments = new Map<string, MentorAssignment>();

  async createIfAbsent(assignment: MentorAssignment): Promise<"created" | "exists"> {
    const key = JSON.stringify([assignment.visitorId, assignment.curriculumId]);
    if (this.assignments.has(key)) return "exists";
    this.assignments.set(key, structuredClone(assignment));
    return "created";
  }

  async get(visitorId: string, curriculumId: string): Promise<MentorAssignment | null> {
    const assignment = this.assignments.get(JSON.stringify([visitorId, curriculumId]));
    return assignment ? structuredClone(assignment) : null;
  }
}
