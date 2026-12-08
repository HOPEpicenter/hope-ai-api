import { isDeepStrictEqual } from "node:util";
import {
  PUBLIC_VISITOR_SYSTEM_ORIGIN
} from "../../domain/followups/projectSixWeekVisitorFollowup";

import { assertContactWriterNotHeld, contactWriterHoldEnabled } from "../../services/followups/permanentVisitorContactWriterHold";
import { getTableClient as getHopeTableClient } from "./tableClient";
import { compareTimelineNewestFirst } from "../../shared/timeline/timelineOrdering";
import { TableClient } from "@azure/data-tables";
import { getFormationEventV1TableClient } from "./formationEventV1TableClient";
import { GlobalTimelineRepository } from "../../repositories/globalTimelineRepository";
import { logFunctionError } from "../../shared/observability/functionObservability";
import { getConnString } from "./tableClient";
import { getVisitorById } from "./visitorsRepository";
import { resolveMutationSource } from "../../services/events/resolveMutationSource";
import {
  compareEventOrder,
  shouldAdvanceEventState,
  shouldAdvanceTouchpointAt
} from "./reconciliation";
import {
  toComparableFormationProfileState
} from "../../domain/formation/projection/comparableFormationProfile";
import {
  applyStageTransition
} from "../../domain/formation/projection/applyStageTransition";
import {
  applyTouchpointTimestamp
} from "../../domain/formation/projection/applyTouchpointTimestamp";
import {
  formationMutationDispatchers
} from "../../domain/formation/projection/formationMutationDispatchers";
import {
  isStaffMutationFormationEventType,
  requireActiveFormationMutationActor
} from "../../services/authorization/formationMutationActor";
import {
  NEXT_STEP_COMPLETION_CORRECTED,
  NEXT_STEP_CORRECTION_GUARD_ROW_PREFIX,
  resolveEffectiveNextStepCompletionEvents
} from "../../domain/formation/effectiveNextStepCompletionEvents";

function normalizeAssignedTo(input: any): string | null {
  if (input === null || input === undefined) return null;

  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  return null;
}


export type FunctionFormationEventEntity = {
  partitionKey: string;
  rowKey: string;
  visitorId: string;
  type: string;
  occurredAt: string;
  recordedAt: string;
  channel?: string;
  visibility?: string;
  sensitivity?: string;
  summary?: string;
  metadata?: string;
  idempotencyKey?: string;
};

export type FunctionFormationProfileEntity = {
  partitionKey: "VISITOR";
  rowKey: string;
  visitorId: string;
  stage?: string;
  stageUpdatedAt?: string;
  stageUpdatedBy?: string;
  stageReason?: string;
  stageEventId?: string;
  assignedTo?: string | null;
  responsibleMinistryAreaId?: string;
  lastEventType?: string;
  lastEventAt?: string;
  lastActorId?: string | null;
  updatedAt?: string;
  lastServiceAttendedAt?: string;
  lastFollowupAssignedAt?: string;
  lastFollowupContactedAt?: string;
  lastFollowupOutcomeAt?: string;
  lastFollowupOutcome?: string;
  lastFollowupOutcomeNotes?: string;
  lastNextStep?: string;
  lastNextStepAt?: string;
  lastNextStepCompletedAt?: string;
  lastPrayerRequestedAt?: string;
  displayName?: string;
  groupsJson?: string;
  [k: string]: any;
};

const FORMATION_PROFILES_TABLE = process.env.FORMATION_PROFILES_TABLE || "devFormationProfiles";
const MAX_CORRECTION_REPLAY_EVENTS = 10000;

// Reserved for transaction control rows, which are not Formation events.
export { NEXT_STEP_CORRECTION_GUARD_ROW_PREFIX };

function escapeOData(value: string): string {
  return String(value ?? "").replace(/'/g, "''");
}

function normalizeIso(value: unknown, fieldName: string): string {
  const text = String(value ?? "").trim();
  if (!text) {
    throw new Error(fieldName + " is required");
  }

  const isoUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$/;
  if (!isoUtcPattern.test(text)) {
    throw new Error(fieldName + " must be a valid UTC ISO timestamp ending in Z");
  }

  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(fieldName + " must be a valid ISO timestamp");
  }

  return parsed.toISOString();
}

function asObject(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, any>;
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  const text = String(value ?? "").trim();
  if (!text) {
    throw new Error(fieldName + " is required");
  }
  return text;
}

function normalizeOptionalActorId(value: unknown): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  const text = String(value).trim();

  if (!text || text.length > 128) {
    throw new Error("source.actorId must be a string (1-128 chars) if provided");
  }

  return text;
}

function serializeGroups(entity: any): any {
  if (Array.isArray(entity?.groups)) {
    const { groups, ...rest } = entity;
    return {
      ...rest,
      groupsJson: JSON.stringify(groups),
    };
  }

  return entity;
}

function deserializeGroups(entity: any): any {
  if (entity && typeof entity.groupsJson === "string") {
    try {
      return {
        ...entity,
        groups: JSON.parse(entity.groupsJson),
      };
    } catch {
      return {
        ...entity,
        groups: [],
      };
    }
  }

  return entity;
}

const SUPPORTED_FORMATION_EVENT_TYPES = new Set([
  "FOLLOWUP_ASSIGNED",
  "FOLLOWUP_UNASSIGNED",
  "FOLLOWUP_CONTACTED",
  "FOLLOWUP_OUTCOME_RECORDED",
  "NEXT_STEP_SELECTED",
  "NEXT_STEP_COMPLETED",
  "PRAYER_REQUESTED",
  "SALVATION_RECORDED",
  "BAPTISM_RECORDED",
  "MEMBERSHIP_RECORDED",
  "GROUP_JOINED",
  "GROUP_LEFT",
]);


function validateFormationEventEnvelopeV1Strict(body: unknown): {
  v: number;
  eventId: string;
  visitorId: string;
  type: string;
  occurredAt: string;
  source: Record<string, any>;
  data: Record<string, any>;
} {
  const obj = asObject(body);

  const v = Number(obj.v);
  if (v !== 1) {
    throw new Error("v must be 1");
  }

  const eventId = requireNonEmptyString(obj.eventId, "eventId");
  const visitorId = requireNonEmptyString(obj.visitorId, "visitorId");
  const type = requireNonEmptyString(obj.type, "type");
  if (!SUPPORTED_FORMATION_EVENT_TYPES.has(type)) {
    throw new Error("type must be one of: " + Array.from(SUPPORTED_FORMATION_EVENT_TYPES).join(", "));
  }
  const occurredAt = requireNonEmptyString(obj.occurredAt, "occurredAt");

  const source = asObject(obj.source);
  const sourceSystem = requireNonEmptyString(source.system, "source.system");
  const actorId = normalizeOptionalActorId(source.actorId);

  const data = asObject(obj.data);

  if (isStaffMutationFormationEventType(type) && !actorId) {
    throw new Error(
      "source.actorId is required for staff formation mutations"
    );
  }


  if (type === "FOLLOWUP_ASSIGNED") {
    requireNonEmptyString(data.assigneeId, "data.assigneeId");
  }

  if (type === "NEXT_STEP_SELECTED" || type === "NEXT_STEP_COMPLETED") {
    requireNonEmptyString(data.nextStep, "data.nextStep");
  }

  if (type === "GROUP_JOINED" || type === "GROUP_LEFT") {
    requireNonEmptyString(data.groupId, "data.groupId");
  }

  return {
    v,
    eventId,
    visitorId,
    type,
    occurredAt,
    source: {
      ...source,
      system: sourceSystem,
      ...(actorId ? { actorId } : {})
    },
    data
  };
}

function buildEventRowKey(occurredAtIso: string, eventId: string): string {
  return occurredAtIso + "__" + String(eventId).trim();
}



function maybeSetStage(
  profile: FunctionFormationProfileEntity,
  stage: string,
  occurredAtIso: string,
  eventType: string,
  eventId: string
): void {
  applyStageTransition({
    profile: profile as any,
    stage,
    occurredAtIso,
    eventType,
    eventId
  });
}


function toComparableProfileState(profile: FunctionFormationProfileEntity | null): string {
  return toComparableFormationProfileState(profile as any);
}

function logFormationEventDecision(payload: Record<string, unknown>): void {
  console.log(JSON.stringify({
    level: "info",
    operation: "recordFormationEventV1",
    ...payload
  }));
}

export function toFormationHttpError(error: any, fallbackStatus = 400): number {
  const code = Number(error?.statusCode ?? error?.status ?? 0);
  if (code > 0) {
    return code;
  }

  const msg = String(error?.message ?? "");
  if (msg.includes("EntityAlreadyExists")) {
    return 409;
  }
  if (msg.includes("already exists")) {
    return 409;
  }
  if (msg.includes("Missing STORAGE_CONNECTION_STRING")) {
    return 500;
  }

  return fallbackStatus;
}

export function getFormationEventsTableClient(): TableClient {
  return getFormationEventV1TableClient();
}

export function getFormationProfilesTableClient(): TableClient {
  return getHopeTableClient(FORMATION_PROFILES_TABLE);
}

export async function ensureTable(client: TableClient): Promise<void> {
  try {
    await client.createTable();
  } catch (err: any) {
    const code = Number(err?.statusCode ?? err?.status ?? 0);
    if (code === 409) {
      return;
    }
    throw err;
  }
}

export async function ensureFormationTables(): Promise<void> {
  const eventsTable = getFormationEventsTableClient();
  const profilesTable = getFormationProfilesTableClient();
  await ensureTable(eventsTable);
  await ensureTable(profilesTable);
}

export async function getFormationProfileByVisitorId(
  table: TableClient,
  visitorId: string
): Promise<FunctionFormationProfileEntity | null> {
  try {
    const entity = await table.getEntity<FunctionFormationProfileEntity>("VISITOR", visitorId);
    return deserializeGroups({
      ...entity,
      partitionKey: "VISITOR",
      rowKey: visitorId,
      visitorId
    });
  } catch (err: any) {
    const code = Number(err?.statusCode ?? err?.status ?? 0);
    if (code === 404) {
      return null;
    }
    throw err;
  }
}

export async function listFormationEventsByVisitorId(
  table: TableClient,
  visitorIdOrInput: string | {
    visitorId: string;
    limit?: number;
    beforeRowKey?: string;
    sinceOccurredAt?: string;
    untilOccurredAt?: string;
  },
  input?: {
    limit?: number;
    beforeRowKey?: string;
    sinceOccurredAt?: string;
    untilOccurredAt?: string;
  }
): Promise<FunctionFormationEventEntity[]> {
  const visitorId =
    typeof visitorIdOrInput === "string"
      ? visitorIdOrInput
      : String(visitorIdOrInput.visitorId ?? "").trim();
  const resolvedInput =
    typeof visitorIdOrInput === "string"
      ? input
      : {
          limit: visitorIdOrInput.limit,
          beforeRowKey: visitorIdOrInput.beforeRowKey,
          sinceOccurredAt: visitorIdOrInput.sinceOccurredAt,
          untilOccurredAt: visitorIdOrInput.untilOccurredAt
        };
  const limit = resolvedInput?.limit ?? 50;

  const filter = resolvedInput?.beforeRowKey
    ? `PartitionKey eq '${escapeOData(visitorId)}' and RowKey lt '${escapeOData(resolvedInput!.beforeRowKey)}'`
    : `PartitionKey eq '${escapeOData(visitorId)}'`;

  const select = [
    "PartitionKey",
    "RowKey",
    "visitorId",
    "type",
    "occurredAt",
    "recordedAt",
    "channel",
    "visibility",
    "sensitivity",
    "summary",
    "metadata",
    "idempotencyKey"
  ];

  const results: FunctionFormationEventEntity[] = [];

  for await (const entity of table.listEntities<any>({
    queryOptions: { filter, select }
  })) {
    const rowKey = String(entity.rowKey ?? entity.RowKey ?? "");
    if (rowKey.startsWith(NEXT_STEP_CORRECTION_GUARD_ROW_PREFIX)) {
      continue;
    }

    results.push({
      partitionKey: entity.partitionKey ?? entity.PartitionKey,
      rowKey,
      visitorId: entity.visitorId,
      type: entity.type,
      occurredAt: entity.occurredAt,
      recordedAt: entity.recordedAt,
      channel: entity.channel,
      visibility: entity.visibility,
      sensitivity: entity.sensitivity,
      summary: entity.summary,
      metadata: entity.metadata,
      idempotencyKey: entity.idempotencyKey
    });
  }

  results.sort(compareTimelineNewestFirst);

  const filtered = results.filter((item) => {
    const occurredAt = String(item.occurredAt ?? "");
    if (resolvedInput?.sinceOccurredAt && occurredAt < resolvedInput.sinceOccurredAt) {
      return false;
    }
    if (resolvedInput?.untilOccurredAt && occurredAt > resolvedInput.untilOccurredAt) {
      return false;
    }
    return true;
  });

  return filtered.slice(0, limit);
}

export class CorrectionReplayUnavailableError extends Error {
  readonly code = "CORRECTION_REPLAY_UNAVAILABLE";

  constructor(visitorId: string) {
    super(
      `Correction-aware replay is unavailable for visitor ${visitorId} because the event history exceeds ${MAX_CORRECTION_REPLAY_EVENTS} events`
    );
  }
}

export function assertCorrectionReplayEventCount(
  visitorId: string,
  eventCount: number
): void {
  if (eventCount > MAX_CORRECTION_REPLAY_EVENTS) {
    throw new CorrectionReplayUnavailableError(visitorId);
  }
}

export async function hasNextStepCompletionCorrection(
  table: TableClient,
  visitorId: string
): Promise<boolean> {
  const filter =
    `PartitionKey eq '${escapeOData(visitorId)}' and ` +
    `type eq '${NEXT_STEP_COMPLETION_CORRECTED}'`;

  const pages = table.listEntities<any>({
    queryOptions: {
      filter,
      select: ["PartitionKey"]
    }
  }).byPage({ maxPageSize: 1 });

  const firstPage = await pages.next();
  if (!firstPage.done && firstPage.value.length > 0) {
    return true;
  }

  return false;
}

export async function readCorrectionAwareFormationEvents(
  visitorId: string
): Promise<{
  events: FunctionFormationEventEntity[] | null;
  correctionPresent: boolean;
}> {
  const eventsTable = getFormationEventsTableClient();
  await ensureTable(eventsTable);

  const correctionPresent = await hasNextStepCompletionCorrection(eventsTable, visitorId);
  if (!correctionPresent) {
    return { events: null, correctionPresent: false };
  }

  const events = await listFormationEventsByVisitorId(eventsTable, {
    visitorId,
    limit: MAX_CORRECTION_REPLAY_EVENTS + 1
  });

  assertCorrectionReplayEventCount(visitorId, events.length);

  return { events, correctionPresent: true };
}

async function applyFormationEventToProfile(params: {
  profile: FunctionFormationProfileEntity;
  visitorId: string;
  type: string;
  occurredAt: string;
  eventId: string;
  data: any;
  source: Record<string, any>;
  shouldAdvance: boolean;
}): Promise<void> {
  const { profile, visitorId, type, occurredAt, eventId, data, source, shouldAdvance } = params;

  if (shouldAdvance) {
    profile.lastEventType = type;
    profile.lastEventAt = occurredAt;
    (profile as any).lastEventId = eventId;
    (profile as any).lastSourceSystem =
      typeof source?.system === "string" ? source.system : null;
    (profile as any).lastSourceCategory =
      typeof source?.category === "string" ? source.category : null;
    (profile as any).lastActorId =
      typeof source?.actorId === "string" ? source.actorId : null;
  }

  if (type === "GROUP_JOINED") {
    const groupId = String(data.groupId ?? "").trim();
    const displayName = String(data.displayName ?? "").trim();

    if (displayName) {
      profile.displayName = displayName;
    }

    const currentGroups = Array.isArray((profile as any).groups)
      ? [...(profile as any).groups]
      : [];

    const existingIndex = currentGroups.findIndex(
      (g: any) => String(g?.groupId ?? "").trim() === groupId
    );

    const nextGroup =
      existingIndex >= 0
        ? {
            ...currentGroups[existingIndex],
            groupId,
            ...(displayName ? { displayName } : {})
          }
        : {
            groupId,
            ...(displayName ? { displayName } : {})
          };

    (profile as any).groups =
      existingIndex >= 0
        ? currentGroups.map((g: any, i: number) => (i === existingIndex ? nextGroup : g))
        : [...currentGroups, nextGroup];
  }

  if (type === "GROUP_LEFT") {
    const groupId = String(data.groupId ?? "").trim();
    const currentGroups = Array.isArray((profile as any).groups)
      ? [...(profile as any).groups]
      : [];

    (profile as any).groups = currentGroups.filter(
      (g: any) => String(g?.groupId ?? "").trim() !== groupId
    );
  }

  if (type === "FOLLOWUP_ASSIGNED") {
    const assigneeId = normalizeAssignedTo(data.assigneeId);
    if (!assigneeId) {
      throw new Error("FOLLOWUP_ASSIGNED requires data.assigneeId (string)");
    }

    const displayName = String(data.displayName ?? "").trim();
    if (displayName) {
      profile.displayName = displayName;
    } else if (!String(profile.displayName ?? "").trim()) {
      const visitor = await getVisitorById(visitorId);
      const visitorName = String(visitor?.name ?? "").trim();
      if (visitorName) {
        profile.displayName = visitorName;
      }
    }

    const previousAssignedAt = profile.lastFollowupAssignedAt;
    formationMutationDispatchers.FOLLOWUP_ASSIGNED({
      type,
      profile,
      data,
      occurredAtIso: occurredAt,
      eventId
    });
    if ((!previousAssignedAt || occurredAt >= previousAssignedAt) &&
        profile.assignedTo === assigneeId) {
      profile.responsibleMinistryAreaId =
        typeof data.responsibleMinistryAreaId === "string"
          ? data.responsibleMinistryAreaId : "";
    }
  }

  if (type === "FOLLOWUP_UNASSIGNED") {
    if (shouldAdvance) {
      profile.assignedTo = null;
      profile.responsibleMinistryAreaId = "";
    }
  }

  if (type === "FOLLOWUP_CONTACTED") {
    if (
      !profile.lastFollowupContactedAt ||
      occurredAt > profile.lastFollowupContactedAt
    ) {
      profile.lastFollowupContactedAt = occurredAt;
    }
  }

  if (type === "FOLLOWUP_OUTCOME_RECORDED") {
    const outcome = String(data.outcome ?? "").trim();
    if (!outcome) {
      throw new Error("FOLLOWUP_OUTCOME_RECORDED requires data.outcome (string)");
    }

    formationMutationDispatchers.FOLLOWUP_OUTCOME_RECORDED({
      type,
      profile,
      data,
      occurredAtIso: occurredAt,
      eventId
    });
  }

  if (type === "NEXT_STEP_SELECTED" || type === "NEXT_STEP_COMPLETED") {
    const nextStep = String(data.nextStep ?? "").trim();
    if (!nextStep) {
      throw new Error("NEXT_STEP event requires data.nextStep (string)");
    }

    formationMutationDispatchers[type]({
      type,
      profile,
      data,
      occurredAtIso: occurredAt,
      eventId
    });
  }

  if (type === "PRAYER_REQUESTED") {
    applyTouchpointTimestamp({
      profile: profile as any,
      field: "lastPrayerRequestedAt",
      occurredAtIso: occurredAt
    });
  }
}
export async function recordFormationEventV1(body: unknown) {
  return recordFormationEventV1Internal(body);
}

function sameHistoricalJson(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(
    JSON.parse(JSON.stringify(a)),
    JSON.parse(JSON.stringify(b))
  );
}

/**
 * Internal historical synchronization only.
 * The caller's envelope must exactly match data derived from
 * an existing committed six-week event.
 */
export async function recordCommittedSixWeekCareEvent(body: unknown) {
  if (!contactWriterHoldEnabled()) {
    throw new Error("Historical Care synchronization unavailable");
  }

  const envelope = validateFormationEventEnvelopeV1Strict(body);
  const visitorId = String(envelope.visitorId).trim();
  const data = asObject(envelope.data);
  const type = String(envelope.type).trim();
  const sourceId = String(data.sixWeekEventId ?? "").trim();

  const validId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

  if (!validId.test(visitorId) || !validId.test(sourceId)) {
    throw new Error("Invalid historical Care evidence");
  }

  const { SixWeekFollowupEventsRepository } =
    await import("../../repositories/sixWeekFollowupEventsRepository");

  const events = await new SixWeekFollowupEventsRepository()
    .listByVisitor(visitorId);

  const matching = events.filter(
    event => event.eventId === sourceId
  );

  if (matching.length !== 1) {
    throw new Error("Committed six-week evidence not found");
  }

  const event = matching[0];

  if (event.visitorId !== visitorId ||
      !validId.test(event.actorId) ||
      event.actorId === PUBLIC_VISITOR_SYSTEM_ORIGIN) {
    throw new Error("Invalid historical Care actor evidence");
  }

  const historical = event.type ===
    "six_week_followup.task_care_outcome_recorded";

  const tasks = historical
    ? events.filter(item =>
        item.eventId === data.sixWeekSourceTaskEventId
      )
    : [event];

  if (tasks.length !== 1) {
    throw new Error("Historical task evidence not found");
  }

  const task = tasks[0];
  const weekNumber = Number(task.data.weekNumber);

  if (task.visitorId !== visitorId ||
      task.type !== "six_week_followup.task_completed" ||
      !Number.isInteger(weekNumber) ||
      weekNumber < 1 || weekNumber > 6 ||
      !["call", "email", "in_person"].includes(
        String(task.data.contactMethod)
      ) ||
      typeof task.data.outcome !== "string" ||
      !task.data.outcome.trim()) {
    throw new Error("Committed contact evidence is invalid");
  }

  const source = resolveMutationSource({
    system: "six_week_followup",
    actorId: event.actorId
  });

  let expected: Record<string, unknown>;

  if (type === "FOLLOWUP_CONTACTED" && !historical) {
    expected = {
      v: 1,
      eventId: `${event.eventId}:care-contact`,
      visitorId,
      type,
      occurredAt: event.occurredAt,
      source,
      data: {
        method: task.data.contactMethod,
        result: task.data.outcome,
        notes: task.data.notes ?? null,
        sixWeekWeekNumber: weekNumber,
        sixWeekEventId: event.eventId
      }
    };
  } else if (type === "FOLLOWUP_OUTCOME_RECORDED" &&
             weekNumber === 6 &&
             Number(event.data.weekNumber) === 6 &&
             (event.data.careOutcome === "connected" ||
              event.data.careOutcome === "closed")) {
    const notes = [
      task.data.outcome,
      task.data.notes,
      ...(historical ? [event.data.notes] : [])
    ].map(value => String(value ?? "").trim())
      .filter(Boolean).join("\n\n");

    expected = {
      v: 1,
      eventId: `${event.eventId}:care-outcome`,
      visitorId,
      type,
      occurredAt: event.occurredAt,
      source,
      data: {
        outcome: event.data.careOutcome,
        notes,
        sixWeekWeekNumber: 6,
        sixWeekEventId: event.eventId,
        ...(historical
          ? { sixWeekSourceTaskEventId: task.eventId }
          : {})
      }
    };
  } else {
    throw new Error("Historical Care operation not supported");
  }

  if (String(envelope.eventId) !== expected.eventId ||
      normalizeIso(envelope.occurredAt, "occurredAt") !==
        expected.occurredAt ||
      !sameHistoricalJson(asObject(envelope.source), expected.source) ||
      !sameHistoricalJson(data, expected.data)) {
    throw new Error("Historical Care evidence does not match");
  }

  // This private path receives reconstructed durable evidence,
  // never an unverified caller-provided execution permission.
  return recordFormationEventV1Internal(expected, true);
}

/**
 * Synchronize an already committed Staff care assignment.
 * Reconstruct the formation event exclusively from durable
 * consent-authorized storage evidence.
 *
 * This does not authorize new contact work.
 */
export async function recordCommittedStaffCareAssignment(
  visitorId: string,
  operationId: string
) {
  if (!contactWriterHoldEnabled()) {
    throw new Error("Committed Care synchronization unavailable");
  }

  const validId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

  if (!validId.test(visitorId) ||
      !validId.test(operationId)) {
    throw new Error("Invalid committed Care reference");
  }

  const { createPermanentVisitorConsentRepository } =
    await import("../../repositories/permanentVisitorConsentRepository");

  const repository = createPermanentVisitorConsentRepository(
    getHopeTableClient("VisitorFollowupEvents"), true
  );

  const committed = await repository.readCommittedCareAssignment(
    visitorId, operationId
  );

  if (committed.status !== "found") {
    throw new Error("Committed Care assignment unavailable");
  }

  const assignment = committed.assignment;

  // Operation IDs are visitor-scoped. Include the visitor
  // reference in the formation and global timeline identity.
  const eventId =
    `care-assignment:${visitorId.length}:${visitorId}:${operationId}`;

  const expected = {
    v: 1,
    eventId,
    visitorId,
    type: "FOLLOWUP_ASSIGNED",
    occurredAt: assignment.occurredAt,
    source: resolveMutationSource({
      system: "hope-dashboard-next",
      actorId: assignment.actorId
    }),
    data: {
      assigneeId: assignment.assigneeId,
      ...(assignment.responsibleMinistryAreaId !== undefined
        ? { responsibleMinistryAreaId: assignment.responsibleMinistryAreaId } : {})
    }
  };

  const synchronized =
    await recordFormationEventV1Internal(expected, true);

  if (synchronized.profile.assignedTo !== assignment.assigneeId ||
      (synchronized.profile.responsibleMinistryAreaId || undefined) !==
        assignment.responsibleMinistryAreaId) {
    throw new Error(
      "Committed Care assignment projection requires reconciliation"
    );
  }

  return synchronized;
}

/** Historical ownership check, never a contact authorization. */
async function assertCareAssignmentNotSuperseded(
  eventsTable: TableClient,
  visitorId: string,
  occurredAt: string,
  eventId: string
): Promise<void> {
  const filter =
    `PartitionKey eq '${escapeOData(visitorId)}' and ` +
    "(type eq 'FOLLOWUP_ASSIGNED' or " +
    "type eq 'FOLLOWUP_UNASSIGNED')";

  let inspected = 0;

  for await (const row of eventsTable.listEntities<{
    visitorId: string;
    type: string;
    occurredAt: string;
    idempotencyKey: string;
  }>({
    queryOptions: { filter }
  })) {
    inspected++;

    if (inspected > 2000 ||
        row.partitionKey !== visitorId ||
        row.visitorId !== visitorId ||
        (row.type !== "FOLLOWUP_ASSIGNED" &&
         row.type !== "FOLLOWUP_UNASSIGNED") ||
        typeof row.occurredAt !== "string" ||
        !Number.isFinite(Date.parse(row.occurredAt)) ||
        typeof row.idempotencyKey !== "string" ||
        !row.idempotencyKey.trim()) {
      throw new Error(
        "Care ownership history requires reconciliation"
      );
    }

    if (compareEventOrder(
      row.occurredAt,
      row.idempotencyKey,
      occurredAt,
      eventId
    ) > 0) {
      throw new Error(
        "Historical Care assignment ownership superseded"
      );
    }
  }
}

/**
 * Read-only protected Care queue eligibility.
 * Never grants permission to execute a contact mutation.
 */
export async function mayExposeCommittedCareAssignment(
  profile: FunctionFormationProfileEntity
): Promise<boolean> {
  if (!contactWriterHoldEnabled() ||
      process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT !== "true") {
    return false;
  }

  const visitorId = profile.visitorId;
  const validId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

  if (!validId.test(visitorId) ||
      typeof profile.assignedTo !== "string" ||
      !validId.test(profile.assignedTo)) {
    return false;
  }

  const cutover =
    process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER;

  if (!cutover ||
      !Number.isFinite(Date.parse(cutover)) ||
      new Date(cutover).toISOString() !== cutover) {
    throw new Error("Care consent authority unavailable");
  }

  const { createPermanentVisitorConsentRepository } =
    await import("../../repositories/permanentVisitorConsentRepository");

  const table = getHopeTableClient("VisitorFollowupEvents");

  const authority = createPermanentVisitorConsentRepository(
    table, true
  );

  const initial = await authority.read(visitorId);

  if (initial.status === "unavailable") {
    throw new Error("Care consent authority unavailable");
  }

  if (initial.status !== "ready" ||
      initial.state.effective !== "granted" ||
      initial.state.pending !== null) {
    return false;
  }

  const prefix = "consent-v1:care-assignment:";

  const filter =
    `PartitionKey eq '${escapeOData(visitorId)}' and ` +
    `RowKey ge '${prefix}' and ` +
    "RowKey lt 'consent-v1:care-assignment;'";

  let latest: {
    operationId: string;
    occurredAt: string;
  } | null = null;

  let inspected = 0;
  let ambiguous = false;

  for await (const row of table.listEntities<{
    occurredAt: string;
    schemaVersion: number;
  }>({ queryOptions: { filter } })) {
    inspected++;

    if (inspected > 2000 ||
        row.partitionKey !== visitorId ||
        typeof row.rowKey !== "string" ||
        !row.rowKey.startsWith(prefix) ||
        row.schemaVersion !== 1 ||
        typeof row.occurredAt !== "string" ||
        !Number.isFinite(Date.parse(row.occurredAt)) ||
        new Date(row.occurredAt).toISOString() !== row.occurredAt) {
      throw new Error("Care assignment history unavailable");
    }

    const operationId = row.rowKey.slice(prefix.length);

    if (!validId.test(operationId)) {
      throw new Error("Care assignment identity unavailable");
    }

    if (!latest || row.occurredAt > latest.occurredAt) {
      latest = {
        operationId,
        occurredAt: row.occurredAt
      };

      ambiguous = false;
    } else if (row.occurredAt === latest.occurredAt) {
      // Do not guess ownership when distinct operations
      // have identical recorded timestamps.
      ambiguous = true;
    }
  }

  if (!latest || ambiguous) return false;

  const committed = await authority.readCommittedCareAssignment(
    visitorId, latest.operationId
  );

  if (committed.status !== "found") {
    throw new Error("Committed Care assignment unavailable");
  }

  const assignment = committed.assignment;

  if (assignment.occurredAt !== latest.occurredAt ||
      assignment.assigneeId !== profile.assignedTo ||
      (profile.responsibleMinistryAreaId || undefined) !==
        assignment.responsibleMinistryAreaId ||
      assignment.occurredAt !== profile.lastFollowupAssignedAt ||
      assignment.expectedRevision !== initial.state.revision) {
    return false;
  }

  const eventId =
    `care-assignment:${visitorId.length}:${visitorId}:${latest.operationId}`;

  const events = getFormationEventsTableClient();

  let event;

  try {
    event = await events.getEntity<{
      visitorId: string;
      type: string;
      occurredAt: string;
      idempotencyKey: string;
      metadata: string;
    }>(
      visitorId,
      buildEventRowKey(assignment.occurredAt, eventId)
    );
  } catch (error: any) {
    if (error?.statusCode === 404) return false;
    throw error;
  }

  const expectedMetadata = {
    source: resolveMutationSource({
      system: "hope-dashboard-next",
      actorId: assignment.actorId
    }),
    data: {
      assigneeId: assignment.assigneeId,
      ...(assignment.responsibleMinistryAreaId !== undefined
        ? { responsibleMinistryAreaId: assignment.responsibleMinistryAreaId } : {})
    }
  };

  if (event.partitionKey !== visitorId ||
      event.rowKey !==
        buildEventRowKey(assignment.occurredAt, eventId) ||
      event.visitorId !== visitorId ||
      event.type !== "FOLLOWUP_ASSIGNED" ||
      event.occurredAt !== assignment.occurredAt ||
      event.idempotencyKey !== eventId ||
      !sameHistoricalJson(
        JSON.parse(event.metadata), expectedMetadata
      )) {
    throw new Error("Care formation evidence unavailable");
  }

  try {
    await assertCareAssignmentNotSuperseded(
      events, visitorId, assignment.occurredAt, eventId
    );
  } catch (error) {
    if (error instanceof Error &&
        error.message ===
          "Historical Care assignment ownership superseded") {
      return false;
    }

    throw error;
  }

  const current = await authority.read(visitorId);

  if (current.status === "unavailable") {
    throw new Error("Care consent authority unavailable");
  }

  return current.status === "ready" &&
    current.state.effective === "granted" &&
    current.state.pending === null &&
    current.state.revision === assignment.expectedRevision;
}

async function recordFormationEventV1Internal(
  body: unknown,
  verifiedHistorical = false
): Promise<{
  accepted: boolean;
  id: string;
  visitorId: string;
  type: string;
  occurredAt: string;
  rowKey: string;
  profile: FunctionFormationProfileEntity;
}> {
  const envelope = validateFormationEventEnvelopeV1Strict(body);
  const visitorId = String(envelope.visitorId).trim();
  const eventId = String(envelope.eventId).trim();
  const type = String(envelope.type).trim();
  const occurredAt = normalizeIso(envelope.occurredAt, "occurredAt");
  const source = asObject(envelope.source);
  const data = asObject(envelope.data);

  if (!verifiedHistorical) {
    await requireActiveFormationMutationActor(
      type,
      source.actorId
    );

    assertContactWriterNotHeld("care", type, data);
  }
  const eventsTable = getFormationEventsTableClient();
  const profilesTable = getFormationProfilesTableClient();

  const rowKey = buildEventRowKey(occurredAt, eventId);

  let existingEvent: any = null;
  try {
    existingEvent = await eventsTable.getEntity<any>(visitorId, rowKey);
  } catch (err: any) {
    const code = Number(err?.statusCode ?? err?.status ?? 0);
    if (code !== 404) {
      throw err;
    }
  }

  if (!existingEvent) {
    const duplicateFilter =
      "PartitionKey eq '" + escapeOData(visitorId) + "' and idempotencyKey eq '" + escapeOData(eventId) + "'";

    for await (const entity of eventsTable.listEntities<any>({
      queryOptions: {
        filter: duplicateFilter,
        select: [
          "PartitionKey",
          "RowKey",
          "visitorId",
          "type",
          "occurredAt",
          "recordedAt",
          "channel",
          "visibility",
          "sensitivity",
          "summary",
          "metadata",
          "idempotencyKey"
        ]
      }
    })) {
      existingEvent = {
        partitionKey: entity.partitionKey ?? entity.PartitionKey,
        rowKey: entity.rowKey ?? entity.RowKey,
        visitorId: entity.visitorId,
        type: entity.type,
        occurredAt: entity.occurredAt,
        recordedAt: entity.recordedAt,
        channel: entity.channel,
        visibility: entity.visibility,
        sensitivity: entity.sensitivity,
        summary: entity.summary,
        metadata: entity.metadata,
        idempotencyKey: entity.idempotencyKey
      };
      break;
    }
  }

  if (verifiedHistorical) {
    const expectedEvent = {
      partitionKey: visitorId,
      rowKey,
      visitorId,
      type,
      occurredAt,
      recordedAt: new Date().toISOString(),
      idempotencyKey: eventId,
      metadata: JSON.stringify({ source, data }),
      channel: "api",
      summary: type
    };

    let inserted = false;

    if (!existingEvent) {
      try {
        await eventsTable.createEntity(expectedEvent);
        existingEvent = expectedEvent;
        inserted = true;
      } catch (error: any) {
        if (error?.statusCode !== 409) throw error;

        existingEvent = await eventsTable.getEntity<any>(
          visitorId, rowKey
        );
      }
    }

    if (existingEvent.partitionKey !== visitorId ||
        existingEvent.rowKey !== rowKey ||
        existingEvent.visitorId !== visitorId ||
        existingEvent.type !== type ||
        existingEvent.occurredAt !== occurredAt ||
        existingEvent.idempotencyKey !== eventId ||
        !sameHistoricalJson(
          JSON.parse(existingEvent.metadata),
          { source, data }
        )) {
      throw new Error("Conflicting historical Care record");
    }

    // Repeat the existing idempotent timeline insertion even
    // when the Care event already exists.
    await new GlobalTimelineRepository().append({
      eventId,
      visitorId,
      stream: "formation",
      type,
      occurredAt,
      summary: existingEvent.summary ?? null,
      source: resolveMutationSource({
        system: existingEvent.channel
      }).system,
      raw: {
        ...expectedEvent,
        recordedAt: existingEvent.recordedAt
      }
    });

    // Repair missing projection effects without replacing a
    // profile that changed after the read.
    const existingProfile =
      await getFormationProfileByVisitorId(
        profilesTable, visitorId
      );

    const profile: FunctionFormationProfileEntity = {
      ...(existingProfile ?? {}),
      partitionKey: "VISITOR",
      rowKey: visitorId,
      visitorId
    };

    const shouldAdvance = shouldAdvanceEventState(
      occurredAt,
      eventId,
      existingProfile?.lastEventAt,
      (existingProfile as any)?.lastEventId
    );

    if (type === "FOLLOWUP_ASSIGNED") {
      // Fail closed when a newer profile checkpoint exists.
      // A historical assignment must not restore an owner
      // after a subsequent release or replacement.
      if (!shouldAdvance) {
        throw new Error(
          "Historical Care assignment checkpoint superseded"
        );
      }

      await assertCareAssignmentNotSuperseded(
        eventsTable, visitorId, occurredAt, eventId
      );
    }

    await applyFormationEventToProfile({
      profile,
      visitorId,
      type,
      occurredAt,
      eventId,
      data,
      source,
      shouldAdvance
    });

    if (toComparableProfileState(existingProfile) !==
        toComparableProfileState(profile)) {
      profile.updatedAt = new Date().toISOString();

      const serialized = serializeGroups(profile);
      const { etag, timestamp, ...entity } = serialized;

      if (existingProfile) {
        const currentEtag = (existingProfile as any).etag;

        if (typeof currentEtag !== "string" ||
            !currentEtag || currentEtag === "*") {
          throw new Error("Historical profile checkpoint unavailable");
        }

        await profilesTable.updateEntity(
          entity, "Merge", { etag: currentEtag }
        );
      } else {
        await profilesTable.createEntity(entity);
      }
    }

    // A release may have been recorded after the initial
    // ownership check, including during the profile write.
    // Do not acknowledge a superseded assignment as successful.
    if (type === "FOLLOWUP_ASSIGNED") {
      await assertCareAssignmentNotSuperseded(
        eventsTable, visitorId, occurredAt, eventId
      );
    }

    return {
      accepted: inserted,
      id: eventId,
      visitorId,
      type,
      occurredAt,
      rowKey,
      profile
    };
  }

  if (!existingEvent) {
    const eventEntity: { partitionKey: string; rowKey: string } & Record<string, any> = {
      partitionKey: visitorId,
      rowKey,
      visitorId,
      type,
      occurredAt,
      recordedAt: new Date().toISOString(),
      idempotencyKey: eventId,
      metadata: JSON.stringify({
        source,
        data
      }),
      channel: "api",
      summary: type
    };

    try {
      await eventsTable.createEntity(eventEntity);

// --- Global Timeline Write (formation v1 path) ---
try {
  const repo = new GlobalTimelineRepository();

  await repo.append({
    eventId: eventEntity.idempotencyKey ?? eventEntity.id,
    visitorId: eventEntity.visitorId,
    stream: "formation",
    type: eventEntity.type,
    occurredAt: eventEntity.occurredAt,
    summary: eventEntity.summary ?? null,
    source: resolveMutationSource({ system: eventEntity.channel }).system,
    raw: eventEntity
  });
} catch (err: any) {
  logFunctionError(null, "recordFormationEventV1.globalTimelineAppend", err, {
    visitorId: eventEntity.visitorId,
    eventId: eventEntity.id,
    type: eventEntity.type,
    occurredAt: eventEntity.occurredAt
  });

  throw new Error(`globalTimeline append failed (v1 path): ${String(err?.message ?? err)}`);
}
// --- End Global Timeline Write ---
    } catch (err: any) {
      const code = Number(err?.statusCode ?? err?.status ?? 0);

      if (code === 409) {
        existingEvent = eventEntity;
      } else {
        throw err;
      }
    }
  }

  const existingProfile = await getFormationProfileByVisitorId(profilesTable, visitorId);
  if (existingEvent) {
    const profile: FunctionFormationProfileEntity = {
      ...(existingProfile ?? {}),
      partitionKey: "VISITOR",
      rowKey: visitorId,
      visitorId
    };

    logFormationEventDecision({
      eventId,
      visitorId,
      type,
      occurredAt,
      rowKey,
      accepted: false,
      projectionChanged: false,
      reason: "duplicate"
    });

    return {
      accepted: false,
      id: eventId,
      visitorId,
      type,
      occurredAt,
      rowKey,
      profile
    };
  }

  const profile: FunctionFormationProfileEntity = {
    ...(existingProfile ?? {}),
    partitionKey: "VISITOR",
    rowKey: visitorId,
    visitorId
  };

  const shouldAdvance = shouldAdvanceEventState(
    occurredAt,
    eventId,
    existingProfile?.lastEventAt,
    (existingProfile as any)?.lastEventId
  );

  await applyFormationEventToProfile({
    profile,
    visitorId,
    type,
    occurredAt,
    eventId,
    data,
    source,
    shouldAdvance
  });

  const beforeState = toComparableProfileState(existingProfile);
  const afterState = toComparableProfileState(profile);

  const projectionChanged = beforeState !== afterState;

  if (projectionChanged) {
    profile.updatedAt = new Date().toISOString();

    const updateMode =
      type === "FOLLOWUP_UNASSIGNED"
        ? "Replace"
        : "Merge";

    await profilesTable.upsertEntity(
      serializeGroups(profile) as any,
      updateMode
    );
  }

  logFormationEventDecision({
    eventId,
    visitorId,
    type,
    occurredAt,
    rowKey,
    accepted: true,
    projectionChanged
  });

  return {
    accepted: true,
    id: eventId,
    visitorId,
    type,
    occurredAt,
    rowKey,
    profile
  };
}

export async function deriveFormationProfileForVisitor(visitorIdInput: string): Promise<{
  visitorId: string;
  eventCount: number;
  profile: FunctionFormationProfileEntity;
}> {
  const visitorId = String(visitorIdInput ?? "").trim();
  if (!visitorId) {
    throw new Error("visitorId is required");
  }

  const eventsTable = getFormationEventsTableClient();
  await ensureTable(eventsTable);

  const correctionPresent = await hasNextStepCompletionCorrection(eventsTable, visitorId);
  const events = await listFormationEventsByVisitorId(eventsTable, {
    visitorId,
    limit: correctionPresent
      ? MAX_CORRECTION_REPLAY_EVENTS + 1
      : MAX_CORRECTION_REPLAY_EVENTS
  });

  if (correctionPresent) {
    assertCorrectionReplayEventCount(visitorId, events.length);
  }

  return deriveFormationProfileFromEvents(visitorId, events);
}

export async function deriveFormationProfileFromEvents(
  visitorIdInput: string,
  events: FunctionFormationEventEntity[]
): Promise<{
  visitorId: string;
  eventCount: number;
  profile: FunctionFormationProfileEntity;
}> {
  const visitorId = String(visitorIdInput ?? "").trim();
  if (!visitorId) {
    throw new Error("visitorId is required");
  }

  events.sort((a, b) => compareEventOrder(a.occurredAt, a.rowKey, b.occurredAt, b.rowKey));
  const effectiveEvents = resolveEffectiveNextStepCompletionEvents(events).effectiveEvents;

  const profile: FunctionFormationProfileEntity = {
    partitionKey: "VISITOR",
    rowKey: visitorId,
    visitorId
  };

  for (const event of effectiveEvents) {
    const eventId = String((event as any).id ?? event.rowKey ?? "").split("__").pop() ?? "";
    const occurredAt = String(event.occurredAt ?? "").trim();
    const type = String(event.type ?? "").trim();
    const metadata = parseMetadataJson(event.metadata) ?? {};
    const data = metadata.data ?? metadata;
    const source =
      metadata.source && typeof metadata.source === "object"
        ? metadata.source
        : {};

    const shouldAdvance = shouldAdvanceEventState(
      occurredAt,
      eventId,
      profile.lastEventAt,
      (profile as any).lastEventId
    );

    await applyFormationEventToProfile({
      profile,
      visitorId,
      type,
      occurredAt,
      eventId,
      data,
      source,
      shouldAdvance
    });
  }

  return {
    visitorId,
    eventCount: events.length,
    profile
  };
}

export async function resolveCorrectionAwareFormationProfile(
  profile: FunctionFormationProfileEntity,
  events: FunctionFormationEventEntity[]
): Promise<FunctionFormationProfileEntity> {
  if (!events.some(event => event.type === NEXT_STEP_COMPLETION_CORRECTED)) {
    return profile;
  }

  return (await deriveFormationProfileFromEvents(profile.visitorId, events)).profile;
}

async function overlayCorrectionAwareFormationProfile(
  profile: FunctionFormationProfileEntity
): Promise<FunctionFormationProfileEntity> {
  const visitorId = String(profile.visitorId ?? "").trim();
  if (!visitorId) {
    return profile;
  }

  const correctionAwareEvents = await readCorrectionAwareFormationEvents(visitorId);
  return correctionAwareEvents.events
    ? resolveCorrectionAwareFormationProfile(profile, correctionAwareEvents.events)
    : profile;
}

export async function readCorrectionAwareFormationProfile(
  table: TableClient,
  visitorId: string
): Promise<FunctionFormationProfileEntity | null> {
  const persistedProfile = await getFormationProfileByVisitorId(table, visitorId);
  return persistedProfile
    ? overlayCorrectionAwareFormationProfile(persistedProfile)
    : null;
}

export async function replaceFormationProfileAfterReplay(
  visitorId: string,
  eventCount: number,
  correctionPresent: boolean,
  replace: () => Promise<unknown>
): Promise<void> {
  if (correctionPresent) {
    assertCorrectionReplayEventCount(visitorId, eventCount);
  }

  await replace();
}

export async function auditFormationProfileForVisitor(
  visitorIdInput: string,
  options?: { repair?: boolean }
): Promise<{
  visitorId: string;
  eventCount: number;
  drifted: boolean;
  repaired: boolean;
  currentProfile: FunctionFormationProfileEntity | null;
  expectedProfile: FunctionFormationProfileEntity;
  profileBehind: boolean;
  lagMs: number | null;
  latestEventAt: string | null;
  profileLastEventAt: string | null;
  driftFields: string[];
}> {
  const visitorId = String(visitorIdInput ?? "").trim();
  if (!visitorId) {
    throw new Error("visitorId is required");
  }

  const profilesTable = getFormationProfilesTableClient();
  await ensureTable(profilesTable);

  const currentProfile = await getFormationProfileByVisitorId(profilesTable, visitorId);
  const derived = await deriveFormationProfileForVisitor(visitorId);

  const currentState = toComparableProfileState(currentProfile);
  const expectedState = toComparableProfileState(derived.profile);
  const drifted = currentState !== expectedState;

  const latestEventAt = derived.profile.lastEventAt ?? null;
  const profileLastEventAt = currentProfile?.lastEventAt ?? null;

  const latestEventTime = latestEventAt ? Date.parse(latestEventAt) : NaN;
  const profileLastEventTime = profileLastEventAt ? Date.parse(profileLastEventAt) : NaN;

  const profileBehind = Number.isFinite(latestEventTime) && (
    !Number.isFinite(profileLastEventTime) ||
    profileLastEventTime < latestEventTime
  );

  const lagMs = profileBehind && Number.isFinite(latestEventTime)
    ? latestEventTime - (Number.isFinite(profileLastEventTime) ? profileLastEventTime : 0)
    : null;

  const currentComparable = currentProfile ? JSON.parse(currentState) : {};
  const expectedComparable = JSON.parse(expectedState);

  const driftFields = Array.from(
    new Set([
      ...Object.keys(currentComparable),
      ...Object.keys(expectedComparable)
    ])
  ).filter(key => JSON.stringify(currentComparable[key] ?? null) !== JSON.stringify(expectedComparable[key] ?? null));

  let repaired = false;

  if (options?.repair === true && drifted) {
    derived.profile.updatedAt = new Date().toISOString();

    await replaceFormationProfileAfterReplay(
      visitorId,
      derived.eventCount,
      await hasNextStepCompletionCorrection(getFormationEventsTableClient(), visitorId),
      async () => profilesTable.upsertEntity(
        serializeGroups(derived.profile) as any,
        "Replace"
      )
    );

    repaired = true;

    return await auditFormationProfileForVisitor(visitorId, {
      repair: false
    }).then(result => ({
      ...result,
      repaired: true
    }));
  }

  return {
    visitorId,
    eventCount: derived.eventCount,
    drifted,
    repaired,
    currentProfile,
    expectedProfile: derived.profile,
    profileBehind,
    lagMs,
    latestEventAt,
    profileLastEventAt,
    driftFields
  };
}

export async function rebuildFormationProfileForVisitor(visitorIdInput: string): Promise<{
  visitorId: string;
  eventCount: number;
  profile: FunctionFormationProfileEntity;
}> {
  const audit = await auditFormationProfileForVisitor(visitorIdInput, { repair: true });

  return {
    visitorId: audit.visitorId,
    eventCount: audit.eventCount,
    profile: audit.expectedProfile
  };
}
function parseMetadataJson(value: unknown): any {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }

  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function matchesProfileFilters(
  profile: FunctionFormationProfileEntity,
  filters?: {
    stage?: string;
    assignedTo?: string;
    q?: string;
    segment?: string;
  }
): boolean {
  const stage = String(filters?.stage ?? "").trim();
  const assignedTo = String(filters?.assignedTo ?? "").trim();
  const q = String(filters?.q ?? "").trim().toLowerCase();

  if (stage && String(profile.stage ?? "").trim() !== stage) {
    return false;
  }

  if (assignedTo && String(profile.assignedTo ?? "").trim() !== assignedTo) {
    return false;
  }

  if (q) {
    const haystack = [
      profile.visitorId,
      profile.stage,
      profile.assignedTo,
      profile.lastEventType,
      profile.stageReason
    ]
      .map(v => String(v ?? ""))
      .join(" ")
      .toLowerCase();

    if (!haystack.includes(q)) {
      return false;
    }
  }

  return true;
}

export async function listFormationProfiles(
  table: TableClient,
  input?: {
    limit?: number;
    cursor?: string;
    stage?: string;
    assignedTo?: string;
    q?: string;
    segment?: string;
  }
): Promise<{
  items: FunctionFormationProfileEntity[];
  cursor: string | null;
}> {
  const limit = Math.max(1, Math.min(Number(input?.limit ?? 50), 200));
  const cursor = input?.cursor ? String(input.cursor) : undefined;

  const filter = cursor
    ? `PartitionKey eq 'VISITOR' and RowKey gt '${escapeOData(cursor)}'`
    : `PartitionKey eq 'VISITOR'`;

  const select = [
    "PartitionKey",
    "RowKey",
    "visitorId",
    "stage",
    "stageUpdatedAt",
    "stageUpdatedBy",
    "stageReason",
    "stageEventId",
    "assignedTo",
    "responsibleMinistryAreaId",
    "lastEventType",
    "lastEventAt",
    "updatedAt",
    "lastServiceAttendedAt",
    "lastFollowupAssignedAt",
    "lastFollowupContactedAt",
    "lastFollowupOutcomeAt",
    "lastFollowupOutcome",
    "lastFollowupOutcomeNotes",
    "lastNextStep",
    "lastNextStepAt",
    "lastNextStepCompletedAt",
    "lastPrayerRequestedAt",
    "displayName",
    "groupsJson"
  ];

  const matched: FunctionFormationProfileEntity[] = [];
  let hasMore = false

  for await (const entity of table.listEntities<any>({
    queryOptions: { filter, select }
  })) {
    const profile = deserializeGroups({
      partitionKey: "VISITOR",
      rowKey: entity.rowKey ?? entity.RowKey,
      visitorId: entity.visitorId ?? entity.rowKey ?? entity.RowKey,
      stage: entity.stage,
      stageUpdatedAt: entity.stageUpdatedAt,
      stageUpdatedBy: entity.stageUpdatedBy,
      stageReason: entity.stageReason,
      stageEventId: entity.stageEventId,
      assignedTo: entity.assignedTo,
      responsibleMinistryAreaId: entity.responsibleMinistryAreaId,
      lastEventType: entity.lastEventType,
      lastEventAt: entity.lastEventAt,
      updatedAt: entity.updatedAt,
      lastServiceAttendedAt: entity.lastServiceAttendedAt,
      lastFollowupAssignedAt: entity.lastFollowupAssignedAt,
      lastFollowupContactedAt: entity.lastFollowupContactedAt,
      lastFollowupOutcomeAt: entity.lastFollowupOutcomeAt,
      lastFollowupOutcome: entity.lastFollowupOutcome,
      lastFollowupOutcomeNotes: entity.lastFollowupOutcomeNotes,
      lastNextStep: entity.lastNextStep,
      lastNextStepAt: entity.lastNextStepAt,
      lastNextStepCompletedAt: entity.lastNextStepCompletedAt,
      lastPrayerRequestedAt: entity.lastPrayerRequestedAt,
      displayName: entity.displayName,
      groupsJson: entity.groupsJson
    }) as FunctionFormationProfileEntity;

    const correctionAwareProfile = await overlayCorrectionAwareFormationProfile(profile);

    if (!matchesProfileFilters(correctionAwareProfile, input)) {
      continue;
    }

    const segment = String(input?.segment ?? "").trim();

    if (
      segment === "connected-without-next-step" &&
      (String(correctionAwareProfile.stage ?? "").trim() !== "Connected" ||
        String(correctionAwareProfile.lastNextStepAt ?? "").trim().length > 0)
    ) {
      continue;
    }

    if (
      segment === "next-step-selected-not-completed" &&
      (String(correctionAwareProfile.lastNextStepAt ?? "").trim().length === 0 ||
        String(correctionAwareProfile.lastNextStepCompletedAt ?? "").trim().length > 0)
    ) {
      continue;
    }

    if (
      segment === "active-care-without-outcome" &&
      (String(correctionAwareProfile.assignedTo ?? "").trim().length === 0 ||
        String(correctionAwareProfile.lastFollowupOutcomeAt ?? "").trim().length > 0)
    ) {
      continue;
    }

    if (
      segment === "connected-without-care-owner" &&
      (String(correctionAwareProfile.stage ?? "").trim() !== "Connected" ||
        String(correctionAwareProfile.assignedTo ?? "").trim().length > 0)
    ) {
      continue;
    }

    matched.push(correctionAwareProfile);

    if (matched.length > limit) {
      hasMore = true
      break;
    }
  }

  const items = hasMore ? matched.slice(0, limit) : matched;
  const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].rowKey : null;

  return {
    items,
    cursor: nextCursor
  };
}
