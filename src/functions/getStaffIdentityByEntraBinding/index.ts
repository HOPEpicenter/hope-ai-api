import { requireApiKeyForFunction } from "../_shared/apiKey";
import {
  readCanonicalStaffDirectory,
  readCanonicalStaffIdentityByEntraBinding
} from "../../services/staff/readCanonicalStaffDirectory";
import { normalizeEntraStaffBinding } from "../../domain/staff/projectStaffDirectory";
import { getEntraSixWeekQueueAuthorizationConfiguration } from "../../config/entraSixWeekQueueAuthorization";
import { getEntraStaffAuthorizationConfiguration } from "../../config/entraStaffAuthorization";
import { requireAdminStaffActorForFunction } from "../_shared/adminStaffActor";
import { parseBearerToken, readUnambiguousHeader } from "../_shared/unambiguousRequestHeaders";
import { authorizeStaffInvitationActivation } from "../../services/authorization/authorizeStaffInvitationActivation";
import {
  apiErrorBody,
  getRequestId,
  logFunctionError
} from "../../shared/observability/functionObservability";

export async function getStaffIdentityByEntraBinding(
  context: any,
  req: any
): Promise<void> {
  const requestId = getRequestId(req);

  try {
    const auth = requireApiKeyForFunction(req);

    if (!auth.ok) {
      context.res = {
        status: auth.status,
        headers: {
          "content-type": "application/json; charset=utf-8"
        },
        body: {
          ...auth.body,
          requestId,
          authRejectedBy: "getStaffIdentityByEntraBinding"
        }
      };
      return;
    }

    const ministryConfiguration = getEntraSixWeekQueueAuthorizationConfiguration();
    const adminConfiguration = getEntraStaffAuthorizationConfiguration();
    const entraTenantId = String(req?.params?.entraTenantId ?? "").trim();
    const entraObjectId = String(req?.params?.entraObjectId ?? "").trim();

    if (ministryConfiguration || adminConfiguration.enforcementEnabled) {
      const deny = (status: number) => {
        context.res = {
          status,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { ok: false, error: "Unauthorized", requestId, authRejectedBy: "getStaffIdentityByEntraBinding" }
        };
      };
      const adminKey = readUnambiguousHeader(req, "x-admin-api-key");
      if (adminKey.present && (!adminKey.valid || !adminKey.value)) {
        deny(401);
        return;
      }
      const administrator = adminKey.present;
      if (administrator) {
        const result = await requireAdminStaffActorForFunction(req);
        if (!result.ok) {
          deny(result.status);
          return;
        }
      } else {
        const bearer = parseBearerToken(req);
        if (!bearer) {
          deny(401);
          return;
        }
        const configuration = ministryConfiguration ??
          adminConfiguration.verificationConfiguration;
        if (!configuration) throw new Error("Missing Staff authorization configuration");
        const decision = await authorizeStaffInvitationActivation(
          bearer, entraTenantId, entraObjectId, configuration
        );
        if (!decision.allowed) {
          deny(decision.reason === "identity_mismatch" ? 403 : 401);
          return;
        }
      }

      const binding = normalizeEntraStaffBinding(entraTenantId, entraObjectId);
      if (!binding) {
        deny(403);
        return;
      }
      const directory = await readCanonicalStaffDirectory();
      const matches = directory.filter(record => {
        const candidate = normalizeEntraStaffBinding(record.entraTenantId, record.entraObjectId);
        return candidate?.entraTenantId === binding.entraTenantId &&
          candidate.entraObjectId === binding.entraObjectId;
      });
      if (matches.length !== 1 || !matches[0].staffId ||
          matches[0].staffId !== matches[0].staffId.trim() ||
          directory.filter(record => record.staffId === matches[0].staffId).length !== 1) {
        deny(403);
        return;
      }
      const item = matches[0];
      if (!["active", "inactive", "pending"].includes(item.status)) {
        deny(403);
        return;
      }
      if (!administrator) {
        const claims = ["x-hope-staff-actor-id", "x-hope-admin-actor-id"]
          .map(name => readUnambiguousHeader(req, name));
        if (claims.some(claim => claim.present &&
            (!claim.valid || !claim.value || claim.value !== item.staffId))) {
          deny(403);
          return;
        }
      }
      context.res = {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: {
          ok: true, requestId,
          item: administrator ? item : {
            staffId: item.staffId,
            displayName: item.displayName,
            roleLabel: item.roleLabel,
            status: item.status
          }
        }
      };
      return;
    }
    const item = await readCanonicalStaffIdentityByEntraBinding(
      entraTenantId,
      entraObjectId
    );

    if (!item) {
      context.res = {
        status: 404,
        headers: {
          "content-type": "application/json; charset=utf-8"
        },
        body: {
          ok: false,
          requestId,
          error: "Canonical Staff Identity not found"
        }
      };
      return;
    }

    context.res = {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8"
      },
      body: {
        ok: true,
        requestId,
        item
      }
    };
  } catch (err: any) {
    logFunctionError(context, "getStaffIdentityByEntraBinding", err, {
      requestId
    });

    context.res = {
      status: 500,
      headers: {
        "content-type": "application/json; charset=utf-8"
      },
      body: apiErrorBody(
        "GET_STAFF_IDENTITY_BY_ENTRA_BINDING_FAILED",
        "Unexpected Staff Identity lookup error",
        requestId
      )
    };
  }
}
