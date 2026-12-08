import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";

export function holdAlternateCareOwnership(type: unknown):
  { status: number; body: { ok: false; error: string } } | null {
  const eventType = typeof type === "string" ? type.trim() : "";
  if (eventType !== "FOLLOWUP_ASSIGNED" && eventType !== "FOLLOWUP_UNASSIGNED") {
    return null;
  }
  try {
    return getEntraSixWeekQueueAuthorizationConfiguration()
      ? { status: 403, body: { ok: false, error: "Use the protected Care ownership workflow" } }
      : null;
  } catch (error) {
    console.error("Alternate Care ownership authorization unavailable", error);
    return { status: 503, body: { ok: false, error: "Care ownership authorization unavailable" } };
  }
}
