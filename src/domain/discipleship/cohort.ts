import { readCurriculumCatalog, type CurriculumCatalog } from "../curriculum/curriculumCatalog";
import { validEnrollmentIdentifier, validUtcTimestamp } from "./participantEnrollment";

export type CohortSchedule = Readonly<{
  dayOfWeek: number;
  localTime: string;
  timeZone: string;
}>;

export type DiscipleshipCohort = Readonly<{
  cohortId: string;
  curriculumId: string;
  curriculumVersion: string;
  name: string;
  startDate: string;
  schedule: CohortSchedule;
  status: "planned" | "active";
  leaderStaffId: string;
  requestId: string;
  createdByStaffId: string;
  createdAt: string;
}>;

export type CohortMembership = Readonly<{
  visitorId: string;
  curriculumId: string;
  curriculumVersion: string;
  cohortId: string;
  requestId: string;
  assignedByStaffId: string;
  assignedAt: string;
  status: "active";
}>;

function validText(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value);
}

function validDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validSchedule(value: unknown): value is CohortSchedule {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const schedule = value as Partial<CohortSchedule>;
  if (Object.keys(value).length !== 3 ||
      typeof schedule.dayOfWeek !== "number" || !Number.isInteger(schedule.dayOfWeek) ||
      schedule.dayOfWeek < 0 || schedule.dayOfWeek > 6 ||
      typeof schedule.localTime !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(schedule.localTime) ||
      !validText(schedule.timeZone, 128)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: schedule.timeZone });
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

function validVersion(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value);
}

export function isDiscipleshipCohort(value: unknown): value is DiscipleshipCohort {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const cohort = value as Partial<DiscipleshipCohort>;
  return validEnrollmentIdentifier(cohort.cohortId) && validText(cohort.curriculumId, 512) &&
    validVersion(cohort.curriculumVersion) && validText(cohort.name, 160) &&
    validDate(cohort.startDate) && validSchedule(cohort.schedule) &&
    (cohort.status === "planned" || cohort.status === "active") &&
    validEnrollmentIdentifier(cohort.leaderStaffId) && validEnrollmentIdentifier(cohort.requestId) &&
    validEnrollmentIdentifier(cohort.createdByStaffId) && validUtcTimestamp(cohort.createdAt);
}

export function createDiscipleshipCohort(input: {
  cohortId: string;
  name: string;
  startDate: string;
  schedule: CohortSchedule;
  status: "planned" | "active";
  leaderStaffId: string;
  requestId: string;
  createdByStaffId: string;
  createdAt: string;
  catalog: CurriculumCatalog;
}): DiscipleshipCohort {
  const catalog = readCurriculumCatalog(input.catalog);
  const cohort = {
    cohortId: input.cohortId, curriculumId: catalog.curriculumId, curriculumVersion: catalog.version,
    name: input.name, startDate: input.startDate, schedule: input.schedule, status: input.status,
    leaderStaffId: input.leaderStaffId, requestId: input.requestId,
    createdByStaffId: input.createdByStaffId, createdAt: input.createdAt
  };
  if (!isDiscipleshipCohort(cohort)) throw new Error("INVALID_COHORT");
  return Object.freeze({ ...cohort, schedule: Object.freeze({ ...cohort.schedule }) });
}

export function isCohortMembership(value: unknown): value is CohortMembership {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const membership = value as Partial<CohortMembership>;
  return validEnrollmentIdentifier(membership.visitorId) && validText(membership.curriculumId, 512) &&
    validVersion(membership.curriculumVersion) && validEnrollmentIdentifier(membership.cohortId) &&
    validEnrollmentIdentifier(membership.requestId) && validEnrollmentIdentifier(membership.assignedByStaffId) &&
    validUtcTimestamp(membership.assignedAt) && membership.status === "active";
}
