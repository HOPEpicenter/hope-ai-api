import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import { requireAuthenticatedMinistryActor } from "./authenticatedMinistryActor";
import type { ResolveTrustedMinistryAuthorizationContextDependencies } from "../../services/authorization/resolveTrustedMinistryAuthorizationContext";

export type CompositePersonReadDependencies = {
  identity?: ResolveTrustedMinistryAuthorizationContextDependencies;
};

export type CompositePersonReadAuthorization =
  | { ok: true; enforced: boolean }
  | { ok: false; status: number; body: { ok: false; error: string } };

/** Mixed care/formation/risk/history projections are not a basic person
 * record. Until section-level scope and confidentiality are implemented,
 * only a verified pastor may access these existing composite views.
 * This does not grant restricted-note privileges or authorize mutations.
 * Preserve the existing runtime behavior when the coordinated gate is off.
 */
export async function authorizeCompositePersonRead(
  req: any, dependencies: CompositePersonReadDependencies = {}
): Promise<CompositePersonReadAuthorization> {
  try {
    const configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    if (!configuration) return { ok: true, enforced: false };
    const verified = await requireAuthenticatedMinistryActor(req, configuration, dependencies.identity);
    if (!verified.ok) return verified;
    if (verified.actor.role !== "pastor") {
      return { ok: false, status: 403, body: { ok: false, error: "Unauthorized" } };
    }
    return { ok: true, enforced: true };
  } catch {
    return { ok: false, status: 503, body: { ok: false, error: "Ministry authorization unavailable" } };
  }
}
