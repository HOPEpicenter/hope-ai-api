import { AzureNamedKeyCredential, TableClient } from "@azure/data-tables";
import type { EntraStaffTokenVerificationConfiguration } from "../services/authorization/verifyEntraStaffAccessToken";

export type CustodyEnvironment = Readonly<Record<string, string | undefined>>;

export function requireLocalCustody(environment: CustodyEnvironment): string {
  // Check before constructing clients, invoking providers, or reading storage.
  if (process.env.NODE_ENV === "production" || environment.NODE_ENV === "production" ||
      !["test", "development"].includes(environment.NODE_ENV ?? "") ||
      environment.FEATURE_HOPE_DASHBOARD_TOKEN_CUSTODY !== "true") {
    throw new Error("Local token custody is disabled");
  }
  const endpoint = new URL(environment.HOPE_LOCAL_CUSTODY_TABLE_ENDPOINT ?? "");
  if (endpoint.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname) ||
      endpoint.pathname !== "/devstoreaccount1" ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Loopback Azurite Table endpoint required");
  }
  return endpoint.href;
}

export function localCustodyTable(endpoint: string, tableName: string): TableClient {
  // Public Azurite emulator credential, never an Azure account credential.
  return new TableClient(endpoint, tableName, new AzureNamedKeyCredential(
    "devstoreaccount1",
    "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw=="
  ), { allowInsecureConnection: true });
}

export function localCustodyVerification(
  environment: CustodyEnvironment
): EntraStaffTokenVerificationConfiguration {
  const tenantId = environment.HOPE_LOCAL_CUSTODY_TENANT_ID ?? "";
  const audience = environment.HOPE_LOCAL_CUSTODY_API_AUDIENCE ?? "";
  const clientId = environment.HOPE_LOCAL_CUSTODY_CLIENT_ID ?? "";
  const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!guid.test(tenantId) || !guid.test(clientId) ||
      !audience || /[\s\u0000-\u001f\u007f]/.test(audience) ||
      audience.toLowerCase() === clientId.toLowerCase()) {
    throw new Error("Local delegated identity configuration required");
  }
  const issuer = `https://login.microsoftonline.com/${tenantId.toLowerCase()}/v2.0`;
  if (environment.HOPE_LOCAL_CUSTODY_ISSUER !== issuer) {
    throw new Error("Configured issuer must match the local tenant");
  }
  return {
    tenantId, audience, allowedClientApplicationIds: [clientId],
    requiredPermissions: { scopes: ["staff.access"], roles: [] }
  };
}
