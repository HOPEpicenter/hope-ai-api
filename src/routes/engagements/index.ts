import { Router } from "express";
import { EngagementEventsRepository } from "../../repositories/engagementEventsRepository";
import { EngagementsService } from "../../services/engagements/engagementsService";
import { engagementsStatusRouter } from "./status";
import { engagementsAnalyticsRouter } from "./analytics";
import { engagementsScoreRouter } from "./score";
import { engagementsEventsRouter } from "./events";
import { engagementsTimelineRouter } from "./timeline";
import { engagementsRiskRouter } from "./risk";
import { requireApiKey } from "../../shared/auth/requireApiKey";
import { EngagementRepository } from "../../storage/engagementRepository";
import { EngagementSummaryRepository } from "../../storage/engagementSummaryRepository";
import { holdAlternateCareOwnership } from "../../services/authorization/holdAlternateCareOwnership";
import { authorizeTrustedNextStep } from "../../services/authorization/formationMutationActor";
import { requireRegistrationEventContactPermission } from "../../services/followups/requireRegistrationEventContactPermission";

export const engagementsRouter = Router();

const timelineService = new EngagementsService(new EngagementEventsRepository());

engagementsRouter.use(requireApiKey);

let engagementRepo: EngagementRepository | undefined;
let engagementSummaryRepo: EngagementSummaryRepository | undefined;

// POST /api/engagements
// body: { visitorId, type, channel?, notes?, note?, occurredAt?, id? }
engagementsRouter.post("/engagements", async (req, res) => {
  try {
    const { id, visitorId, type, channel, notes, occurredAt } = req.body ?? {};
    const ownershipHold = holdAlternateCareOwnership(type);
    if (ownershipHold) return res.status(ownershipHold.status).set("cache-control", "no-store").json(ownershipHold.body);

    const trustedNextStep = await authorizeTrustedNextStep(req, type, req.body?.source?.actorId);
    if (trustedNextStep && !trustedNextStep.ok) return res.status(trustedNextStep.status).json(trustedNextStep.body);
    if (trustedNextStep) {
      const failure = await requireRegistrationEventContactPermission(visitorId, type, req.body?.data);
      if (failure) return res.status(failure.status).json({ ok: false, error: failure.error });
    }

    if (!visitorId || typeof visitorId !== "string") {
      return res.status(400).json({ ok: false, error: "visitorId is required" });
    }
    if (!type || typeof type !== "string") {
      return res.status(400).json({ ok: false, error: "type is required" });
    }

    const notesFinal = (((notes ?? (req.body as any)?.note) ?? "") as any).toString();
    const channelFinal = ((channel ?? "") as any).toString();
    const occurredAtFinal =
      occurredAt ? new Date(occurredAt).toISOString() : new Date().toISOString();

    const created = await (engagementRepo ??= new EngagementRepository()).create({
      id,
      visitorId,
      type,
      channel: channelFinal,
      notes: notesFinal,
      occurredAt: occurredAtFinal,
    });

    return res.status(201).json(created);
  } catch (e: any) {
    console.error("[engagements] POST /engagements failed", e);
    return res.status(500).json({ ok: false, error: "internal_error" });
  }
});

// GET /api/visitors/:id/engagements?limit=50&cursor=...  (legacy; prefer /engagements/timeline or /visitors/:id/engagements/v1)
engagementsRouter.get("/visitors/:id/engagements", async (req, res) => {
  try {
    const visitorId = req.params.id;
    const limitRaw = (req.query.limit as any) ?? "50";
    const cursor = (req.query.cursor as any) ?? undefined;

    const limit = Math.max(1, Math.min(parseInt(limitRaw, 10) || 50, 200));
    const items = await (engagementRepo ??= new EngagementRepository()).listByVisitor(visitorId, limit, cursor);

    const nextCursor =
      items.length > 0 && items.length >= limit
        ? `${items[items.length - 1].occurredAt}_${items[items.length - 1].id}`
        : "";

    return res.status(200).json({ ok: true, visitorId, items, cursor: nextCursor });
  } catch (e: any) {
    console.error("[engagements] GET /visitors/:id/engagements failed", e);
    return res.status(500).json({ ok: false, error: "internal_error" });
  }
});

// GET /api/visitors/:id/engagements/v1?limit=50&cursor=...
// Canonical timeline read contract v1 (delegates to EngagementsService.readTimeline)
engagementsRouter.get("/visitors/:id/engagements/v1", async (req, res) => {
  try {
    const visitorId = req.params.id;

    const limitRaw = (req.query.limit as any) ?? "50";
    const cursorRaw = (req.query.cursor as any) ?? undefined;

    const limit = Math.max(1, Math.min(parseInt(String(limitRaw), 10) || 50, 200));
    const cursor = cursorRaw ? String(cursorRaw) : undefined;

    const page = await timelineService.readTimeline(visitorId, limit, cursor);

    return res.status(200).json({
      ok: true,
      v: 1,
      visitorId,
      limit,
      nextCursor: page.nextCursor ?? null,
      items: page.items,
    });
  } catch (e: any) {
    console.error("[engagements] GET /visitors/:id/engagements/v1 failed", e);
    return res.status(500).json({ ok: false, error: "internal" });
  }
});

// GET /api/visitors/:id/engagements/summary
engagementsRouter.get("/visitors/:id/engagements/summary", async (req, res) => {
  try {
    const visitorId = req.params.id;
    const summary = await (engagementSummaryRepo ??= new EngagementSummaryRepository()).get(visitorId);
    return res.status(200).json({ ok: true, visitorId, summary: summary ?? null });
  } catch (e: any) {
    console.error("[engagements] GET /visitors/:id/engagements/summary failed", e);
    return res.status(500).json({ ok: false, error: "internal_error" });
  }
});

// Engagement v1 additions (event envelope + timeline contract)
engagementsRouter.use(engagementsEventsRouter);
engagementsRouter.use(engagementsTimelineRouter);
engagementsRouter.use(engagementsRiskRouter);

// Engagement status v1 (derived from events)
engagementsRouter.use(engagementsStatusRouter);

engagementsRouter.use(engagementsAnalyticsRouter);
engagementsRouter.use(engagementsScoreRouter);

