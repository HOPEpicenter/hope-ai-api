import { isTerminalFollowupOutcome } from "./isTerminalFollowupOutcome";
import { mayExposeRegistrationContactWork } from "./mayExposeRegistrationContactWork";
import { paginateOffsetItems } from "../../shared/timeline/offsetPaginator";
import {
  compareBooleanDesc,
  compareIsoAsc,
  compareIsoDesc,
  compareNumberDesc
} from "../../shared/comparators/basicComparators";
import { TableClient } from "@azure/data-tables";
import { deriveFollowupPriority } from "./deriveFollowupPriority";
import { deriveEngagementRiskV1 } from "../../domain/engagement/deriveEngagementRisk.v1";
import { computeEngagementScoreV1 } from "../../domain/engagement/computeEngagementScore.v1";
import { deriveFormationState } from "../../ops/formationState";
import { EngagementsService } from "../engagements/engagementsService";
import { isSyntheticOperationalRecord } from "../ops/isSyntheticOperationalRecord";
import { isConfiguredSyntheticVisitorId } from "../visitors/isSyntheticVisitorRecord";
import { buildOperatorOwnerRef } from "../operators/operatorIdentity";
import { getVisitorById } from "../../functions/_shared/visitorsRepository";
import { readCanonicalVisitorIdentity } from "../dashboard/visitorIdentity";
import { resolveCanonicalDisplayName } from "../dashboard/resolveCanonicalDisplayName";
import type {
  FollowupAgingBucket,
  FollowupUrgency,
  OpsFollowupsQueueItem,
  OpsFollowupsQueueResult
} from "./opsFollowupsQueueContracts";

type EventState = {
  visitorId: string;
  assignedTo: string | null;
  lastFollowupAssignedAt: string | null;
  lastFollowupContactedAt: string | null;
  lastFollowupOutcomeAt: string | null;
  lastFollowupOutcome: string | null;
};

export type BuildOpsFollowupsQueueOptions = {
  eventsTable: TableClient;
  profilesTable: TableClient;
  engagementService: EngagementsService;
  limit: number;
  cursor: number;
  assignedToFilter?: string;
  visitorIdFilter?: string;
  includeResolved: boolean;
  includeSynthetic?: boolean;
  sortBy?: string;
  sortDir?: "asc" | "desc";
  enrichmentMode?: "full" | "task-preview";
};

function hoursBetween(a: string, b: string): number {
  const ams = Date.parse(a);
  const bms = Date.parse(b);
  if (Number.isNaN(ams) || Number.isNaN(bms)) return 0;
  return (bms - ams) / (1000 * 60 * 60);
}

function getEventVisitorId(e: any): string {
  return String(e?.visitorId ?? e?.partitionKey ?? e?.PartitionKey ?? "").trim();
}

function getEventOccurredAt(e: any): string | null {
  const value = String(e?.occurredAt ?? "").trim();
  return value || null;
}

function getEventAssigneeId(e: any): string {
  const metadata =
    typeof e?.metadata === "string"
      ? safeParseJson(e.metadata)
      : e?.metadata;

  return String(
    e?.assigneeId ??
      e?.["data_assigneeId"] ??
      e?.data?.assigneeId ??
      e?.metadata?.assigneeId ??
      metadata?.assigneeId ??
      metadata?.data?.assigneeId ??
      ""
  ).trim();
}

function safeParseJson(value: string): any {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}


function pickLatestIso(values: Array<string | null | undefined>): string | null {
  const normalized =
    values
      .map(v => String(v ?? "").trim())
      .filter(v => v.length > 0);

  if (normalized.length === 0) {
    return null;
  }

  return normalized.sort(compareIsoAsc).pop() ?? null;
}

function deriveQueueSignals(state: {
  assignedTo: string | null;
  lastFollowupAssignedAt: string | null;
  lastFollowupContactedAt: string | null;
  lastFollowupOutcomeAt: string | null;
  lastFollowupOutcome: string | null;
}) {
  const assignedAt = state.lastFollowupAssignedAt;
  const contactedAt = state.lastFollowupContactedAt;
  const outcomeAt = state.lastFollowupOutcomeAt;
  const assignedTo = String(state.assignedTo ?? "").trim();

  const followupResolved = !!outcomeAt && isTerminalFollowupOutcome(state.lastFollowupOutcome);

  if (!assignedAt) {
    return {
      followupResolved: false,
      resolvedForAssignment: false,
      followupReason: undefined as string | undefined,
      followupUrgency: undefined as FollowupUrgency | undefined,
      followupPriorityScore: undefined as number | undefined,
      followupAgingBucket: undefined as FollowupAgingBucket | undefined,
      followupEscalated: false,
      followupOverdue: false,
      needsFollowup: false,
    };
  }

  if (followupResolved) {
    return {
      followupResolved: true,
      resolvedForAssignment: true,
      followupReason: "FOLLOWUP_OUTCOME_RECORDED",
      followupUrgency: undefined as FollowupUrgency | undefined,
      followupPriorityScore: undefined as number | undefined,
      followupAgingBucket: undefined as FollowupAgingBucket | undefined,
      followupEscalated: false,
      followupOverdue: false,
      needsFollowup: false,
    };
  }

  const ageHours = hoursBetween(String(assignedAt), new Date().toISOString());

  let followupUrgency: FollowupUrgency;
  let followupPriorityScore: number;
  let followupAgingBucket: FollowupAgingBucket;
  let followupEscalated: boolean;
  let followupOverdue: boolean;

  if (ageHours >= 48) {
    followupUrgency = "OVERDUE";
    followupPriorityScore = 90;
    followupAgingBucket = "TWO_PLUS_DAYS";
    followupEscalated = true;
    followupOverdue = true;
  } else if (ageHours >= 24) {
    followupUrgency = "AT_RISK";
    followupPriorityScore = 60;
    followupAgingBucket = "ONE_DAY";
    followupEscalated = false;
    followupOverdue = false;
  } else {
    followupUrgency = "ON_TRACK";
    followupPriorityScore = 25;
    followupAgingBucket = "SAME_DAY";
    followupEscalated = false;
    followupOverdue = false;
  }

  const followupReason = contactedAt ? "FOLLOWUP_CONTACTED" : assignedTo ? "FOLLOWUP_ASSIGNED" : "FOLLOWUP_UNASSIGNED";

  return {
    followupResolved: false,
    resolvedForAssignment: false,
    followupReason,
    followupUrgency,
    followupPriorityScore,
    followupAgingBucket,
    followupEscalated,
    followupOverdue,
    needsFollowup: true,
  };
}

function compareQueueItems(a: OpsFollowupsQueueItem, b: OpsFollowupsQueueItem): number {
  const resolvedDiff = Number(a.followupResolved === true) - Number(b.followupResolved === true);
  if (resolvedDiff !== 0) return resolvedDiff;

  const atA = String(a.lastFollowupAssignedAt ?? "");
  const atB = String(b.lastFollowupAssignedAt ?? "");
  if (atA !== atB) return compareIsoDesc(atA, atB);

  const escalatedDiff =
    compareBooleanDesc(
      a.followupEscalated === true,
      b.followupEscalated === true
    );
  if (escalatedDiff !== 0) return escalatedDiff;

  const riskA = Number(a.engagementRiskScore ?? 0);
  const riskB = Number(b.engagementRiskScore ?? 0);
  if (riskB !== riskA) return compareNumberDesc(riskA, riskB);

  const scoreA = Number(a.followupPriorityScore ?? 0);
  const scoreB = Number(b.followupPriorityScore ?? 0);
  if (scoreB !== scoreA) return compareNumberDesc(scoreA, scoreB);

  return a.visitorId.localeCompare(b.visitorId);
}

export async function buildOpsFollowupsQueue(opts: BuildOpsFollowupsQueueOptions): Promise<OpsFollowupsQueueResult> {
  const assignedToFilter = String(opts.assignedToFilter ?? "").trim();
  const visitorIdFilter = String(opts.visitorIdFilter ?? "").trim();
  const sortBy = String(opts.sortBy ?? "").trim();
  const sortDir = opts.sortDir === "asc" ? "asc" : "desc";
  const includeResolved = opts.includeResolved === true;
  const includeSynthetic = opts.includeSynthetic === true;
  const enrichmentMode = opts.enrichmentMode === "task-preview" ? "task-preview" : "full";
  const shouldRunHeavyEnrichment = enrichmentMode === "full";
  const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit || 25)));
  const cursor = Math.max(0, Math.trunc(opts.cursor || 0));

  const stateByVisitor = new Map<string, EventState>();
  const formationProfileByVisitor = new Map<string, { displayName: string | null; stage: string | null; lastFormationEventType: string | null; lastFormationEventAt: string | null; lastActorId: string | null }>();
  const visitorIdentityByVisitor = new Map<string, { displayName: string | null; email: string | null }>();

  for await (const e of opts.eventsTable.listEntities<any>({})) {
    const type = String(e?.type ?? "").trim();
    if (
      type !== "FOLLOWUP_ASSIGNED" &&
      type !== "FOLLOWUP_UNASSIGNED" &&
      type !== "FOLLOWUP_CONTACTED" &&
      type !== "FOLLOWUP_OUTCOME_RECORDED"
    ) {
      continue;
    }

    const visitorId = getEventVisitorId(e);
    if (!visitorId) continue;

    const occurredAt = getEventOccurredAt(e);
    if (!occurredAt) continue;

    let state = stateByVisitor.get(visitorId);
    if (!state) {
      state = {
        visitorId,
        assignedTo: null,
        lastFollowupAssignedAt: null,
        lastFollowupContactedAt: null,
        lastFollowupOutcomeAt: null,
        lastFollowupOutcome: null,
      };
      stateByVisitor.set(visitorId, state);
    }

    if (type === "FOLLOWUP_ASSIGNED") {
      if (compareIsoAsc(state.lastFollowupAssignedAt, occurredAt) <= 0) {
        state.lastFollowupAssignedAt = occurredAt;
        state.assignedTo = getEventAssigneeId(e) || state.assignedTo || null;
      }
      continue;
    }

    if (type === "FOLLOWUP_UNASSIGNED") {
      if (compareIsoAsc(state.lastFollowupAssignedAt, occurredAt) <= 0) {
        state.lastFollowupAssignedAt = occurredAt;
        state.assignedTo = null;
      }
      continue;
    }

    if (type === "FOLLOWUP_CONTACTED") {
      if (compareIsoAsc(state.lastFollowupContactedAt, occurredAt) <= 0) {
        state.lastFollowupContactedAt = occurredAt;
      }
      continue;
    }

    if (type === "FOLLOWUP_OUTCOME_RECORDED") {
      if (compareIsoAsc(state.lastFollowupOutcomeAt, occurredAt) <= 0) {
        state.lastFollowupOutcomeAt = occurredAt;
        state.lastFollowupOutcome = String(
          ((e as any)?.metadata as any)?.outcome ??
          ((e as any)?.metadata as any)?.followupOutcome ??
          ""
        ).trim() || null;
      }
    }
  }

  for await (const p of opts.profilesTable.listEntities<any>({})) {
    const visitorId = String((p as any)?.rowKey ?? (p as any)?.RowKey ?? "").trim();
    if (!visitorId) continue;

    formationProfileByVisitor.set(visitorId, {
      displayName: (p as any)?.displayName ?? null,
      stage: (p as any)?.stage ?? null,
      lastFormationEventType: (p as any)?.lastEventType ?? null,
      lastFormationEventAt: (p as any)?.lastEventAt ?? null,
      lastActorId: (p as any)?.lastActorId ?? null,
    });

    if (!stateByVisitor.has(visitorId)) continue;

    const state = stateByVisitor.get(visitorId)!;
    const profileAssignedTo = String((p as any)?.assignedTo ?? "").trim();
    const profileAssignedAt = String((p as any)?.lastFollowupAssignedAt ?? "").trim() || null;
    const profileContactedAt = String((p as any)?.lastFollowupContactedAt ?? "").trim() || null;
    const profileOutcomeAt = String((p as any)?.lastFollowupOutcomeAt ?? "").trim() || null;
    const profileOutcome = String((p as any)?.lastFollowupOutcome ?? "").trim() || null;

    if (compareIsoAsc(state.lastFollowupAssignedAt, profileAssignedAt) < 0) {
      state.lastFollowupAssignedAt = profileAssignedAt;
      if (profileAssignedTo) {
        state.assignedTo = profileAssignedTo;
      }
    }
    if (compareIsoAsc(state.lastFollowupContactedAt, profileContactedAt) < 0) {
      state.lastFollowupContactedAt = profileContactedAt;
    }
    if (compareIsoAsc(state.lastFollowupOutcomeAt, profileOutcomeAt) < 0) {
      state.lastFollowupOutcomeAt = profileOutcomeAt;
      state.lastFollowupOutcome = profileOutcome;
    } else if (!state.lastFollowupOutcome && profileOutcome) {
      state.lastFollowupOutcome = profileOutcome;
    }
  }

  // Filter before identity enrichment, pagination, owner totals and stats.
  // Historical resolved work remains available through includeResolved,
  // except for explicitly configured synthetic IDs.
  for (const [visitorId, state] of stateByVisitor) {
    if (isConfiguredSyntheticVisitorId(visitorId)) {
      stateByVisitor.delete(visitorId);
      continue;
    }
    const signals = deriveQueueSignals(state);
    if (signals.needsFollowup && !signals.followupResolved &&
        !(await mayExposeRegistrationContactWork(visitorId))) {
      stateByVisitor.delete(visitorId);
    }
  }

  for (const visitorId of stateByVisitor.keys()) {
    try {
      const visitor = await getVisitorById(visitorId);
      const identity = readCanonicalVisitorIdentity(visitorId, visitor);

      visitorIdentityByVisitor.set(visitorId, {
        displayName: identity.displayName ?? null,
        email: identity.email ?? null
      });
    } catch {
      // fail safe: queue should still render
    }
  }

  const items: OpsFollowupsQueueItem[] = [];

  for (const state of stateByVisitor.values()) {
    const profile = formationProfileByVisitor.get(state.visitorId);
    const visitorIdentity = visitorIdentityByVisitor.get(state.visitorId);

    if (!includeSynthetic && isSyntheticOperationalRecord({
      visitorId: state.visitorId,
      email: visitorIdentity?.email,
      displayName: resolveCanonicalDisplayName(
        state.visitorId,
        profile?.displayName,
        visitorIdentity?.displayName
      ),
      metadata: null
    })) {
      continue;
    }

    const signals = deriveQueueSignals(state);
    if (!includeResolved && signals.followupResolved) continue;
    if (!signals.followupResolved && !signals.needsFollowup) continue;

    const ownerId = String(state.assignedTo ?? "").trim();
    if (assignedToFilter && ownerId !== assignedToFilter) continue;

    let riskLevel: string | null = null;
    let riskScore: number | null = null;
    let priorityBand: string | null = null;
    let priorityReason: string | null = null;

    if (shouldRunHeavyEnrichment) {
      try {
        const MAX_EVENTS = 500;
        const PAGE_SIZE = 100;
        const all: any[] = [];
        let engagementCursor: string | undefined = undefined;

        while (all.length < MAX_EVENTS) {
          const page = await opts.engagementService.readTimeline(state.visitorId, PAGE_SIZE, engagementCursor);
          all.push(...(page.items ?? []));
          if (!page.nextCursor) break;
          engagementCursor = page.nextCursor;
        }

        const score = computeEngagementScoreV1({
          events: all,
          windowDays: 14
        });

        const risk = deriveEngagementRiskV1({
          visitorId: state.visitorId,
          windowDays: 14,
          engaged: score.engaged,
          lastEngagedAt: score.lastEngagedAt,
          daysSinceLastEngagement: score.daysSinceLastEngagement,
          engagementCount: score.engagementCount,
          // An authoritative open follow-up assignment is itself ministry evidence, even when
          // the engagement timeline has no signals yet (e.g. brand-new visitor just assigned).
          hasPriorHistory: score.hasPriorHistory || signals.needsFollowup,
          score: score.score,
          scoreReasons: score.scoreReasons,
          needsFollowup: score.needsFollowup
        });

        const priority = deriveFollowupPriority({
          needsFollowup: signals.needsFollowup,
          riskLevel: risk.riskLevel,
          riskScore: risk.riskScore
        });

        riskLevel = risk.riskLevel;
        riskScore = risk.riskScore;
        priorityBand = priority.priorityBand;
        priorityReason = priority.priorityReason;

        const formationState = deriveFormationState({
          profile: formationProfileByVisitor.get(state.visitorId),
          signals,
          priorityBand,
          priorityReason
        });

        priorityReason = formationState.priorityReason ?? null;
      } catch {
        // fail safe: queue still returns even if enrichment fails
      }
    }

    const formationState = deriveFormationState({
      profile: formationProfileByVisitor.get(state.visitorId),
      signals,
      priorityBand,
      priorityReason
    });

    items.push({
      visitorId: state.visitorId,
      assignedTo: buildOperatorOwnerRef(ownerId),
      lastFollowupAssignedAt: state.lastFollowupAssignedAt,
      lastFollowupContactedAt: state.lastFollowupContactedAt,
      lastFollowupOutcomeAt: state.lastFollowupOutcomeAt,
      stage: formationState.stage,
      lastFormationEventType: formationState.lastFormationEventType,
      lastFormationEventAt: formationState.lastFormationEventAt,
      lastActorId: profile?.lastActorId ?? null,
      needsFollowup: signals.needsFollowup,
      followupReason: signals.followupReason,
      followupResolved: signals.followupResolved,
      resolvedForAssignment: signals.resolvedForAssignment,
      followupUrgency: formationState.effectiveFollowupUrgency,
      followupPriorityScore: signals.followupPriorityScore,
      followupAgingBucket: signals.followupAgingBucket,
      followupEscalated: formationState.effectiveFollowupEscalated,
      followupOverdue: signals.followupOverdue,
      engagementRiskLevel: riskLevel,
      engagementRiskScore: riskScore,
      priorityBand,
      priorityReason: formationState.priorityReason,
      lastActivityAt: pickLatestIso([
        state.lastFollowupOutcomeAt,
        state.lastFollowupContactedAt,
        state.lastFollowupAssignedAt
      ]),
    });
  }

  const filteredItems = items.filter((item) => {
    if (visitorIdFilter && item.visitorId !== visitorIdFilter) return false;

    const itemOwnerId = String(item.assignedTo?.ownerId ?? "").trim();
    if (assignedToFilter && itemOwnerId !== assignedToFilter) return false;

    if (!includeResolved && item.followupResolved === true) return false;

    return true;
  });

  if (!sortBy) {
    filteredItems.sort(compareQueueItems);
  } else {
    filteredItems.sort((a, b) => {
      let result = 0;

      if (sortBy === "assignedAt") {
        result = compareIsoAsc(a.lastFollowupAssignedAt ?? null, b.lastFollowupAssignedAt ?? null);
      } else if (sortBy === "urgency") {
        const urgencyRank: Record<string, number> = {
          OVERDUE: 3,
          AT_RISK: 2,
          ON_TRACK: 1,
        };
        result = compareNumberDesc(
          urgencyRank[b.followupUrgency ?? ""] ?? 0,
          urgencyRank[a.followupUrgency ?? ""] ?? 0
        );
      } else if (sortBy === "risk") {
        result = compareNumberDesc(
          Number(b.engagementRiskScore ?? 0),
          Number(a.engagementRiskScore ?? 0)
        );
      } else if (sortBy === "lastActivityAt") {
        result = compareIsoAsc(a.lastActivityAt ?? null, b.lastActivityAt ?? null);
      }

      return sortDir === "asc" ? result : -result;
    });
  }

  const page = paginateOffsetItems(filteredItems, cursor, limit);
  const pagedItems = page.items;
  const nextCursor = page.nextCursor;

  const stats = {
    total: filteredItems.length,
    resolved: filteredItems.filter((x) => x.followupResolved === true).length,
    escalated: filteredItems.filter((x) => x.followupEscalated === true).length,
    overdue: filteredItems.filter((x) => x.followupUrgency === "OVERDUE").length,
    atRisk: filteredItems.filter((x) => x.followupUrgency === "AT_RISK").length,
    onTrack: filteredItems.filter((x) => x.followupUrgency === "ON_TRACK").length,
  };

  const ownersMap = new Map<string, { ownerId: string; total: number; resolved: number; overdue: number; atRisk: number; onTrack: number }>();

  for (const item of filteredItems) {
    const ownerId = String(item?.assignedTo?.ownerId ?? "").trim();
    if (!ownerId) continue;

    if (!ownersMap.has(ownerId)) {
      ownersMap.set(ownerId, {
        ownerId,
        total: 0,
        resolved: 0,
        overdue: 0,
        atRisk: 0,
        onTrack: 0,
      });
    }

    const bucket = ownersMap.get(ownerId)!;
    bucket.total++;

    if (item.followupResolved === true) bucket.resolved++;
    else if (item.followupUrgency === "OVERDUE") bucket.overdue++;
    else if (item.followupUrgency === "AT_RISK") bucket.atRisk++;
    else if (item.followupUrgency === "ON_TRACK") bucket.onTrack++;
  }

  const owners = Array.from(ownersMap.values()).sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    return a.ownerId.localeCompare(b.ownerId);
  });

  return {
    assignedTo: assignedToFilter || null,
    cursor: String(cursor),
    visitorId: visitorIdFilter || null,
    includeResolved,
    nextCursor,
    stats,
    owners,
    items: pagedItems,
  };
}
