import { Router } from "express";
import { validateEngagementEventEnvelopeV1, EngagementEventEnvelopeV1 } from "../../contracts/engagementEvent.v1";
import { AzureTableFormationEventsRepository } from "../../repositories/formationEventsRepository";
import { FormationService } from "../../services/formation/formationService";
import { holdAlternateCareOwnership } from "../../services/authorization/holdAlternateCareOwnership";
import { authorizeTrustedNextStep } from "../../services/authorization/formationMutationActor";
import { requireRegistrationEventContactPermission } from "../../services/followups/requireRegistrationEventContactPermission";

export const formationEventsRouter = Router();

const service = new FormationService(new AzureTableFormationEventsRepository());

formationEventsRouter.post("/events", async (req, res, next) => {
  try {
    const ownershipHold = holdAlternateCareOwnership(req.body?.type);
    if (ownershipHold) return res.status(ownershipHold.status).set("cache-control", "no-store").json(ownershipHold.body);
    const trustedNextStep = await authorizeTrustedNextStep(req, req.body?.type, req.body?.source?.actorId);
    if (trustedNextStep && !trustedNextStep.ok) return res.status(trustedNextStep.status).json(trustedNextStep.body);
    if (trustedNextStep) {
      const failure = await requireRegistrationEventContactPermission(req.body?.visitorId, req.body?.type, req.body?.data);
      if (failure) return res.status(failure.status).json({ ok: false, error: failure.error });
    }
    const parsed = validateEngagementEventEnvelopeV1(req.body);
    if (!parsed.ok) {
      return res.status(400).json({
        error: {
          code: "VALIDATION_ERROR",
          message: "Request body validation failed",
          details: parsed.issues.map((i: { path: string; message: string }) => ({
            path: i.path,
            message: i.message,
          })),
        },
      });
    }

    const body = parsed.value as EngagementEventEnvelopeV1;
    await service.appendEvent(body);

    return res.status(202).json({ accepted: true });
  } catch (err) {
    return next(err);
  }
});

