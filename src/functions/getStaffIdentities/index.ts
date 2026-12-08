import { requireApiKeyForFunction } from "../_shared/apiKey";
import { readCanonicalStaffDirectory } from "../../services/staff/readCanonicalStaffDirectory";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import { getEntraStaffAuthorizationConfiguration } from "../../config/entraStaffAuthorization";
import { requireAuthenticatedMinistryActor } from "../_shared/authenticatedMinistryActor";
import { requireAdminStaffActorForFunction } from "../_shared/adminStaffActor";
import { readUnambiguousHeader } from "../_shared/unambiguousRequestHeaders";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

export async function getStaffIdentities(
  context: any,
  req: any
): Promise<void> {
  const requestId = getRequestId(req);

  try {
    const auth = requireApiKeyForFunction(req);

    if (!auth.ok) {
      context.log.warn("getStaffIdentities auth rejected");

      context.res = {
        status: auth.status,
        headers: {
          "content-type": "application/json; charset=utf-8"
        },
        body: {
          ...auth.body,
          authRejectedBy: "getStaffIdentities"
        }
      };

      return;
    }

    let configuration = getEntraSixWeekQueueAuthorizationConfiguration();
    const adminConfiguration = getEntraStaffAuthorizationConfiguration();
    if (!configuration) {
      if (adminConfiguration.enforcementEnabled) {
        if (!adminConfiguration.verificationConfiguration) {
          throw new Error("Missing Staff authorization configuration");
        }
        configuration = adminConfiguration.verificationConfiguration;
      }
    }
    let fullDirectory = !configuration;
    if (configuration) {
      const adminKey = readUnambiguousHeader(req, "x-admin-api-key");
      if (adminKey.present && (!adminKey.valid || !adminKey.value)) {
        context.res = {
          status: 401,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ok: false, error: "Unauthorized", requestId }
        };
        return;
      }
      const verified = adminKey.present
        ? await requireAdminStaffActorForFunction(req)
        : await requireAuthenticatedMinistryActor(req, configuration);
      if (!verified.ok) {
        context.res = {
          status: verified.status,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ...verified.body, requestId, authRejectedBy: "getStaffIdentities" }
        };
        return;
      }
      fullDirectory = adminKey.present;
    }

    const directory = await readCanonicalStaffDirectory();
    const items = fullDirectory
      ? directory
      : directory.filter(item => item.status === "active").map(item => ({
          staffId: item.staffId,
          displayName: item.displayName,
          roleLabel: item.roleLabel,
          status: item.status
        }));

    context.res = {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8"
      },
      body: {
        ok: true,
        requestId,
        count: items.length,
        items
      }
    };
  } catch (err: any) {
    logFunctionError(context, "getStaffIdentities", err, {
      requestId
    });

    context.res = {
      status: 500,
      headers: {
        "content-type": "application/json; charset=utf-8"
      },
      body: apiErrorBody(
        "GET_STAFF_IDENTITIES_FAILED",
        "Unexpected staff identities error",
        requestId
      )
    };
  }
}
