import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import { requireAuthenticatedMinistryActor } from "./authenticatedMinistryActor";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";
import type { MinistryAuthorizationContextV1 } from "../../contracts/ministryAuthorizationPolicy.v1";

export type CareReadIdentityDependencies = { identity?: ResolveTrustedMinistryAuthorizationContextDependencies };

export async function authorizeCareRead(req: any, deps: CareReadIdentityDependencies = {}): Promise<
  { ok: true; actor: MinistryAuthorizationContextV1 | null } |
  { ok: false; status: number; body: { ok: false; error: string } }
> {
  const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
  if (!configuration) return { ok: true, actor: null };
  const verified = await requireAuthenticatedMinistryActor(req, configuration, deps.identity);
  if (!verified.ok) return verified;
  if (!["pastor", "ministry_leader", "staff"].includes(verified.actor.role)) {
    return { ok: false, status: 403, body: { ok: false, error: "Unauthorized" } };
  }
  return { ok: true, actor: verified.actor };
}

/** Care has no canonical responsible ministry area yet. Do not infer
 * reassignment authority from the actor's affiliation or personal queue. */
export async function authorizeCareMutation(req: any, deps: CareReadIdentityDependencies = {}) {
  const verified = await authorizeCareRead(req, deps);
  if (!verified.ok) return verified;
  if (verified.actor && verified.actor.role !== "pastor") {
    return { ok: false as const, status: 403, body: { ok: false, error: "Unauthorized" } };
  }
  return verified;
}
