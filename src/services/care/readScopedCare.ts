import {
  getFormationProfilesTableClient, listFormationProfiles, readCorrectionAwareFormationProfile,
  mayExposeCommittedCareAssignment, type FunctionFormationProfileEntity
} from "../../functions/_shared/formation";
import { getVisitorById } from "../../functions/_shared/visitorsRepository";
import type { MinistryAuthorizationContextV1 } from "../../contracts/ministryAuthorizationPolicy.v1";
import { isSyntheticVisitorRecord, isConfiguredSyntheticVisitorId } from "../visitors/isSyntheticVisitorRecord";
import { isTerminalFollowupOutcome } from "../followups/isTerminalFollowupOutcome";
import { readCareCandidateList } from "./readCareCandidateList";
import type { CanonicalCareProjectionFilters } from "./readCanonicalCareProjection";
import type { CareCandidate } from "./careCandidateContracts";

export type ScopedCareDependencies = {
  listPage?: (cursor?: string) => Promise<{ items: FunctionFormationProfileEntity[]; cursor: string | null }>;
  readProfile?: (visitorId: string) => Promise<FunctionFormationProfileEntity | null>;
  readVisitor?: typeof getVisitorById;
  verifyAssignment?: typeof mayExposeCommittedCareAssignment;
};

function usable(actor: MinistryAuthorizationContextV1): boolean {
  return actor.active === true && !!actor.verifiedStaffId &&
    ["staff", "ministry_leader"].includes(actor.role);
}

/** Only an exact current, consent-protected Care assignment is evidence. */
async function verifiedInput(actor: MinistryAuthorizationContextV1,
  profile: FunctionFormationProfileEntity, deps: ScopedCareDependencies) {
  const id = profile.visitorId;
  if (!usable(actor) || typeof id !== "string" || !id || id.trim() !== id ||
      profile.partitionKey !== "VISITOR" || profile.rowKey !== id ||
      typeof profile.assignedTo !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(profile.assignedTo) ||
      isConfiguredSyntheticVisitorId(id) ||
      isTerminalFollowupOutcome(profile.lastFollowupOutcome)) return null;
  const individual = profile.assignedTo === actor.verifiedStaffId;
  const area = profile.responsibleMinistryAreaId;
  const led = actor.role === "ministry_leader" &&
    typeof area === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(area) &&
    Array.isArray(actor.ledMinistryAreaIds) && actor.ledMinistryAreaIds.includes(area);
  if (!individual && !led) return null;
  const at = profile.lastFollowupAssignedAt;
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) ||
      new Date(at).toISOString() !== at) return null;
  if (!(await (deps.verifyAssignment ?? mayExposeCommittedCareAssignment)(profile))) return null;
  const visitor = await (deps.readVisitor ?? getVisitorById)(id);
  if (!visitor || visitor.visitorId !== id || isSyntheticVisitorRecord(visitor)) return null;
  return { visitorId: id, assignedTo: profile.assignedTo,
    lastFollowupOutcome: "needs_care", lastFollowupOutcomeAt: at };
}

export async function readScopedCareCandidate(actor: MinistryAuthorizationContextV1,
  visitorId: string, deps: ScopedCareDependencies = {}): Promise<CareCandidate | null> {
  if (!usable(actor) || !visitorId || visitorId.trim() !== visitorId) return null;
  const profile = await (deps.readProfile ?? (id =>
    readCorrectionAwareFormationProfile(getFormationProfilesTableClient(), id)))(visitorId);
  if (!profile || profile.visitorId !== visitorId) return null;
  const input = await verifiedInput(actor, profile, deps);
  return input ? readCareCandidateList({ profiles: [input] }).items[0] ?? null : null;
}

export async function readScopedCareList(actor: MinistryAuthorizationContextV1,
  filters: CanonicalCareProjectionFilters, deps: ScopedCareDependencies = {}) {
  const profiles: Array<NonNullable<Awaited<ReturnType<typeof verifiedInput>>>> = [];
  if (!usable(actor)) return readCareCandidateList({ profiles, ...filters });
  const readPage = deps.listPage ?? (cursor =>
    listFormationProfiles(getFormationProfilesTableClient(), { limit: 200, cursor }));
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await readPage(cursor);
    for (const profile of page.items) {
      if (seen.has(profile.visitorId)) throw new Error("Ambiguous Care profile");
      seen.add(profile.visitorId);
      const input = await verifiedInput(actor, profile, deps);
      if (input) profiles.push(input);
    }
    cursor = page.cursor ?? undefined;
    if (cursor) {
      if (cursors.has(cursor)) throw new Error("Care pagination unavailable");
      cursors.add(cursor);
    }
  } while (cursor);
  return readCareCandidateList({ profiles, ...filters });
}
