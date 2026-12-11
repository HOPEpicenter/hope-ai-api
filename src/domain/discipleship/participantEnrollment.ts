import { readCurriculumCatalog, readCurriculumModule, type CurriculumCatalog } from "../curriculum/curriculumCatalog";

export type ParticipantEnrollment = Readonly<{
  visitorId: string;
  curriculumId: string;
  curriculumVersion: string;
  requestId: string;
  initialStageId: string;
  stageId: string;
  week: number;
  status: "active";
  enrolledByStaffId: string;
  enrolledAt: string;
  participationAgreed: true;
  cohortId: null;
  mentorStaffId: null;
}>;

export function validEnrollmentIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

export function createParticipantEnrollment(input: {
  visitorId: string;
  requestId: string;
  enrolledByStaffId: string;
  enrolledAt: string;
  participationAgreed: boolean;
  catalog: CurriculumCatalog;
}): ParticipantEnrollment {
  if (!validEnrollmentIdentifier(input.visitorId) ||
      !validEnrollmentIdentifier(input.requestId) ||
      !validEnrollmentIdentifier(input.enrolledByStaffId) ||
      input.participationAgreed !== true ||
      !validUtcTimestamp(input.enrolledAt)) {
    throw new Error("INVALID_ENROLLMENT");
  }
  const catalog = readCurriculumCatalog(input.catalog);
  const firstModule = readCurriculumModule(catalog, 1);
  const firstStage = catalog.stages[0];
  if (!firstStage || firstStage.order !== 1 || firstStage.firstWeek !== 1 ||
      firstStage.stageId !== firstModule.stageId) {
    throw new Error("INVALID_CURRICULUM");
  }
  return Object.freeze({
    visitorId: input.visitorId,
    curriculumId: catalog.curriculumId,
    curriculumVersion: catalog.version,
    requestId: input.requestId,
    initialStageId: firstStage.stageId,
    stageId: firstStage.stageId,
    week: 1,
    status: "active",
    enrolledByStaffId: input.enrolledByStaffId,
    enrolledAt: input.enrolledAt,
    participationAgreed: true,
    cohortId: null,
    mentorStaffId: null
  });
}

export function validUtcTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function isParticipantEnrollment(value: unknown): value is ParticipantEnrollment {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<ParticipantEnrollment>;
  return validEnrollmentIdentifier(record.visitorId) &&
    typeof record.curriculumId === "string" && record.curriculumId.length > 0 &&
    record.curriculumId === record.curriculumId.trim() &&
    typeof record.curriculumVersion === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(record.curriculumVersion) &&
    validEnrollmentIdentifier(record.requestId) &&
    typeof record.initialStageId === "string" && record.initialStageId.length > 0 &&
    record.initialStageId === record.initialStageId.trim() &&
    typeof record.stageId === "string" && record.stageId.length > 0 &&
    record.stageId === record.stageId.trim() &&
    typeof record.week === "number" && Number.isSafeInteger(record.week) && record.week >= 1 &&
    record.status === "active" && validEnrollmentIdentifier(record.enrolledByStaffId) &&
    validUtcTimestamp(record.enrolledAt) && record.participationAgreed === true &&
    record.cohortId === null && record.mentorStaffId === null;
}
