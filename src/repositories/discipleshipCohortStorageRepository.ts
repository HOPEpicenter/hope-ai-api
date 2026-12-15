import {
  isCohortMembership, isDiscipleshipCohort,
  type CohortMembership, type DiscipleshipCohort
} from "../domain/discipleship/cohort";
import { validEnrollmentIdentifier } from "../domain/discipleship/participantEnrollment";
import type { DiscipleshipCohortRepository } from "./discipleshipCohortRepository";
import { DiscipleshipCreateOnlyTable, type DiscipleshipCreateReadTable } from "./discipleshipCreateOnlyTable";

function cohortIdentity(cohortId: string): readonly string[] {
  if (!validEnrollmentIdentifier(cohortId)) throw new Error("INVALID_COHORT_IDENTITY");
  return [cohortId];
}

function membershipIdentity(visitorId: string, curriculumId: string): readonly string[] {
  if (!validEnrollmentIdentifier(visitorId) || typeof curriculumId !== "string" ||
      !curriculumId.length || curriculumId.length > 512 || curriculumId !== curriculumId.trim() ||
      /[\u0000-\u001f\u007f]/.test(curriculumId)) throw new Error("INVALID_MEMBERSHIP_IDENTITY");
  return [visitorId, curriculumId];
}

function canonicalCohort(value: unknown): DiscipleshipCohort {
  if (!isDiscipleshipCohort(value)) throw new Error("INVALID_COHORT_RECORD");
  return {
    cohortId: value.cohortId, curriculumId: value.curriculumId, curriculumVersion: value.curriculumVersion,
    name: value.name, startDate: value.startDate,
    schedule: { dayOfWeek: value.schedule.dayOfWeek, localTime: value.schedule.localTime, timeZone: value.schedule.timeZone },
    status: value.status, leaderStaffId: value.leaderStaffId, requestId: value.requestId,
    createdByStaffId: value.createdByStaffId, createdAt: value.createdAt
  };
}

function canonicalMembership(value: unknown): CohortMembership {
  if (!isCohortMembership(value)) throw new Error("INVALID_MEMBERSHIP_RECORD");
  return {
    visitorId: value.visitorId, curriculumId: value.curriculumId, curriculumVersion: value.curriculumVersion,
    cohortId: value.cohortId, requestId: value.requestId, assignedByStaffId: value.assignedByStaffId,
    assignedAt: value.assignedAt, status: value.status
  };
}

/** Separate, create-only cohort and membership authorities; no enrollment updates. */
export class DiscipleshipCohortStorageRepository implements DiscipleshipCohortRepository {
  private readonly cohorts: DiscipleshipCreateOnlyTable<DiscipleshipCohort>;
  private readonly memberships: DiscipleshipCreateOnlyTable<CohortMembership>;

  constructor(table: DiscipleshipCreateReadTable) {
    this.cohorts = new DiscipleshipCreateOnlyTable(table, "cohort", canonicalCohort, r => cohortIdentity(r.cohortId));
    this.memberships = new DiscipleshipCreateOnlyTable(table, "cohort-membership", canonicalMembership,
      r => membershipIdentity(r.visitorId, r.curriculumId));
  }

  createCohortIfAbsent(cohort: DiscipleshipCohort): Promise<"created" | "exists"> {
    return this.cohorts.create(cohort);
  }
  async getCohort(cohortId: string): Promise<DiscipleshipCohort | null> {
    return this.cohorts.get(cohortIdentity(cohortId));
  }
  createMembershipIfAbsent(membership: CohortMembership): Promise<"created" | "exists"> {
    return this.memberships.create(membership);
  }
  async getMembership(visitorId: string, curriculumId: string): Promise<CohortMembership | null> {
    return this.memberships.get(membershipIdentity(visitorId, curriculumId));
  }
}
