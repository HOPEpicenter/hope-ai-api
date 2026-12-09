import { Router } from "express";
import { holdAlternateCareOwnership } from "../../services/authorization/holdAlternateCareOwnership";
import { authorizeCompositePersonRead } from "../../functions/_shared/authorizeCompositePersonRead";
import { authorizeTrustedNextStep } from "../../services/authorization/formationMutationActor";
import { requireRegistrationEventContactPermission } from "../../services/followups/requireRegistrationEventContactPermission";
import { requireApiKey } from "../../shared/auth/requireApiKey";
import { FormationEventRepository } from "../../storage/formationEventRepository";
import { recordFormationEvent } from "../../domain/formation/recordFormationEvent";
import { listFormationEventsByVisitor } from "../../storage/formation/formationEventsRepo";
import { getFormationProfilesTableClient, getFormationEventsTableClient } from "../../storage/formation/formationTables";
import { ensureTableExists } from "../../shared/storage/ensureTableExists";
import { getFormationProfile,
  listFormationProfiles, upsertFormationProfile } from "../../storage/formation/formationProfilesRepo";
import { looksLikeFormationEnvelopeV1, validateFormationEventEnvelopeV1Strict } from "../../contracts/formationEventEnvelope.v1";
import { rebuildFormationProfileForVisitor } from "../../functions/_shared/formation";
import { getVisitorById } from "../../functions/_shared/visitorsRepository";
import { buildProjectionIntegrityEnvelope } from "../../shared/integration/projectionIntegrityEnvelope";
import { buildReplayDiagnosticsEnvelope } from "../../shared/integration/replayDiagnosticsEnvelope";
import { buildFormationAnalytics } from "../../domain/formation/formation.analytics";
import { getCoachingForMember } from "../../domain/formation/formation.coaching";
import { FormationIntelligence } from "../../domain/formation/formation.intelligence";
import { buildFormationMilestones } from "../../domain/formation/formation.milestones";
import { FormationProfileIndex } from "../../domain/formation/formationProfile.index";
import { createInitialFormationProfile } from "../../domain/formation/formationProfile.projection";
import { generateFormationJourneyReport } from "../../domain/formation/formation.report";
import { buildFormationTimeline } from "../../domain/formation/formation.timeline";
import { toFormationProfileEvent } from "../visitors/createGetVisitorFormationProfileAdapter";
import { PastoralInsightsEngine } from "../../services/intelligence/pastoralInsightsEngine";

export const formationEventsRouter = Router();
formationEventsRouter.use(requireApiKey);

// Keep repo for list endpoints (paging semantics already proven)
const eventsRepo = new FormationEventRepository();

function isConflictAlreadyExists(err: any): boolean {
  const status = err?.statusCode ?? err?.status;
  const code =
    err?.details?.odataError?.code ??
    err?.details?.errorCode ??
    err?.code ??
    err?.name;

  const msg = String(err?.message ?? "");
  const msgHasAlreadyExists =
    msg.includes("EntityAlreadyExists") ||
    msg.includes("The specified entity already exists") ||
    (msg.includes("odata.error") && msg.includes("AlreadyExists"));

  return status === 409 || code === "EntityAlreadyExists" || msgHasAlreadyExists;
}

function toHttpStatus(err: any, fallback = 400): number {
  const s = err?.statusCode ?? err?.status;
  const n = typeof s === "number" ? s : parseInt(String(s ?? ""), 10);
  return Number.isFinite(n) && n >= 100 && n <= 599 ? n : fallback;
}

// POST /formation/events  (mounted under /api in src/index.ts)
// Now uses the domain recorder so we ALWAYS update FormationProfile snapshot.
formationEventsRouter.post("/formation/events", async (req, res) => {
  const body = req.body || {};
  const ownershipHold = holdAlternateCareOwnership(body.type);
  if (ownershipHold) return res.status(ownershipHold.status).set("cache-control", "no-store").json(ownershipHold.body);

  const trustedNextStep = await authorizeTrustedNextStep(req, body.type, body?.source?.actorId);
  if (trustedNextStep && !trustedNextStep.ok) {
    return res.status(trustedNextStep.status).json(trustedNextStep.body);
  }
  if (trustedNextStep) {
    const consentFailure = await requireRegistrationEventContactPermission(body.visitorId, body.type, body.data);
    if (consentFailure) {
      return res.status(consentFailure.status).json({ ok: false, error: consentFailure.error });
    }
  }

  // Backward-compatible + strict-for-v1:
  // - legacy clients can keep sending { id, visitorId, type, occurredAt, metadata }
  // - v1 envelope clients MUST send { v:1, eventId, visitorId, type, occurredAt, source:{system}, data }

  const isV1 = body && body.v === 1;
  if (isV1) {
    // Top-level v1 envelope guard (fail fast, 400, no mixed legacy fields)
    if (body.id !== undefined) {
      return res.status(400).json({ ok: false, error: "v1 envelope must not include id (use eventId)" });
    }
    if (body.metadata !== undefined) {
      return res.status(400).json({ ok: false, error: "v1 envelope must not include metadata (use data)" });
    }
    if (typeof body.eventId !== "string" || body.eventId.trim() === "") {
      return res.status(400).json({ ok: false, error: "v1 envelope requires eventId (string)" });
    }
    if (typeof body.visitorId !== "string" || body.visitorId.trim() === "") {
      return res.status(400).json({ ok: false, error: "v1 envelope requires visitorId (string)" });
    }
    if (typeof body.type !== "string" || body.type.trim() === "") {
      return res.status(400).json({ ok: false, error: "v1 envelope requires type (string)" });
    }
    if (typeof body.occurredAt !== "string" || body.occurredAt.trim() === "") {
      return res.status(400).json({ ok: false, error: "v1 envelope requires occurredAt (string ISO)" });
    }
    const system = body?.source?.system;
    if (typeof system !== "string" || system.trim() === "") {
      return res.status(400).json({ ok: false, error: "v1 envelope requires source.system (string)" });
    }
    if (body.data === null || typeof body.data !== "object" || Array.isArray(body.data)) {
      return res.status(400).json({ ok: false, error: "v1 envelope requires data (object)" });
    }
  }

  // Accept both legacy and envelope v1
    // --- REQUIRED FIELD VALIDATION (ALL MODES) ---
  if (typeof body.visitorId !== "string" || body.visitorId.trim() === "") {
    return res.status(400).json({ ok: false, error: "visitorId is required (string)" });
  }
  if (typeof body.type !== "string" || body.type.trim() === "") {
    return res.status(400).json({ ok: false, error: "type is required (string)" });
  }
  if (body.occurredAt !== undefined && typeof body.occurredAt !== "string") {
    return res.status(400).json({ ok: false, error: "occurredAt must be ISO string if provided" });
  }

  const visitorId = body.visitorId;
  const type = body.type;
  const occurredAt = body.occurredAt;

  const id = body.id ?? body.eventId;
  const metadata = body.metadata ?? body.data;
  const idempotencyKey = body.idempotencyKey ?? body.eventId;

  const {
    channel,
    visibility,
    sensitivity,
    summary,
  } = body;

  const storageConnectionString = process.env.STORAGE_CONNECTION_STRING;
  if (!storageConnectionString) {
    return res.status(500).json({ ok: false, error: "Missing STORAGE_CONNECTION_STRING" });
  }

  try {
    if (body && body.v === 1) {
      validateFormationEventEnvelopeV1Strict(body);
    }
    // recordFormationEvent writes:
    // - append-only event entity
    // - upserts FormationProfile snapshot
    const out = await recordFormationEvent(
      {
        visitorId,
        type,
        occurredAt,
        // carry these if provided
        channel,
        visibility,
        sensitivity,
        summary,
        metadata,
        idempotencyKey: id ?? idempotencyKey,
      } as any,
      { storageConnectionString }
    );

    // Ensure FormationProfile snapshot exists (required by Phase 3 milestones assert).
    const profilesTable = getFormationProfilesTableClient(storageConnectionString);
    await ensureTableExists(profilesTable);

    // Prefer the domain-produced profile if present; otherwise upsert a minimal stub.
    const profileEntity: any =
      (out as any)?.profile ??
      ({
        partitionKey: "VISITOR",
        rowKey: String(visitorId ?? "").trim(),
        visitorId: String(visitorId ?? "").trim(),
        updatedAt: new Date().toISOString(),
        lastEventAt: occurredAt ?? new Date().toISOString(),
      } as any);

    // Guarantee keys for repo upsert semantics
    if (!profileEntity.visitorId) profileEntity.visitorId = String(visitorId ?? "").trim();
    await upsertFormationProfile(profilesTable as any, profileEntity);

    // For HTTP response: preserve existing contract expected by asserts:
    // return an object that includes an "id" key when client supplied one.
    // (Your idempotency assert checks response.id === clientId.)
    return res.status(201).json({ ok: true, accepted: true, id: id ?? idempotencyKey,
      visitorId,
      type,
      occurredAt: occurredAt ?? new Date().toISOString(),
      rowKey: out.eventRowKey,
      profile: out.profile,
    });
  } catch (e: any) {
    // Idempotent retry: if client supplied an id and entity already exists, return existing.
    if ((id || idempotencyKey) && isConflictAlreadyExists(e)) {
      try {
        const existing = await eventsRepo.getByVisitorAndId(String(visitorId ?? "").trim(), String(id ?? idempotencyKey));
        if (existing) return res.status(200).json({ ok: true, ...existing });
      } catch {
        // fall through
      }
      return res.status(409).json({ ok: false, error: "EntityAlreadyExists" });
    }

    return res.status(toHttpStatus(e, 400)).json({ ok: false, error: e?.message || "Bad Request" });
  }
});

// GET /visitors/:id/formation/events?limit=&cursor=
formationEventsRouter.get("/visitors/:id/formation/events", async (req, res) => {
  try {
    const visitorId = String(req.params.id || "").trim();

    const authority = await authorizeCompositePersonRead(req);
    if (!authority.ok) return res.status(authority.status).json(authority.body);

    const storageConnectionString = process.env.STORAGE_CONNECTION_STRING;
    if (!storageConnectionString) {
      return res.status(500).json({ ok: false, error: "Missing STORAGE_CONNECTION_STRING" });
    }

    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;

    // Cursor is a RowKey (from previous response). We use it as "beforeRowKey" (older-than paging).
    const cursor = req.query.cursor ? String(req.query.cursor) : undefined;

    const eventsTable = getFormationEventsTableClient(storageConnectionString);
    await ensureTableExists(eventsTable);

    // Azure Tables lists ascending RowKey within PartitionKey (oldest -> newest).
    const fetchLimit = Math.max(500, limit * 50);

const ascAll = await listFormationEventsByVisitor(eventsTable as any, visitorId, {
  limit: fetchLimit,
  beforeRowKey: cursor,
});

  // Helper already returns newest-first; keep API payload newest-first.
    const items = ascAll.slice(0, limit)
      .map((e: any) => {
        let metadataObj: any = undefined;
        try {
          if (typeof e.metadata === "string" && e.metadata.trim()) metadataObj = JSON.parse(e.metadata);
        } catch {
          metadataObj = undefined;
        }

        return {
          // scripts historically expect "id" sometimes; prefer idempotencyKey if present
          id: e.idempotencyKey ?? e.rowKey,
          visitorId: e.visitorId,
          type: e.type,
          occurredAt: e.occurredAt,
          recordedAt: e.recordedAt,
          channel: e.channel,
          visibility: e.visibility,
          sensitivity: e.sensitivity,
          summary: e.summary,
          metadata: metadataObj,
          rowKey: e.rowKey,
        };
      });

    // Next cursor should represent "older than this" => the smallest RowKey returned (oldest in this page).
    const nextCursor =
      items.length > 0
        ? items[items.length - 1].rowKey
        : null;

    // Return both names to be extra compatible with scripts
    return res.status(200).json({ ok: true, visitorId, items, cursor: nextCursor, nextCursor });
  } catch (e: any) {
    return res.status(toHttpStatus(e, 400)).json({ ok: false, error: e?.message || "Bad Request" });
  }
});

formationEventsRouter.get("/formation/report/:memberId", async (req, res) => {
  try {
    const memberId = String(req.params.memberId ?? "").trim();
    const storageConnectionString = process.env.STORAGE_CONNECTION_STRING;
    if (!storageConnectionString) {
      return res.status(500).json({ ok: false, error: "Missing STORAGE_CONNECTION_STRING" });
    }

    const eventsTable = getFormationEventsTableClient(storageConnectionString);
    await ensureTableExists(eventsTable);
    const events = (await listFormationEventsByVisitor(eventsTable as any, memberId))
      .map((entity) => toFormationProfileEvent(entity as Record<string, unknown>, memberId))
      .filter((event): event is NonNullable<typeof event> => event !== null)
      .sort((left, right) =>
        left.occurredAt.localeCompare(right.occurredAt)
        || left.eventId.localeCompare(right.eventId)
      );
    const profileIndex = new FormationProfileIndex();
    profileIndex.replayEvents(events);
    const profile = profileIndex.getProfile(memberId)
      ?? createInitialFormationProfile(memberId);
    const timeline = buildFormationTimeline(profile, events);
    const milestones = buildFormationMilestones(timeline);
    const insights = new PastoralInsightsEngine(profileIndex).getFormationInsights(memberId);
    const recommendation = new FormationIntelligence().analyze(profile).recommendedNextStep;
    const analytics = buildFormationAnalytics({
      profiles: [profile],
      timelines: [{ memberId, items: timeline }],
      milestones: [{ memberId, milestones }]
    });
    const coaching = getCoachingForMember(
      profile,
      timeline,
      milestones,
      insights,
      recommendation
    );

    return res.json({
      ok: true,
      report: generateFormationJourneyReport({
        memberId,
        profile,
        timeline,
        milestones,
        coaching,
        analytics
      })
    });
  } catch (error: any) {
    return res.status(toHttpStatus(error, 400)).json({
      ok: false,
      error: error?.message || "Bad Request"
    });
  }
});

// GET /visitors/:id/formation/profile

/**
 * GET /formation/profiles?limit=&cursor=&stage=&assignedTo=&q=
 * Lists FormationProfile snapshots for Ops dashboard (paged).
 */
formationEventsRouter.get("/formation/profiles", async (req, res) => {
  try {
    const storageConnectionString = process.env.STORAGE_CONNECTION_STRING;
    if (!storageConnectionString) {
      return res.status(500).json({ ok: false, error: "Missing STORAGE_CONNECTION_STRING" });
    }

    const limit = req.query.limit ? parseInt(String(req.query.limit), 10) : 50;
    const cursor = req.query.cursor ? String(req.query.cursor) : undefined;

    const stage = req.query.stage ? String(req.query.stage).trim() : undefined;
    const assignedTo = req.query.assignedTo ? String(req.query.assignedTo).trim() : undefined;
    const q = req.query.q ? String(req.query.q).trim() : undefined;
    const visitorIdQ = req.query.visitorId ? String(req.query.visitorId).trim() : undefined;

    const profilesTable = getFormationProfilesTableClient(storageConnectionString);
    await ensureTableExists(profilesTable);

    let items: any[] = [];
let nextCursor: string | null = null;
let orphanProfilesExcluded = 0;

if (visitorIdQ) {
  const one = await getFormationProfile(profilesTable as any, visitorIdQ);
  // Contract: visitorId fast path returns exactly 1 item (profile may be null)
  items = one ? [one] : [];
} else {
  const out = await listFormationProfiles(profilesTable as any, {
    limit,
    cursor,
    stage,
    assignedTo,
    q,
  });
  const validatedItems: any[] = [];

  for (const item of out.items) {
    const profileVisitorId = String(item?.visitorId ?? item?.rowKey ?? "").trim();

    if (!profileVisitorId) {
      orphanProfilesExcluded++;
      continue;
    }

    const visitor = await getVisitorById(profileVisitorId);

    if (!visitor) {
      orphanProfilesExcluded++;
      continue;
    }

    validatedItems.push(item);
  }

  items = validatedItems;
  nextCursor = (out.cursor ?? null) as any;
}

    return res.status(200).json({
      ok: true,
      items,
      cursor: nextCursor,
      ...buildProjectionIntegrityEnvelope({
        orphanProfilesExcluded
      })
    });
  } catch (e: any) {
    return res.status(toHttpStatus(e, 400)).json({ ok: false, error: e?.message || "Bad Request" });
  }
});
formationEventsRouter.get("/visitors/:id/formation/profile", async (req, res) => {
  try {
    const visitorId = String(req.params.id || "").trim();
    const storageConnectionString = process.env.STORAGE_CONNECTION_STRING;
    if (!storageConnectionString) {
      return res.status(500).json({ ok: false, error: "Missing STORAGE_CONNECTION_STRING" });
    }

    const profilesTable = getFormationProfilesTableClient(storageConnectionString);
    await ensureTableExists(profilesTable);

    const profile = await getFormationProfile(profilesTable as any, visitorId);
    return res.status(200).json({ ok: true, visitorId, profile: profile ?? null });
  } catch (e: any) {
    return res.status(toHttpStatus(e, 400)).json({ ok: false, error: e?.message || "Bad Request" });
  }
});

formationEventsRouter.post("/visitors/:id/formation/profile/rebuild", async (req, res) => {
  try {
    const visitorId = String(req.params.id || "").trim();
    const result = await rebuildFormationProfileForVisitor(visitorId);

    return res.status(200).json({
      ok: true,
      visitorId: result.visitorId,
      eventCount: result.eventCount,
      profile: result.profile,
      ...buildReplayDiagnosticsEnvelope({
        eventCount: result.eventCount
      })
    });
  } catch (e: any) {
    return res.status(toHttpStatus(e, 400)).json({ ok: false, error: e?.message || "Bad Request" });
  }
});
