import { dashboardTokenCustodyHttp } from "../_shared/dashboardTokenCustodyLocal";

export async function postDashboardTokenCustodyResolve(context: any, req: any): Promise<void> {
  await dashboardTokenCustodyHttp("resolve", context, req);
}
