import { Router } from "express";
import { validateBody, getValidatedBody } from "../../middleware/validate";
import {
  validateEngagementEventEnvelopeV1Strict,
  EngagementEventEnvelopeV1,
} from "../../contracts/engagementEvent.v1";
import { EngagementEventsRepository } from "../../repositories/engagementEventsRepository";
import { EngagementsService } from "../../services/engagements/engagementsService";
import { holdAlternateCareOwnership } from "../../services/authorization/holdAlternateCareOwnership";
import { authorizeTrustedNextStep } from "../../services/authorization/formationMutationActor";
import { requireRegistrationEventContactPermission } from "../../services/followups/requireRegistrationEventContactPermission";

export const engagementsEventsRouter = Router();

const service = new EngagementsService(new EngagementEventsRepository());

engagementsEventsRouter.post(
  "/engagements/events",
  (req, res, next) => {
    const ownershipHold = holdAlternateCareOwnership(req.body?.type);
    if (ownershipHold) return res.status(ownershipHold.status).set("cache-control", "no-store").json(ownershipHold.body);
    return next();
  },
  validateBody(validateEngagementEventEnvelopeV1Strict),
  async (req, res, next) => {
    try {
      const body = getValidatedBody<EngagementEventEnvelopeV1>(req);
      const trustedNextStep = await authorizeTrustedNextStep(req, body.type, body.source.actorId);
      if (trustedNextStep && !trustedNextStep.ok) return res.status(trustedNextStep.status).json(trustedNextStep.body);
      if (trustedNextStep) {
        const failure = await requireRegistrationEventContactPermission(body.visitorId, body.type, body.data);
        if (failure) return res.status(failure.status).json({ ok: false, error: failure.error });
      }
      await service.appendEvent(body);
      return res.status(202).json({
        ok: true,
        accepted: true,
        v: 1,
      });
    } catch (err) {
      return next(err);
    }
  }
);