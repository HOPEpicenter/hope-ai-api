import { contactWriterHoldEnabled, CONTACT_WRITER_HOLD_MESSAGE } from "./permanentVisitorContactWriterHold";
import { requireCurrentRegistrationContactPermission } from "./requireCurrentRegistrationContactPermission";

export async function assessRegistrationContactWork(
  visitorId: string
): Promise<"visible" | "restricted" | "unverified"> {
  const failure = await requireCurrentRegistrationContactPermission(visitorId);
  if (!failure) return "visible";
  if (failure.reason === "unverified") return "unverified";
  if (failure.status === 409 || (contactWriterHoldEnabled() && failure.error === CONTACT_WRITER_HOLD_MESSAGE)) return "restricted";
  throw new Error("Current registration consent could not be verified");
}

export async function mayExposeRegistrationContactWork(visitorId: string): Promise<boolean> {
  return (await assessRegistrationContactWork(visitorId)) === "visible";
}
