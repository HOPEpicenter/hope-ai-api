import type { MinistryAuthorizationContextV1 } from "../../contracts/ministryAuthorizationPolicy.v1";
import { getFeatureFlags } from "../../config/featureFlags";
import { SixWeekFollowupEventsRepository } from "../../repositories/sixWeekFollowupEventsRepository";

type RecoveryRepository = Pick<
  SixWeekFollowupEventsRepository, "listByVisitor" | "readCareSyncReceipt"
>;

export async function readSixWeekCareRecoveryStatus(
  visitorId: string,
  actor: MinistryAuthorizationContextV1,
  repository: RecoveryRepository = new SixWeekFollowupEventsRepository()
): Promise<{
  tasks: Array<{
    weekNumber: number;
    status: "pending" | "review_required";
    receipt: "pending" | "complete" | "missing" | "unverified";
    reviewRequired: true;
  }>;
}> {
  if (!getFeatureFlags().sixWeekCareRecoveryStatus) {
    throw new Error("Care synchronization status is disabled");
  }
  if (!actor || actor.active !== true || actor.role !== "pastor" ||
      !actor.verifiedStaffId) {
    throw new Error("Pastor authority required");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(visitorId)) {
    throw new Error("Invalid visitor identity");
  }
  const events = await repository.listByVisitor(visitorId);
  const tasks: Awaited<ReturnType<typeof readSixWeekCareRecoveryStatus>>["tasks"] = [];
  const weeks = new Set<number>();
  for (const event of events) {
    if (event.visitorId !== visitorId) {
      throw new Error("Inconsistent follow-up evidence");
    }
    if (event.type !== "six_week_followup.task_completed") continue;
    const week = event.data.weekNumber;
    if (!Number.isInteger(week) || typeof week !== "number" ||
        week < 1 || week > 6 || weeks.has(week) ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(event.eventId)) {
      throw new Error("Invalid follow-up task evidence");
    }
    weeks.add(week);
    if (event.data.contactMethod === "none") continue;
    if (!["call", "email", "in_person"].includes(String(event.data.contactMethod))) {
      tasks.push({ weekNumber: week, status: "review_required", receipt: "unverified", reviewRequired: true });
      continue;
    }
    const receipt = await repository.readCareSyncReceipt(event);
    if (receipt === "not_required") throw new Error("Inconsistent Care synchronization evidence");
    tasks.push({
      weekNumber: week,
      status: receipt === "pending" ? "pending" : "review_required",
      receipt,
      reviewRequired: true
    });
  }
  tasks.sort((a, b) => a.weekNumber - b.weekNumber);
  return { tasks };
}
