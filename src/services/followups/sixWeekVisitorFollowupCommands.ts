import { contactWriterHoldEnabled, CONTACT_WRITER_HOLD_MESSAGE } from "./permanentVisitorContactWriterHold";
import { getFeatureFlags } from "../../config/featureFlags";
import {
  readLatestRegistrationConsent,
  registrationConsentAuthorityEnabled,
  registrationConsentGuardEnabled,
  type RegistrationConsent
} from "./readLatestRegistrationConsent";

import { randomUUID } from "node:crypto";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import { mayReadSixWeekPlan } from "./readSixWeekVisitorFollowups";
import type {
  SixWeekCareOutcome,
  SixWeekContactMethod,
  SixWeekFollowupEvent,
  SixWeekFollowupEventType,
  SixWeekVisitorFollowupPlan
} from "../../domain/followups/projectSixWeekVisitorFollowup";
import {
  projectSixWeekVisitorFollowup
} from "../../domain/followups/projectSixWeekVisitorFollowup";
import { SixWeekFollowupEventsRepository } from "../../repositories/sixWeekFollowupEventsRepository";
import { createPermanentVisitorConsentRepository, type ConsentAuthorityRead } from "../../repositories/permanentVisitorConsentRepository";
import { permitsContactWork } from "../../domain/followups/permanentVisitorConsentAuthority";
import { getTableClient } from "../../functions/_shared/tableClient";
import {
  getVisitorById
} from "../../functions/_shared/visitorsRepository";
import {
  readCanonicalStaffDirectory,
  readCanonicalStaffIdentity,
  readMutationActorStaffIdentity
} from "../staff/readCanonicalStaffDirectory";
import { projectMinistryAreas } from "../../domain/ministryAreas/projectMinistryAreas";
import { MinistryAreaEventsRepository } from "../../repositories/ministryAreaEventsRepository";
import { resolveTrustedMinistryLeadershipScope } from "../authorization/resolveTrustedMinistryLeadershipScope";
import { resolveTrustedMinistryRole } from "../authorization/resolveTrustedMinistryRole";
import type { MinistryAuthorizationContextV1 } from "../../contracts/ministryAuthorizationPolicy.v1";
import type { CanonicalMinistryArea } from "../../domain/ministryAreas/projectMinistryAreas";
import {
  canOverrideSixWeekPlanOwner
} from "../authorization/pastoralAuthorization";
import {
  isSixWeekCareOutcome,
  syncHistoricalSixWeekTaskCareOutcomeToCare,
  syncSixWeekTaskToCare,
  type SixWeekCareEventRecorder
} from "./syncSixWeekTaskToCare";

type FollowupRepository = Pick<
  SixWeekFollowupEventsRepository,
  "append" | "listByVisitor"
> & Partial<Pick<
  SixWeekFollowupEventsRepository,
  "startConsentProtectedPlan" | "assignConsentProtectedOwner" | "recordConsentProtectedTaskOutcome" | "resumeConsentProtectedPlan" | "completeCareSyncEvidence"
>>;

type StaffIdentity = {
  staffId: string;
  status: "active" | "inactive" | "pending";
  roleLabel?: string | null;
  ministryAreaId?: string | null;
};

export type SixWeekFollowupCommandDependencies = {
  repository?: FollowupRepository;
  now?: () => string;
  newEventId?: () => string;
  visitorExists?: (visitorId: string) => Promise<boolean>;
  readActor?: (actorId: string) => Promise<StaffIdentity | null>;
  readAssignee?: (staffId: string) => Promise<StaffIdentity | null>;
  // Trusted server-side dependency only. Never populate from request body.
  trustedMinistryActor?: MinistryAuthorizationContextV1;
  readMinistryAreas?: () => Promise<CanonicalMinistryArea[]>;
  recordCareEvent?: SixWeekCareEventRecorder;
  readRegistrationConsent?: (
    visitorId: string
  ) => Promise<RegistrationConsent>;
  readConsentAuthority?: (visitorId: string) => Promise<ConsentAuthorityRead>;
};

export type SixWeekFollowupCommandSuccess = {
  accepted: true;
  status: number;
  created: boolean;
  eventId: string;
  eventType: SixWeekFollowupEventType;
  plan: SixWeekVisitorFollowupPlan;
};

export type SixWeekFollowupCommandFailure = {
  accepted: false;
  status: number;
  error: string;
  taskCommitted?: true;
  careSynchronizationPending?: true;
};

export type SixWeekFollowupCommandResult =
  | SixWeekFollowupCommandSuccess
  | SixWeekFollowupCommandFailure;

export type StartSixWeekFollowupInput = {
  visitorId: string;
  firstVisitDate: string;
  ownerStaffId?: string | null;
  contactConsent: boolean;
  preferredContactMethod?: SixWeekContactMethod | null;
  actorId: string;
};

export type AssignSixWeekFollowupOwnerInput = {
  visitorId: string;
  ownerStaffId: string;
  responsibleMinistryAreaId?: string;
  expectedLastEventId?: string;
  actorId: string;
  administrativeOverrideVerified?: true;
};

export type RecordSixWeekTaskOutcomeInput = {
  visitorId: string;
  weekNumber: number;
  disposition: "completed" | "skipped";
  contactMethod: SixWeekContactMethod;
  outcome: string;
  careOutcome?: SixWeekCareOutcome | null;
  notes?: string | null;
  actorId: string;
  expectedLastEventId?: string;
  expectedConsentRevision?: number;
  administrativeOverrideVerified?: true;
};

export type ConfirmHistoricalSixWeekCareOutcomeInput = {
  visitorId: string;
  weekNumber: number;
  careOutcome: SixWeekCareOutcome;
  notes?: string | null;
  actorId: string;
  administrativeOverrideVerified?: true;
};

export type ChangeSixWeekPlanStatusInput = {
  visitorId: string;
  action: "pause" | "resume" | "cancel";
  reason?: string | null;
  actorId: string;
  administrativeOverrideVerified?: true;
};

const CONTACT_METHODS = new Set<SixWeekContactMethod>([
  "call",
  "email",
  "in_person",
  "none"
]);

function normalizeText(value: unknown): string {
  return String(value ?? "").trim();
}

function validVisitDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

function defaultEventId(): string {
  return `evt-${randomUUID().replace(/-/g, "")}`;
}

function repositoryFor(
  dependencies: SixWeekFollowupCommandDependencies
): FollowupRepository {
  return dependencies.repository ?? new SixWeekFollowupEventsRepository();
}

async function defaultVisitorExists(visitorId: string): Promise<boolean> {
  return (await getVisitorById(visitorId)) !== null;
}

async function requireActiveActor(
  actorId: string,
  dependencies: SixWeekFollowupCommandDependencies
): Promise<
  | { actor: StaffIdentity; failure: null }
  | { actor: null; failure: SixWeekFollowupCommandFailure }
> {
  const actor = await (
    dependencies.readActor ?? readMutationActorStaffIdentity
  )(actorId);

  if (!actor || actor.status !== "active") {
    return {
      actor: null,
      failure: {
        accepted: false,
        status: 400,
        error: "actorId must reference an active staff identity"
      }
    };
  }

  return { actor, failure: null };
}

async function requireActiveAssignee(
  ownerStaffId: string,
  dependencies: SixWeekFollowupCommandDependencies
): Promise<SixWeekFollowupCommandFailure | null> {
  const assignee = await (
    dependencies.readAssignee ?? readCanonicalStaffIdentity
  )(ownerStaffId);

  if (!assignee || assignee.status !== "active") {
    return {
      accepted: false,
      status: 400,
      error: "ownerStaffId must reference an active canonical staff identity"
    };
  }

  return null;
}

function commandFailure(
  status: number,
  error: string
): SixWeekFollowupCommandFailure {
  return { accepted: false, status, error };
}

async function syncTaskAndRecordEvidence(
  event: SixWeekFollowupEvent,
  repository: FollowupRepository,
  dependencies: SixWeekFollowupCommandDependencies,
  newlyRecorded: boolean
): Promise<void> {
  const result = await syncSixWeekTaskToCare(event, {
    recordCareEvent: dependencies.recordCareEvent
  });
  if (!getFeatureFlags().sixWeekCareRecoveryStatus || result.outcomeRequired ||
      event.type !== "six_week_followup.task_completed" ||
      event.data.contactMethod === "none") return;
  if (!repository.completeCareSyncEvidence) {
    throw new Error("Care synchronization evidence is unavailable");
  }
  const evidence = await repository.completeCareSyncEvidence(event);
  if (newlyRecorded && evidence === "not_recorded") {
    throw new Error("Care synchronization evidence is missing");
  }
}

/**
 * Independently enforce durable public consent before
 * creating new contact-followup work.
 *
 * This flag is independent of the public intake flag.
 * No administrator override can bypass a recorded decline.
 */
async function requireCurrentRegistrationConsent(
  visitorId: string,
  dependencies: SixWeekFollowupCommandDependencies,
  coordinatedSixWeekWrite = false
): Promise<SixWeekFollowupCommandFailure | null> {
  if (!registrationConsentGuardEnabled()) {
    return null;
  }

  try {
    const consent = await (
      dependencies.readRegistrationConsent ??
      readLatestRegistrationConsent
    )(visitorId);

    if (consent === "pending_verification") {
      return commandFailure(409, "Visitor consent verification pending");
    }
    if (consent === "declined") {
      return commandFailure(
        409,
        "Visitor declined follow-up permission"
      );
    }
    if (consent === "not_initialized") {
      return commandFailure(
        409,
        "Visitor consent not yet initialized"
      );
    }
    if (consent === "unknown") {
      return commandFailure(409, "Visitor consent not yet verified");
    }

    if (consent === "granted" && contactWriterHoldEnabled() && !coordinatedSixWeekWrite) {
      return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
    }
    if (consent !== "granted" &&
        (consent !== "legacy_no_evidence" || registrationConsentAuthorityEnabled())) {
      return commandFailure(
        503,
        "Follow-up consent could not be verified"
      );
    }

    return null;
  } catch {
    return commandFailure(
      503,
      "Follow-up consent could not be verified"
    );
  }
}

export async function readSixWeekTaskCapability(
  plan: SixWeekVisitorFollowupPlan,
  actor: MinistryAuthorizationContextV1,
  dependencies: SixWeekFollowupCommandDependencies = {}
): Promise<{ expectedLastEventId: string; expectedConsentRevision: number; weekNumbers: number[] } | null> {
  const repository = repositoryFor(dependencies);
  if (!actor || actor.active !== true || plan.status !== "active" ||
      plan.ownerStaffId !== actor.verifiedStaffId ||
      !mayReadSixWeekPlan(plan, actor) ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(plan.lastEventId) ||
      !contactWriterHoldEnabled() ||
      typeof repository.recordConsentProtectedTaskOutcome !== "function") return null;

  const weekNumbers = plan.tasks.filter(task =>
    task.status !== "completed" && task.status !== "skipped"
  ).map(task => task.weekNumber);
  if (!weekNumbers.length) return null;

  const actorResult = await requireActiveActor(actor.verifiedStaffId, dependencies);
  if (actorResult.failure || actorResult.actor.staffId !== actor.verifiedStaffId ||
      resolveTrustedMinistryRole({
        status: actorResult.actor.status, roleLabel: actorResult.actor.roleLabel ?? null
      }) !== actor.role) return null;
  const consentFailure = await requireCurrentRegistrationConsent(plan.visitorId, dependencies, true);
  if (consentFailure?.status === 503) throw new Error("Task consent authority unavailable");
  if (consentFailure) return null;

  const authority = await (dependencies.readConsentAuthority ?? (id =>
    createPermanentVisitorConsentRepository(getTableClient("VisitorFollowupEvents"), true).read(id)
  ))(plan.visitorId);
  if (authority.status === "unavailable") throw new Error("Task consent authority unavailable");
  if (authority.status !== "ready" || !permitsContactWork(authority.state)) return null;
  return { expectedLastEventId: plan.lastEventId, expectedConsentRevision: authority.state.revision, weekNumbers };
}

function requirePlanOwnerAuthorization(
  plan: SixWeekVisitorFollowupPlan,
  actor: StaffIdentity,
  administrativeOverrideVerified?: true
): SixWeekFollowupCommandFailure | null {
  if (administrativeOverrideVerified === true) {
    return null;
  }

  if (canOverrideSixWeekPlanOwner(actor)) {
    return null;
  }

  if (!plan.ownerStaffId) {
    return commandFailure(
      403,
      "Follow-up plan must be claimed by an active Staff member"
    );
  }

  if (plan.ownerStaffId !== actor.staffId) {
    return commandFailure(
      403,
      "Only the assigned follow-up owner may perform this action"
    );
  }

  return null;
}

async function appendAndProject(params: {
  repository: FollowupRepository;
  event: SixWeekFollowupEvent;
  asOf: string;
  successStatus: number;
  expectedLastEventId?: string;
}): Promise<SixWeekFollowupCommandResult> {
  const created = params.expectedLastEventId === undefined
    ? await params.repository.append(params.event)
    : await params.repository.append(params.event, params.expectedLastEventId);
  if (!created && params.expectedLastEventId !== undefined) {
    return commandFailure(409, "Follow-up plan changed; reload before continuing");
  }
  const events = await params.repository.listByVisitor(
    params.event.visitorId
  );
  const plan = projectSixWeekVisitorFollowup(events, params.asOf);

  if (!plan) {
    return commandFailure(500, "Six-week follow-up projection failed");
  }

  return {
    accepted: true,
    status: created ? params.successStatus : 200,
    created,
    eventId: created ? params.event.eventId : plan.lastEventId,
    eventType: params.event.type,
    plan
  };
}

export async function startSixWeekVisitorFollowup(
  input: StartSixWeekFollowupInput,
  dependencies: SixWeekFollowupCommandDependencies = {}
): Promise<SixWeekFollowupCommandResult> {
  const visitorId = normalizeText(input.visitorId);
  const firstVisitDate = normalizeText(input.firstVisitDate);
  const ownerStaffId = normalizeText(input.ownerStaffId) || null;
  const actorId = normalizeText(input.actorId);

  if (!visitorId) return commandFailure(400, "visitorId is required");
  if (!validVisitDate(firstVisitDate)) {
    return commandFailure(400, "firstVisitDate must be YYYY-MM-DD");
  }
  if (input.contactConsent !== true) {
    return commandFailure(
      400,
      "contactConsent must be true before starting follow-up"
    );
  }
  if (!actorId) return commandFailure(400, "actorId is required");

  const preferredContactMethod =
    input.preferredContactMethod ?? null;

  if (
    preferredContactMethod !== null &&
    !CONTACT_METHODS.has(preferredContactMethod)
  ) {
    return commandFailure(400, "preferredContactMethod is invalid");
  }

  const trusted = dependencies.trustedMinistryActor;
  if (getEntraSixWeekQueueAuthorizationConfiguration() && trusted === undefined) {
    return commandFailure(403, "Verified ministry identity is required");
  }
  if (trusted !== undefined && (!trusted || !trusted.active ||
      trusted.verifiedStaffId !== actorId || trusted.role !== "pastor" || ownerStaffId !== null)) {
    return commandFailure(403, "Verified pastor must start an unassigned follow-up plan");
  }
  const exists = await (
    dependencies.visitorExists ?? defaultVisitorExists
  )(visitorId);

  if (!exists) return commandFailure(404, "Visitor not found");

  const actorResult = await requireActiveActor(actorId, dependencies);
  if (actorResult.failure) return actorResult.failure;
  if (trusted !== undefined && (actorResult.actor.staffId !== actorId ||
      resolveTrustedMinistryRole({ status: actorResult.actor.status,
        roleLabel: actorResult.actor.roleLabel ?? null }) !== "pastor")) {
    return commandFailure(403, "Verified pastor authority is required");
  }

  if (ownerStaffId) {
    const assigneeFailure = await requireActiveAssignee(
      ownerStaffId,
      dependencies
    );
    if (assigneeFailure) return assigneeFailure;
  }

  const repository = repositoryFor(dependencies);

  const coordinatedStart =
    contactWriterHoldEnabled() &&
    typeof repository.startConsentProtectedPlan === "function";

  if (trusted !== undefined && !coordinatedStart) return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
  const consentFailure = await requireCurrentRegistrationConsent(
    visitorId, dependencies, coordinatedStart
  );

  if (consentFailure) return consentFailure;

  const occurredAt = (
    dependencies.now ?? (() => new Date().toISOString())
  )();

  const event: SixWeekFollowupEvent = {
    eventId: (dependencies.newEventId ?? defaultEventId)(),
    visitorId,
    type: "six_week_followup.plan_started",
    occurredAt,
    actorId,
    data: {
      firstVisitDate,
      ownerStaffId,
      contactConsent: true,
      preferredContactMethod
    }
  };

  if (coordinatedStart && repository.startConsentProtectedPlan) {
    const result = await repository.startConsentProtectedPlan(event);

    if (result === "blocked") {
      return commandFailure(409, "Visitor follow-up permission unavailable");
    }

    if (result === "conflict") {
      return commandFailure(409, "A follow-up plan already exists");
    }

    if (result !== "created") {
      return commandFailure(503, "Follow-up creation could not be confirmed");
    }

    const plan = projectSixWeekVisitorFollowup(
      await repository.listByVisitor(visitorId), occurredAt
    );

    if (!plan) {
      return commandFailure(503, "Follow-up projection could not be confirmed");
    }

    return {
      accepted: true,
      status: 201,
      created: true,
      eventId: event.eventId,
      eventType: event.type,
      plan
    };
  }

  return appendAndProject({
    repository,
    asOf: occurredAt,
    successStatus: 201,
    event
  });
}

async function canAssignOwner(
  plan: SixWeekVisitorFollowupPlan,
  actor: StaffIdentity,
  administrativeOverrideVerified?: true
): Promise<(assignee: StaffIdentity) => boolean> {
  // Delegation uses the consent-authority writer. Preserve legacy ownership
  // permissions where the coordinated writer is disabled.
  const authorityEnabled = contactWriterHoldEnabled();
  const role = actor.roleLabel?.trim().toLowerCase();
  if (administrativeOverrideVerified ||
      (authorityEnabled && role === "pastor")) {
    return () => true;
  }
  if (!plan.ownerStaffId) {
    return assignee => assignee.staffId === actor.staffId;
  }
  if (authorityEnabled && plan.ownerStaffId === actor.staffId) {
    const events = await new MinistryAreaEventsRepository().listEvents();
    const areas = resolveTrustedMinistryLeadershipScope(
      actor.staffId, projectMinistryAreas(events)
    );
    return assignee => Boolean(assignee.ministryAreaId &&
      areas.includes(assignee.ministryAreaId));
  }
  return () => false;
}

export async function readSixWeekOwnerOptions(
  plan: SixWeekVisitorFollowupPlan,
  actorId: string,
  administrativeOverrideVerified?: true,
  dependencies: Pick<SixWeekFollowupCommandDependencies, "trustedMinistryActor" | "readMinistryAreas" | "readRegistrationConsent"> & {
    readStaffDirectory?: typeof readCanonicalStaffDirectory;
  } = {}
): Promise<Array<{ staffId: string; displayName: string; roleLabel: string | null }>> {
  const trusted = dependencies.trustedMinistryActor;
  if (trusted !== undefined && (!trusted || trusted.active !== true ||
      trusted.verifiedStaffId !== actorId ||
      (trusted.role !== "pastor" && trusted.role !== "ministry_leader") ||
      !contactWriterHoldEnabled() ||
      (trusted.role === "ministry_leader" &&
        (!plan.responsibleMinistryAreaId ||
          !trusted.ledMinistryAreaIds.includes(plan.responsibleMinistryAreaId))))) return [];
  if ((trusted === undefined && plan.responsibleMinistryAreaId) ||
      plan.status === "completed" || plan.status === "cancelled" ||
      await requireCurrentRegistrationConsent(plan.visitorId, dependencies, true)) {
    return [];
  }

  const directory = await (dependencies.readStaffDirectory ?? readCanonicalStaffDirectory)();
  const staff = directory.filter(identity => identity.status === "active" &&
    directory.filter(item => item.staffId === identity.staffId).length === 1);
  const actor = staff.find(identity => identity.staffId === actorId);
  if (!actor) return [];

  if (trusted !== undefined) {
    if (resolveTrustedMinistryRole(actor) !== trusted.role) return [];
    const areas = await (dependencies.readMinistryAreas ??
      (await import("../ministryAreas/ministryAreaCommands")).readMinistryAreas)();
    const activeAreas = areas.filter(area => area.status === "active" &&
      /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(area.ministryAreaId) &&
      areas.filter(other => other.ministryAreaId.trim() === area.ministryAreaId).length === 1);
    if (activeAreas.length === 0) return [];
    if (trusted.role === "ministry_leader" &&
        (!plan.responsibleMinistryAreaId ||
          !activeAreas.some(area => area.ministryAreaId === plan.responsibleMinistryAreaId) ||
          !resolveTrustedMinistryLeadershipScope(actorId, areas).includes(plan.responsibleMinistryAreaId))) return [];
    return staff.filter(identity => trusted.role === "pastor" ||
      (identity.staffId !== plan.ownerStaffId && identity.ministryAreaId === plan.responsibleMinistryAreaId))
      .map(({ staffId, displayName, roleLabel }) => ({ staffId, displayName, roleLabel }));
  }

  const canAssign = await canAssignOwner(plan, actor, administrativeOverrideVerified);
  return staff
    .filter(identity => identity.staffId !== plan.ownerStaffId && canAssign(identity))
    .map(({ staffId, displayName, roleLabel }) => ({ staffId, displayName, roleLabel }));
}

export async function assignSixWeekFollowupOwner(
  input: AssignSixWeekFollowupOwnerInput,
  dependencies: SixWeekFollowupCommandDependencies = {}
): Promise<SixWeekFollowupCommandResult> {
  const visitorId = normalizeText(input.visitorId);
  const ownerStaffId = normalizeText(input.ownerStaffId);
  const actorId = normalizeText(input.actorId);

  if (!visitorId) return commandFailure(400, "visitorId is required");
  if (!ownerStaffId) return commandFailure(400, "ownerStaffId is required");
  if (!actorId) return commandFailure(400, "actorId is required");

  const actorResult = await requireActiveActor(actorId, dependencies);
  if (actorResult.failure) return actorResult.failure;

  const trusted = dependencies.trustedMinistryActor;
  if (getEntraSixWeekQueueAuthorizationConfiguration() && trusted === undefined) {
    return commandFailure(403, "Verified ministry identity is required");
  }
  if (trusted !== undefined && (!trusted || trusted.active !== true ||
      trusted.verifiedStaffId !== actorId || actorResult.actor.staffId !== actorId ||
      trusted.role !== resolveTrustedMinistryRole({
        status: actorResult.actor.status,
        roleLabel: actorResult.actor.roleLabel ?? null
      }) || (trusted.role !== "pastor" && trusted.role !== "ministry_leader"))) {
    return commandFailure(403, "Verified ministry leadership is required");
  }

  const repository = repositoryFor(dependencies);
  const existing = projectSixWeekVisitorFollowup(
    await repository.listByVisitor(visitorId)
  );
  if (!existing || (trusted !== undefined && (existing.visitorId !== visitorId ||
      (trusted.role === "ministry_leader" && (!existing.responsibleMinistryAreaId ||
        !trusted.ledMinistryAreaIds.includes(existing.responsibleMinistryAreaId)))))) {
    return commandFailure(404, "Follow-up plan not found");
  }
  const assignee = await (
    dependencies.readAssignee ?? readCanonicalStaffIdentity
  )(ownerStaffId);
  if (!assignee || assignee.status !== "active") {
    return commandFailure(400, "ownerStaffId must reference an active canonical staff identity");
  }
  if (existing.status === "completed" || existing.status === "cancelled") {
    return commandFailure(409, "Follow-up plan is closed");
  }
  if (input.expectedLastEventId !== undefined &&
      input.expectedLastEventId !== existing.lastEventId) {
    return commandFailure(409, "Follow-up plan changed. Refresh before assigning an owner.");
  }
  const authorityEnabled = contactWriterHoldEnabled();
  let responsibleMinistryAreaId: string | undefined;
  if (trusted !== undefined) {
    if (!trusted || trusted.active !== true ||
        trusted.verifiedStaffId !== actorId ||
        actorResult.actor.staffId !== actorId ||
        assignee.staffId !== ownerStaffId ||
        trusted.role !== resolveTrustedMinistryRole({
          status: actorResult.actor.status,
          roleLabel: actorResult.actor.roleLabel ?? null
        }) ||
        (trusted.role !== "pastor" && trusted.role !== "ministry_leader")) {
      return commandFailure(403, "Verified ministry leadership is required");
    }
    if (!authorityEnabled || !repository.assignConsentProtectedOwner) {
      return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
    }
    if (input.expectedLastEventId !== existing.lastEventId) {
      return commandFailure(409, "Follow-up plan changed. Refresh before assigning an owner.");
    }
    const requestedArea = input.responsibleMinistryAreaId ?? existing.responsibleMinistryAreaId;
    if (typeof requestedArea !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestedArea)) {
      return commandFailure(403, "An explicit responsible ministry area is required");
    }
    try {
      const areas = await (dependencies.readMinistryAreas ??
        (await import("../ministryAreas/ministryAreaCommands")).readMinistryAreas)();
      const matches = areas.filter(area => area.ministryAreaId.trim() === requestedArea);
      if (matches.length !== 1 || matches[0].ministryAreaId !== requestedArea ||
          matches[0].status !== "active") {
        return commandFailure(403, "Responsible ministry area is unavailable");
      }
      if (trusted.role === "ministry_leader" &&
          (existing.responsibleMinistryAreaId !== requestedArea ||
            !trusted.ledMinistryAreaIds.includes(requestedArea) ||
            !resolveTrustedMinistryLeadershipScope(actorId, areas).includes(requestedArea) ||
            assignee.ministryAreaId !== requestedArea)) {
        return commandFailure(403, "Assignment is outside your authorized ministry area");
      }
    } catch {
      return commandFailure(503, "Ministry area authority could not be verified");
    }
    responsibleMinistryAreaId = requestedArea;
  } else if (input.responsibleMinistryAreaId !== undefined || existing.responsibleMinistryAreaId) {
    return commandFailure(403, "Verified ministry leadership is required");
  }
  if (trusted === undefined && existing.ownerStaffId === ownerStaffId && existing.ownerStaffId === actorId &&
      input.administrativeOverrideVerified !== true) {
    return commandFailure(409, "Follow-up plan already has an owner");
  }

  const canAssign = trusted !== undefined
    ? () => true // Strict, verified assignment checks above are mandatory.
    : await canAssignOwner(existing, actorResult.actor, input.administrativeOverrideVerified);
  if (!canAssign(assignee)) {
    if (!existing.ownerStaffId) {
      return commandFailure(403, "A Care Team Staff member may only claim a follow-up plan for themselves");
    }
    return commandFailure(403, authorityEnabled
      ? "You do not have permission to reassign this follow-up plan"
      : "Only a verified ministry administrator may reassign a claimed follow-up plan");
  }

  const consentFailure = await requireCurrentRegistrationConsent(
    visitorId, dependencies, typeof repository.assignConsentProtectedOwner === "function"
  );
  if (consentFailure) return consentFailure;

  if (authorityEnabled && existing.ownerStaffId === ownerStaffId &&
      (responsibleMinistryAreaId === undefined ||
        responsibleMinistryAreaId === existing.responsibleMinistryAreaId)) {
    return commandFailure(409, "This Staff member already owns the follow-up plan");
  }

  const now = (dependencies.now ?? (() => new Date().toISOString()))();
  const occurredAt = now > existing.lastEventAt
    ? now
    : new Date(Date.parse(existing.lastEventAt) + 1).toISOString();
  const event: SixWeekFollowupEvent = {
    eventId: (dependencies.newEventId ?? defaultEventId)(),
    visitorId,
    type: "six_week_followup.owner_assigned",
    occurredAt,
    actorId,
    data: { ownerStaffId, ...(responsibleMinistryAreaId ? { responsibleMinistryAreaId } : {}) }
  };

  if (!authorityEnabled) {
    return appendAndProject({ repository, asOf: occurredAt, successStatus: 202, event });
  }

  if (!repository.assignConsentProtectedOwner) {
    return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
  }
  const result = await repository.assignConsentProtectedOwner(event, existing.lastEventId);
  if (result === "blocked") {
    return commandFailure(409, "Visitor follow-up permission unavailable");
  }
  if (result === "conflict") {
    return commandFailure(409, "Follow-up plan or consent changed");
  }
  if (result !== "claimed") {
    return commandFailure(503, "Owner assignment could not be confirmed");
  }

  const events = await repository.listByVisitor(visitorId);
  const plan = projectSixWeekVisitorFollowup(events, occurredAt);
  if (!plan || !events.some(item => item.eventId === event.eventId) ||
      (responsibleMinistryAreaId !== undefined &&
        (plan.responsibleMinistryAreaId !== responsibleMinistryAreaId ||
          plan.ownerStaffId !== ownerStaffId))) {
    return commandFailure(503, "Owner assignment projection could not be confirmed");
  }

  return {
    accepted: true,
    status: 202,
    created: true,
    eventId: event.eventId,
    eventType: event.type,
    plan
  };
}

export async function recordSixWeekTaskOutcome(
  input: RecordSixWeekTaskOutcomeInput,
  dependencies: SixWeekFollowupCommandDependencies = {}
): Promise<SixWeekFollowupCommandResult> {
  const visitorId = normalizeText(input.visitorId);
  const actorId = normalizeText(input.actorId);
  const outcome = normalizeText(input.outcome);
  const notes = normalizeText(input.notes) || null;

  if (!visitorId) return commandFailure(400, "visitorId is required");
  if (!Number.isInteger(input.weekNumber) || input.weekNumber < 1 || input.weekNumber > 6) {
    return commandFailure(400, "weekNumber must be between 1 and 6");
  }
  if (input.disposition !== "completed" && input.disposition !== "skipped") {
    return commandFailure(400, "disposition must be completed or skipped");
  }
  if (!CONTACT_METHODS.has(input.contactMethod)) {
    return commandFailure(400, "contactMethod is invalid");
  }

  const careOutcome = normalizeText(input.careOutcome).toLowerCase();
  const verifiedCareContact =
    input.disposition === "completed" && input.contactMethod !== "none";

  if (careOutcome && !isSixWeekCareOutcome(careOutcome)) {
    return commandFailure(
      400,
      "careOutcome must be connected or closed"
    );
  }

  if (input.weekNumber !== 6 && careOutcome) {
    return commandFailure(
      400,
      "careOutcome is only valid for week 6"
    );
  }

  if (input.weekNumber === 6 && verifiedCareContact && !careOutcome) {
    return commandFailure(
      400,
      "careOutcome is required for verified week 6 contact"
    );
  }

  if (!outcome) return commandFailure(400, "outcome is required");
  if (outcome.length > 160) {
    return commandFailure(400, "outcome must be 160 characters or fewer");
  }
  if (notes && notes.length > 2000) {
    return commandFailure(400, "notes must be 2000 characters or fewer");
  }
  if (!actorId) return commandFailure(400, "actorId is required");

  const trusted = dependencies.trustedMinistryActor;
  if (getEntraSixWeekQueueAuthorizationConfiguration() && trusted === undefined) {
    return commandFailure(403, "Verified ministry identity is required");
  }
  if (trusted !== undefined &&
      (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.expectedLastEventId ?? "") ||
       !Number.isSafeInteger(input.expectedConsentRevision) || (input.expectedConsentRevision ?? 0) < 1)) {
    return commandFailure(400, "Current plan and consent revisions are required");
  }
  const actorResult = await requireActiveActor(actorId, dependencies);
  if (actorResult.failure) return actorResult.failure;

  const repository = repositoryFor(dependencies);
  const existing = projectSixWeekVisitorFollowup(
    await repository.listByVisitor(visitorId)
  );

  if (!existing) return commandFailure(404, "Follow-up plan not found");
  if (trusted !== undefined) {
    if (!trusted || trusted.active !== true || trusted.verifiedStaffId !== actorId ||
        actorResult.actor.staffId !== actorId ||
        trusted.role !== resolveTrustedMinistryRole({
          status: actorResult.actor.status, roleLabel: actorResult.actor.roleLabel ?? null
        }) || existing.visitorId !== visitorId ||
        !mayReadSixWeekPlan(existing, trusted)) {
      return commandFailure(404, "Follow-up plan not found");
    }
    // Oversight is not authority to record another person's task.
    if (existing.ownerStaffId !== actorId) {
      return commandFailure(403, "Only the assigned follow-up owner may perform this action");
    }
    if (existing.lastEventId !== input.expectedLastEventId) {
      const recordedTask = existing.tasks.find(item => item.weekNumber === input.weekNumber);
      if (getFeatureFlags().sixWeekCareRecoveryStatus &&
          recordedTask?.status === "completed" &&
          recordedTask.contactMethod !== "none") {
        return commandFailure(409, "Historical Care synchronization requires review");
      }
      return commandFailure(409, "Follow-up plan or consent changed");
    }
    if (!contactWriterHoldEnabled() ||
        typeof repository.recordConsentProtectedTaskOutcome !== "function") {
      return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
    }
    // Verify permission even before a retry can synchronize Care.
    const consentFailure = await requireCurrentRegistrationConsent(visitorId, dependencies, true);
    if (consentFailure) return consentFailure;
  } else {
    const authorizationFailure = requirePlanOwnerAuthorization(
      existing, actorResult.actor, input.administrativeOverrideVerified
    );
    if (authorizationFailure) return authorizationFailure;
  }
  const task = existing.tasks.find(
    item => item.weekNumber === input.weekNumber
  );

  const careRecoveryEnabled = getFeatureFlags().sixWeekCareRecoveryStatus;
  const historicalRetry =
    (contactWriterHoldEnabled() ||
      (careRecoveryEnabled && task?.status === "completed" && task.contactMethod !== "none")) &&
    (task?.status === "completed" || task?.status === "skipped");

  if (!historicalRetry && existing.status === "paused") {
    return commandFailure(409, "Follow-up plan is paused");
  }
  if (!historicalRetry &&
      (existing.status === "completed" || existing.status === "cancelled")) {
    return commandFailure(409, "Follow-up plan is closed");
  }

  if (!task) return commandFailure(404, "Follow-up task not found");
  if (task.status === "completed" || task.status === "skipped") {
    if (careRecoveryEnabled && task.status === "completed" &&
        task.contactMethod !== "none") {
      return commandFailure(409, "Historical Care synchronization requires review");
    }
    if (trusted !== undefined) {
      return commandFailure(409, "Task is no longer actionable; refresh the plan");
    }
    const storedTaskEvent = (
      await repository.listByVisitor(visitorId)
    ).find(
      event =>
        (event.type === "six_week_followup.task_completed" ||
          event.type === "six_week_followup.task_skipped") &&
        Number(event.data.weekNumber) === input.weekNumber
    );

    if (contactWriterHoldEnabled()) {
      if (!storedTaskEvent ||
          task.status !== input.disposition ||
          storedTaskEvent.data.contactMethod !== input.contactMethod ||
          storedTaskEvent.data.outcome !== outcome ||
          (storedTaskEvent.data.notes ?? null) !== notes ||
          (storedTaskEvent.data.careOutcome ?? null) !==
            (isSixWeekCareOutcome(careOutcome) ? careOutcome : null)) {
        return commandFailure(409, "Recorded task outcome differs");
      }

      try {
        await syncTaskAndRecordEvidence(storedTaskEvent, repository, dependencies, false);
      } catch {
        return commandFailure(
          503, "Task recorded; Care synchronization pending"
        );
      }

      return {
        accepted: true,
        status: 200,
        created: false,
        eventId: storedTaskEvent.eventId,
        eventType: storedTaskEvent.type,
        plan: existing
      };
    }

    if (storedTaskEvent) {
      await syncTaskAndRecordEvidence(storedTaskEvent, repository, dependencies, false);
    }

    return {
      accepted: true,
      status: 200,
      created: false,
      eventId: existing.lastEventId,
      eventType:
        task.status === "completed"
          ? "six_week_followup.task_completed"
          : "six_week_followup.task_skipped",
      plan: existing
    };
  }

  const coordinatedTask =
    contactWriterHoldEnabled() &&
    existing.ownerStaffId === actorId &&
    ((input.contactMethod === "none" && !careOutcome) ||
      (input.disposition === "completed" &&
       input.contactMethod !== "none")) &&
    typeof repository.recordConsentProtectedTaskOutcome === "function";

  if (trusted !== undefined && !coordinatedTask) {
    return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
  }
  const consentFailure =
    await requireCurrentRegistrationConsent(
      visitorId, dependencies, coordinatedTask
    );

  if (consentFailure) return consentFailure;

  const occurredAt = (
    dependencies.now ?? (() => new Date().toISOString())
  )();

  const eventType: SixWeekFollowupEventType =
    input.disposition === "completed"
      ? "six_week_followup.task_completed"
      : "six_week_followup.task_skipped";

  const event: SixWeekFollowupEvent = {
    eventId: (dependencies.newEventId ?? defaultEventId)(),
    visitorId,
    type: eventType,
    occurredAt,
    actorId,
    data: {
      weekNumber: input.weekNumber,
      contactMethod: input.contactMethod,
      outcome,
      careOutcome: isSixWeekCareOutcome(careOutcome)
        ? careOutcome
        : null,
      notes
    }
  };

  if (coordinatedTask &&
      repository.recordConsentProtectedTaskOutcome) {
    const write =
      await repository.recordConsentProtectedTaskOutcome(
        event, trusted !== undefined ? existing.lastEventId : undefined,
        trusted !== undefined ? input.expectedConsentRevision : undefined
      );

    if (write === "blocked") {
      return commandFailure(409, "Visitor follow-up permission unavailable");
    }

    if (write === "conflict") {
      return commandFailure(409, "Follow-up plan or consent changed");
    }

    if (write !== "recorded") {
      return commandFailure(503, "Task outcome could not be confirmed");
    }

    const plan = projectSixWeekVisitorFollowup(
      await repository.listByVisitor(visitorId), occurredAt
    );

    const recorded = plan?.tasks.find(
      item => item.weekNumber === input.weekNumber
    );

    if (!plan ||
        recorded?.status !== input.disposition) {
      return commandFailure(503, "Task outcome projection could not be confirmed");
    }

    try {
      await syncTaskAndRecordEvidence(event, repository, dependencies, true);
    } catch {
      return trusted !== undefined
        ? {
            accepted: false,
            status: 503,
            error: "Task recorded; Care synchronization pending",
            taskCommitted: true,
            careSynchronizationPending: true
          }
        : commandFailure(503, "Task recorded; Care synchronization pending");
    }

    return {
      accepted: true,
      status: 202,
      created: true,
      eventId: event.eventId,
      eventType: event.type,
      plan
    };
  }

  const result = await appendAndProject({
    repository,
    asOf: occurredAt,
    successStatus: 202,
    event
  });

  if (!result.accepted) {
    return result;
  }

  const storedTaskEvent = result.created
    ? event
    : (
        await repository.listByVisitor(visitorId)
      ).find(
        item =>
          (item.type === "six_week_followup.task_completed" ||
            item.type === "six_week_followup.task_skipped") &&
          Number(item.data.weekNumber) === input.weekNumber
      );

  if (!storedTaskEvent && !result.created && careRecoveryEnabled) {
    return commandFailure(503, "Recorded task outcome could not be verified");
  }
  if (storedTaskEvent) {
    if (!result.created && careRecoveryEnabled &&
        storedTaskEvent.type === "six_week_followup.task_completed" &&
        storedTaskEvent.data.contactMethod !== "none") {
      return commandFailure(409, "Historical Care synchronization requires review");
    }
    await syncTaskAndRecordEvidence(storedTaskEvent, repository, dependencies, result.created);
  }

  return result;
}

export async function confirmHistoricalSixWeekCareOutcome(
  input: ConfirmHistoricalSixWeekCareOutcomeInput,
  dependencies: SixWeekFollowupCommandDependencies = {}
): Promise<SixWeekFollowupCommandResult> {
  const visitorId = normalizeText(input.visitorId);
  const actorId = normalizeText(input.actorId);
  const careOutcome = normalizeText(input.careOutcome).toLowerCase();
  const notes = normalizeText(input.notes) || null;

  if (!visitorId) return commandFailure(400, "visitorId is required");
  if (input.weekNumber !== 6) {
    return commandFailure(400, "only historical week 6 care outcomes can be confirmed");
  }
  if (!isSixWeekCareOutcome(careOutcome)) {
    return commandFailure(400, "careOutcome must be connected or closed");
  }
  if (notes && notes.length > 2000) {
    return commandFailure(400, "notes must be 2000 characters or fewer");
  }
  if (!actorId) return commandFailure(400, "actorId is required");

  const trusted = dependencies.trustedMinistryActor;
  if (getEntraSixWeekQueueAuthorizationConfiguration() && trusted === undefined) {
    return commandFailure(403, "Verified ministry identity is required");
  }
  const actorResult = await requireActiveActor(actorId, dependencies);
  if (actorResult.failure) return actorResult.failure;

  const repository = repositoryFor(dependencies);
  const events = await repository.listByVisitor(visitorId);
  const plan = projectSixWeekVisitorFollowup(events);

  if (!plan) return commandFailure(404, "Follow-up plan not found");
  if (trusted !== undefined) {
    if (!trusted || trusted.active !== true || trusted.verifiedStaffId !== actorId ||
        actorResult.actor.staffId !== actorId ||
        trusted.role !== resolveTrustedMinistryRole({
          status: actorResult.actor.status, roleLabel: actorResult.actor.roleLabel ?? null
        }) || plan.visitorId !== visitorId || !mayReadSixWeekPlan(plan, trusted)) {
      return commandFailure(404, "Follow-up plan not found");
    }
    if (true && plan.ownerStaffId !== actorId) {
      return commandFailure(403, "Only the assigned follow-up owner may perform this action");
    }
    if (!contactWriterHoldEnabled()) return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
  } else {
    const authorizationFailure = requirePlanOwnerAuthorization(
      plan, actorResult.actor, input.administrativeOverrideVerified
    );
    if (authorizationFailure) return authorizationFailure;
  }

  const taskEvent = events.find(
    event =>
      event.type === "six_week_followup.task_completed" &&
      Number(event.data.weekNumber) === 6
  );

  if (!taskEvent) {
    return commandFailure(409, "Week 6 must be completed before confirming a care outcome");
  }
  if (taskEvent.data.contactMethod === "none") {
    return commandFailure(409, "Week 6 has no verified care contact");
  }
  if (getFeatureFlags().sixWeekCareRecoveryStatus) {
    return commandFailure(409, "Historical Care synchronization requires review");
  }

  const existingConfirmation = events.find(
    event =>
      event.type === "six_week_followup.task_care_outcome_recorded" &&
      Number(event.data.weekNumber) === 6
  );

  if (existingConfirmation) {
    if (trusted !== undefined &&
        (existingConfirmation.data.careOutcome !== careOutcome ||
         (existingConfirmation.data.notes ?? null) !== notes)) {
      return commandFailure(409, "Recorded care outcome differs");
    }
    await syncHistoricalSixWeekTaskCareOutcomeToCare(
      taskEvent,
      existingConfirmation,
      { recordCareEvent: dependencies.recordCareEvent }
    );

    return {
      accepted: true,
      status: 200,
      created: false,
      eventId: existingConfirmation.eventId,
      eventType: existingConfirmation.type,
      plan
    };
  }

  if (plan.tasks[5]?.careOutcome) {
    return commandFailure(409, "Week 6 care outcome is already recorded");
  }

  const occurredAt = (
    dependencies.now ?? (() => new Date().toISOString())
  )();

  const event: SixWeekFollowupEvent = {
    eventId: (dependencies.newEventId ?? defaultEventId)(),
    visitorId,
    type: "six_week_followup.task_care_outcome_recorded",
    occurredAt,
    actorId,
    data: {
      weekNumber: 6,
      careOutcome,
      notes
    }
  };

  const result = await appendAndProject({
    repository, asOf: occurredAt, successStatus: 202, event,
    expectedLastEventId: trusted !== undefined ? plan.lastEventId : undefined
  });

  if (!result.accepted) return result;

  await syncHistoricalSixWeekTaskCareOutcomeToCare(
    taskEvent,
    event,
    { recordCareEvent: dependencies.recordCareEvent }
  );

  return result;
}

export async function changeSixWeekFollowupStatus(
  input: ChangeSixWeekPlanStatusInput,
  dependencies: SixWeekFollowupCommandDependencies = {}
): Promise<SixWeekFollowupCommandResult> {
  const visitorId = normalizeText(input.visitorId);
  const actorId = normalizeText(input.actorId);
  const reason = normalizeText(input.reason) || null;

  if (!visitorId) return commandFailure(400, "visitorId is required");
  if (!actorId) return commandFailure(400, "actorId is required");
  if (!new Set(["pause", "resume", "cancel"]).has(input.action)) {
    return commandFailure(400, "action must be pause, resume, or cancel");
  }
  if ((input.action === "pause" || input.action === "cancel") && !reason) {
    return commandFailure(400, "reason is required for pause or cancel");
  }

  const trusted = dependencies.trustedMinistryActor;
  if (getEntraSixWeekQueueAuthorizationConfiguration() && trusted === undefined) {
    return commandFailure(403, "Verified ministry identity is required");
  }
  const actorResult = await requireActiveActor(actorId, dependencies);
  if (actorResult.failure) return actorResult.failure;

  const repository = repositoryFor(dependencies);
  const existing = projectSixWeekVisitorFollowup(
    await repository.listByVisitor(visitorId)
  );

  if (!existing) return commandFailure(404, "Follow-up plan not found");
  if (trusted !== undefined) {
    if (!trusted || trusted.active !== true || trusted.verifiedStaffId !== actorId ||
        actorResult.actor.staffId !== actorId ||
        trusted.role !== resolveTrustedMinistryRole({
          status: actorResult.actor.status, roleLabel: actorResult.actor.roleLabel ?? null
        }) || existing.visitorId !== visitorId || !mayReadSixWeekPlan(existing, trusted)) {
      return commandFailure(404, "Follow-up plan not found");
    }
    if ((input.action === "resume" || trusted.role === "staff") && existing.ownerStaffId !== actorId) {
      return commandFailure(403, "Only the assigned follow-up owner may perform this action");
    }
    if (!contactWriterHoldEnabled()) return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
  } else {
    const authorizationFailure = requirePlanOwnerAuthorization(
      existing, actorResult.actor, input.administrativeOverrideVerified
    );
    if (authorizationFailure) return authorizationFailure;
  }
  if (existing.status === "completed" || existing.status === "cancelled") {
    return commandFailure(409, "Follow-up plan is closed");
  }
  if (input.action === "pause" && existing.status === "paused") {
    return commandFailure(409, "Follow-up plan is already paused");
  }
  if (input.action === "resume" && existing.status !== "paused") {
    return commandFailure(409, "Only a paused follow-up plan can resume");
  }

  // Restrictive actions remain available. Resuming requires
  // canonical consent and an atomic transition by the owner.
  const coordinatedResume =
    input.action === "resume" &&
    contactWriterHoldEnabled() &&
    existing.ownerStaffId === actorId &&
    typeof repository.resumeConsentProtectedPlan === "function";

  if (input.action === "resume") {
    if (trusted !== undefined && !coordinatedResume) return commandFailure(503, CONTACT_WRITER_HOLD_MESSAGE);
    const consentFailure =
      await requireCurrentRegistrationConsent(
        visitorId, dependencies, coordinatedResume
      );

    if (consentFailure) return consentFailure;
  }

  const occurredAt = (
    dependencies.now ?? (() => new Date().toISOString())
  )();

  const eventType: SixWeekFollowupEventType =
    input.action === "pause"
      ? "six_week_followup.plan_paused"
      : input.action === "resume"
        ? "six_week_followup.plan_resumed"
        : "six_week_followup.plan_cancelled";

  const event: SixWeekFollowupEvent = {
    eventId: (dependencies.newEventId ?? defaultEventId)(),
    visitorId,
    type: eventType,
    occurredAt,
    actorId,
    data: { reason }
  };

  if (coordinatedResume && repository.resumeConsentProtectedPlan) {
    const result = await repository.resumeConsentProtectedPlan(
      event, trusted !== undefined ? existing.lastEventId : undefined
    );

    if (result === "blocked") {
      return commandFailure(409, "Current visitor consent does not permit resumption");
    }

    if (result === "conflict") {
      return commandFailure(409, "Follow-up plan changed; reload before resuming");
    }

    if (result !== "recorded") {
      return commandFailure(503, "Follow-up resumption unavailable");
    }

    const plan = projectSixWeekVisitorFollowup(
      await repository.listByVisitor(visitorId),
      occurredAt
    );

    if (!plan || plan.status !== "active") {
      return commandFailure(503, "Follow-up resumption requires reconciliation");
    }

    return {
      accepted: true,
      status: 202,
      created: true,
      eventId: event.eventId,
      eventType: event.type,
      plan
    };
  }

  return appendAndProject({
    repository,
    asOf: occurredAt,
    successStatus: 202,
    event,
    expectedLastEventId: trusted !== undefined ? existing.lastEventId : undefined
  });
}
