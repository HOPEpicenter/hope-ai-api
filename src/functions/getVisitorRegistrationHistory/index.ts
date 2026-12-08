import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import { readScopedPerson, type PeopleScopeDependencies } from "../../services/authorization/readScopedPeople";
import { getVisitorById } from "../_shared/visitorsRepository";
import { requireApiKeyForFunction } from "../_shared/apiKey";
import { canAssignCareOwner } from "../../services/authorization/pastoralAuthorization";
import {
  createPermanentVisitorConsentRepository,
  type ConsentAuthorityRead
} from "../../repositories/permanentVisitorConsentRepository";
import { permitsContactWork } from "../../domain/followups/permanentVisitorConsentAuthority";
import { getTableClient } from "../_shared/tableClient";
import { readHighRiskStaffVisibility } from "../_shared/highRiskStaffActor";
import { readCanonicalVisitorRegistrationFamilyHistory } from "../../services/visitors/readCanonicalVisitorRegistrationFamilyHistory";
import { contactWriterHoldEnabled } from "../../services/followups/permanentVisitorContactWriterHold";
import { readLatestRegistrationConsent } from "../../services/followups/readLatestRegistrationConsent";

type Dependencies = {
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
  scope?: PeopleScopeDependencies;
  getRecord?: typeof getVisitorById;
  readStaff?: Parameters<typeof readHighRiskStaffVisibility>[1];
  readHistory?: typeof readCanonicalVisitorRegistrationFamilyHistory;
  readConsent?: typeof readLatestRegistrationConsent;
  readCareAuthority?: (
    visitorId: string
  ) => Promise<ConsentAuthorityRead>;
};

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Staff-only read. Never accepts public visitor bridge credentials as authority.
 * The coordinated gate requires independently verified delegated identity.
 * Scoped nonpastoral reads disclose attendance counts but not child identities
 * or unrelated personal registration details. The disabled gate preserves
 * the legacy wire contract and actor boundary.
 */
export async function getVisitorRegistrationHistory(
  context: any, req: any, deps: Dependencies = {}
): Promise<void> {
  const reply = (status: number, body: Record<string, unknown>) => {
    context.res = {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store"
      },
      body
    };
  };
  const unavailable = () => reply(503, { ok: false, error: "REGISTRATION_HISTORY_UNAVAILABLE" });
  if (process.env.FEATURE_PERMANENT_VISITOR_REGISTRATION_HISTORY !== "true") {
    reply(404, { ok: false, error: "NOT_FOUND" });
    return;
  }
  try {
    const auth = requireApiKeyForFunction(req);
    if (!auth.ok) { reply(auth.status, auth.body); return; }
    const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    let verifiedActor: import("../../contracts/ministryAuthorizationPolicy.v1").MinistryAuthorizationContextV1 | undefined;
    let childDetailsVisible: boolean;
    let mayAssignCare: boolean;
    if (configuration) {
      const verified = await requireAuthenticatedMinistryActor(req, configuration, deps.identity);
      if (!verified.ok) { reply(verified.status, verified.body); return; }
      verifiedActor = verified.actor;
      if (!["pastor", "ministry_leader", "staff"].includes(verifiedActor.role)) {
        reply(403, { ok: false, error: "Unauthorized" }); return;
      }
      childDetailsVisible = verifiedActor.role === "pastor";
      // Until Care has its own scoped assignment boundary, do not advertise
      // the capability to nonpastoral actors.
      mayAssignCare = verifiedActor.role === "pastor";
    } else {
      const visibility = await readHighRiskStaffVisibility(req, deps.readStaff);
      if (!visibility.ok) { reply(visibility.status, visibility.body); return; }
      childDetailsVisible = visibility.canViewHighRiskAlerts;
      mayAssignCare = canAssignCareOwner(visibility.actor);
    }
    if (String(req?.method ?? "").toUpperCase() !== "GET") {
      reply(405, { ok: false, error: "METHOD_NOT_ALLOWED" }); return;
    }
    const visitorId: unknown = req?.params?.id;
    if (typeof visitorId !== "string" || !ID.test(visitorId)) {
      reply(400, { ok: false, error: "INVALID_VISITOR_ID" }); return;
    }
    if (verifiedActor) {
      const person = await readScopedPerson(verifiedActor, visitorId,
        deps.getRecord ?? getVisitorById, deps.scope);
      if (!person) { reply(404, { ok: false, error: "NOT_FOUND" }); return; }
    }
    const basicHistoryOnly = verifiedActor !== undefined && verifiedActor.role !== "pastor";
    const history = await (deps.readHistory ?? readCanonicalVisitorRegistrationFamilyHistory)(visitorId);
    if (history.status !== "ready") { unavailable(); return; }
    const decision = await (deps.readConsent ?? readLatestRegistrationConsent)(visitorId);
    // Preserve the existing dashboard wire contract. Pending verification is
    // not a verified decline; hide contact controls without erasing history.
    const currentConsent = decision === "pending_verification" ||
      decision === "not_initialized" || decision === "unknown" ||
      (contactWriterHoldEnabled() && (decision === "granted" || decision === "legacy_no_evidence"))
      ? "unavailable" : decision;
    if (!["granted", "declined", "legacy_no_evidence", "unavailable"].includes(currentConsent)) {
      unavailable(); return;
    }
    // No raw receipt or child fingerprint is returned. For ordinary staff
    // only the attendance count is needed, not children's identifiers.
    const items = history.items.map(item => {
      const family = item.familyAttendance;
      return {
        submissionId: item.submissionId,
        serviceId: item.serviceId,
        recordedAt: item.recordedAt,
        visitType: item.visitType,
        churchHome: basicHistoryOnly ? null : item.churchHome,
        interests: basicHistoryOnly ? [] : item.interests,
        invitedBy: basicHistoryOnly ? null : item.invitedBy,
        contactConsentAtRegistration: item.contactConsentAtRegistration,
        familyAttendance: family.status === "recorded" ? {
          status: family.status,
          recordedAt: family.recordedAt,
          childCount: family.childCount,
          purpose: family.purpose,
          relationshipStatus: family.relationshipStatus,
          ...(childDetailsVisible ? { children: family.children.map(child => ({
            firstName: child.firstName, ageGroup: child.ageGroup
          })) } : {})
        } : { status: "not_confirmed" }
      };
    });
    let careAssignment:
      | {
          workflow: "consent_protected_care_assignment";
          expectedConsentRevision: number;
        }
      | undefined;

    if (contactWriterHoldEnabled() &&
        process.env.FEATURE_PERMANENT_VISITOR_CARE_ASSIGNMENT === "true" &&
        decision === "granted" &&
        mayAssignCare) {

      const cutover =
        process.env.HOPE_PERMANENT_VISITOR_CONSENT_CUTOVER;

      if (cutover &&
          Number.isFinite(Date.parse(cutover)) &&
          new Date(cutover).toISOString() === cutover) {

        try {
          const authority = await (
            deps.readCareAuthority ??
            (async (id: string) =>
              createPermanentVisitorConsentRepository(
                getTableClient("VisitorFollowupEvents"), true
              ).read(id))
          )(visitorId);

          if (authority.status === "ready" &&
              permitsContactWork(authority.state)) {
            careAssignment = {
              workflow: "consent_protected_care_assignment",
              expectedConsentRevision: authority.state.revision
            };
          }
        } catch {
          // Preserve history while withholding unavailable
          // assignment capability.
        }
      }
    }

    reply(200, {
      ok: true, visitorId, currentConsent,
      ...(careAssignment ? { careAssignment } : {}),
      ...(contactWriterHoldEnabled() && decision === "granted" &&
          (!verifiedActor || verifiedActor.role === "pastor")
        ? { sixWeekEnrollment: "consent_protected_staff" }
        : {}),
      childDetailsVisible,
      history: { status: "ready", registrationCount: history.registrationCount, truncated: history.truncated, items }
    });
  } catch {
    unavailable();
  }
}
