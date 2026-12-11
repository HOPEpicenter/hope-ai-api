import type { CohortMembership, DiscipleshipCohort } from "../domain/discipleship/cohort";

export interface DiscipleshipCohortRepository {
  createCohortIfAbsent(cohort: DiscipleshipCohort): Promise<"created" | "exists">;
  getCohort(cohortId: string): Promise<unknown | null>;
  createMembershipIfAbsent(membership: CohortMembership): Promise<"created" | "exists">;
  getMembership(visitorId: string, curriculumId: string): Promise<unknown | null>;
}

/** Synthetic only; future persistent implementations must provide atomic uniqueness. */
export class InMemoryDiscipleshipCohortRepository implements DiscipleshipCohortRepository {
  private readonly cohorts = new Map<string, DiscipleshipCohort>();
  private readonly memberships = new Map<string, CohortMembership>();

  async createCohortIfAbsent(cohort: DiscipleshipCohort): Promise<"created" | "exists"> {
    if (this.cohorts.has(cohort.cohortId)) return "exists";
    this.cohorts.set(cohort.cohortId, structuredClone(cohort));
    return "created";
  }

  async getCohort(cohortId: string): Promise<DiscipleshipCohort | null> {
    const cohort = this.cohorts.get(cohortId);
    return cohort ? structuredClone(cohort) : null;
  }

  async createMembershipIfAbsent(membership: CohortMembership): Promise<"created" | "exists"> {
    const key = JSON.stringify([membership.visitorId, membership.curriculumId]);
    if (this.memberships.has(key)) return "exists";
    this.memberships.set(key, structuredClone(membership));
    return "created";
  }

  async getMembership(visitorId: string, curriculumId: string): Promise<CohortMembership | null> {
    const membership = this.memberships.get(JSON.stringify([visitorId, curriculumId]));
    return membership ? structuredClone(membership) : null;
  }
}
