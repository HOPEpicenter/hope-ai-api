import { readCanonicalStaffDirectory } from "../staff/readCanonicalStaffDirectory";
import { readMinistryAreas } from "./ministryAreaCommands";

export async function readPastoralMinistryAreas(
  dependencies: {
    readAreas?: typeof readMinistryAreas;
    readStaff?: typeof readCanonicalStaffDirectory;
  } = {}
): Promise<Array<{ ministryAreaId: string; displayName: string; activeStaffCount: number }>> {
  const [areas, staff] = await Promise.all([
    (dependencies.readAreas ?? readMinistryAreas)(),
    (dependencies.readStaff ?? readCanonicalStaffDirectory)()
  ]);
  if (!Array.isArray(areas) || !Array.isArray(staff)) {
    throw new Error("Ministry Area authority unavailable");
  }
  const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  const ids = new Set<string>();
  for (const area of areas) {
    if (!area || typeof area.ministryAreaId !== "string" ||
        !idPattern.test(area.ministryAreaId) || ids.has(area.ministryAreaId) ||
        typeof area.displayName !== "string" || !area.displayName.trim() ||
        (area.status !== "active" && area.status !== "inactive")) {
      throw new Error("Ministry Area authority unavailable");
    }
    ids.add(area.ministryAreaId);
  }
  const staffIds = new Set<string>();
  for (const person of staff) {
    if (!person || typeof person.staffId !== "string" ||
        !idPattern.test(person.staffId) || staffIds.has(person.staffId)) {
      throw new Error("Staff authority unavailable");
    }
    staffIds.add(person.staffId);
  }
  return areas.filter(area => area.status === "active").map(area => ({
    ministryAreaId: area.ministryAreaId,
    displayName: area.displayName,
    activeStaffCount: staff.filter(person =>
      person.status === "active" && person.ministryAreaId === area.ministryAreaId
    ).length
  }));
}
