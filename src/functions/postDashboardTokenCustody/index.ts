import { dashboardTokenCustodyHttp } from "../_shared/dashboardTokenCustodyLocal";

export async function postDashboardTokenCustody(context: any, req: any): Promise<void> {
  await dashboardTokenCustodyHttp("create", context, req);
}
