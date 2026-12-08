import type { Visitor } from "../../repositories/visitorsRepository";
import type { MinistryAuthorizationContextV1 } from "../../contracts/ministryAuthorizationPolicy.v1";
import { projectSixWeekVisitorFollowup, projectSixWeekVisitorFollowups,
  type SixWeekVisitorFollowupPlan } from "../../domain/followups/projectSixWeekVisitorFollowup";
import { SixWeekFollowupEventsRepository } from "../../repositories/sixWeekFollowupEventsRepository";
import { mayReadSixWeekPlan } from "../followups/readSixWeekVisitorFollowups";
import { classifyConfiguredSyntheticVisitor, isConfiguredSyntheticVisitorId } from "../visitors/isSyntheticVisitorRecord";
import { readScopedCareCandidate, readScopedCareList, type ScopedCareDependencies } from "../care/readScopedCare";

export type PeopleScopeDependencies = {
  repository?: Pick<SixWeekFollowupEventsRepository, "listAll" | "listByVisitor">;
  care?: ScopedCareDependencies;
};

function eligible(plan: SixWeekVisitorFollowupPlan, actor: MinistryAuthorizationContextV1): boolean {
  return (plan.status === "active" || plan.status === "paused") &&
    !isConfiguredSyntheticVisitorId(plan.visitorId) &&
    mayReadSixWeekPlan(plan, actor);
}

function usable(actor: MinistryAuthorizationContextV1): boolean {
  return actor.active === true && typeof actor.verifiedStaffId === "string" &&
    actor.verifiedStaffId.trim() !== "" &&
    ["pastor", "ministry_leader", "staff"].includes(actor.role);
}

function basicIdentity(visitor: Visitor): Visitor {
  // A work assignment grants access to basic identity, not family, address,
  // contact details, or unrelated narrative/notes. Contact availability is
  // handled by the separate consent-protected task workflow.
  return { visitorId: visitor.visitorId, name: visitor.name,
    createdAt: visitor.createdAt, updatedAt: visitor.updatedAt };
}

export async function readScopedPerson(
  actor: MinistryAuthorizationContextV1,
  visitorId: string,
  getVisitor: (id: string) => Promise<Visitor | null>,
  dependencies: PeopleScopeDependencies = {}
): Promise<Visitor | null> {
  if (!usable(actor) || !visitorId || visitorId !== visitorId.trim()) return null;
  if (actor.role !== "pastor") {
    const repository = dependencies.repository ?? new SixWeekFollowupEventsRepository();
    const events = await repository.listByVisitor(visitorId);
    if (events.some(event => event.visitorId !== visitorId)) return null;
    const plan = projectSixWeekVisitorFollowup(events);
    if (!plan || plan.visitorId !== visitorId || !eligible(plan, actor)) return null;
  }
  const visitor = await getVisitor(visitorId);
  if (!visitor || visitor.visitorId !== visitorId) return null;
  return actor.role === "pastor" ? visitor : basicIdentity(visitor);
}

export async function readScopedDirectoryPerson(
  actor: MinistryAuthorizationContextV1,
  visitorId: string,
  getVisitor: (id: string) => Promise<Visitor | null>,
  dependencies: PeopleScopeDependencies = {}
): Promise<Visitor | null> {
  const person = await readScopedPerson(actor, visitorId, getVisitor, dependencies);
  if (person || !usable(actor) || actor.role === "pastor" ||
      !visitorId || visitorId !== visitorId.trim()) return person;
  let verifiedVisitor: Visitor | null = null;
  const care = await readScopedCareCandidate(actor, visitorId, {
    ...dependencies.care,
    readVisitor: async id => {
      verifiedVisitor = await getVisitor(id);
      return verifiedVisitor;
    }
  });
  return care && verifiedVisitor ? basicIdentity(verifiedVisitor) : null;
}

export async function readScopedPeople(
  actor: MinistryAuthorizationContextV1,
  limit: number,
  getVisitor: (id: string) => Promise<Visitor | null>,
  listVisitors: (limit: number) => Promise<{ items: Visitor[]; count: number }>,
  dependencies: PeopleScopeDependencies = {}
): Promise<{ items: Array<Visitor & { isConfiguredSynthetic: boolean }>; count: number }> {
  if (!usable(actor)) return { items: [], count: 0 };
  if (actor.role === "pastor") {
    const result = await listVisitors(limit);
    return { count: result.count, items: result.items.map(classifyConfiguredSyntheticVisitor) };
  }
  const repository = dependencies.repository ?? new SixWeekFollowupEventsRepository();
  const plans = projectSixWeekVisitorFollowups(await repository.listAll())
    .filter(plan => eligible(plan, actor));
  const resolved = new Map<string, Promise<Visitor | null>>();
  const resolveVisitor = (id: string) => {
    let visitor = resolved.get(id);
    if (!visitor) {
      visitor = getVisitor(id);
      resolved.set(id, visitor);
    }
    return visitor;
  };
  const care = await readScopedCareList(actor, {}, {
    ...dependencies.care,
    readVisitor: resolveVisitor
  });
  // Resolve only authorized IDs; never page a congregation-wide list and
  // filter afterward. Count only existing authorized profiles.
  const ids = [...new Set([...plans.map(plan => plan.visitorId),
    ...care.items.map(item => item.visitorId)])];
  const people: Visitor[] = [];
  for (const id of ids) {
    const visitor = await resolveVisitor(id);
    if (visitor?.visitorId === id) people.push(basicIdentity(visitor));
  }
  people.sort((a, b) => {
    const time = (b.updatedAt || b.createdAt || "").localeCompare(a.updatedAt || a.createdAt || "");
    return time || a.visitorId.localeCompare(b.visitorId);
  });
  return { count: people.length, items: people.slice(0, limit).map(classifyConfiguredSyntheticVisitor) };
}
