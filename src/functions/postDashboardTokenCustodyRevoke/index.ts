import { dashboardTokenCustodyHttp } from "../_shared/dashboardTokenCustodyLocal";

export async function postDashboardTokenCustodyRevoke(context: any, req: any): Promise<void> {
  await dashboardTokenCustodyHttp("revoke", context, req);
}
