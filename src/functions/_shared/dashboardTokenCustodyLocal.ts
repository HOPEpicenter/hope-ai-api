import { timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, type JSONWebKeySet } from "jose";
import {
  localCustodyTable, localCustodyVerification, requireLocalCustody,
  type CustodyEnvironment
} from "../../config/dashboardTokenCustodyLocal";
import { projectStaffDirectory, type StaffEvent } from "../../domain/staff/projectStaffDirectory";
import type { TableClient } from "@azure/data-tables";
import {
  DashboardTokenCustodyLocal, LocalCustodyDenied, type LocalCustodyDependencies
} from "../../services/authorization/dashboardTokenCustodyLocal";
import { readUnambiguousHeader } from "./unambiguousRequestHeaders";

export type LocalCustodyAction = "create" | "resolve" | "revoke";
export type LocalCustodyProvider = (
  endpoint: string, environment: CustodyEnvironment
) => Promise<LocalCustodyDependencies>;

export async function readLocalCustodyStaffDirectory(table: TableClient) {
  // Read canonical events from the guarded loopback client only. The legacy
  // repository's module-level storage factory can select cloud credentials.
  const events: StaffEvent[] = [];
  for await (const row of table.listEntities<any>()) {
    if (row.rowKey === "__staff_security__head" ||
        row.rowKey?.startsWith("__staff_security__receipt__")) continue;
    if (!["staff.created", "staff.updated", "staff.deactivated", "staff.invited", "staff.activated"].includes(row.type) ||
        ["eventId", "staffId", "occurredAt", "actorId", "dataJson"].some(name =>
          typeof row[name] !== "string" || !row[name]) ||
        !Number.isFinite(Date.parse(row.occurredAt))) throw new Error("Identity unavailable");
    const data = JSON.parse(row.dataJson);
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Identity unavailable");
    events.push({
      eventId: row.eventId, staffId: row.staffId, type: row.type,
      occurredAt: row.occurredAt, actorId: row.actorId, data
    });
  }
  return projectStaffDirectory(events);
}

async function configuredDependencies(
  endpoint: string, environment: CustodyEnvironment
): Promise<LocalCustodyDependencies> {
  const verification = localCustodyVerification(environment);
  const jwks = JSON.parse(environment.HOPE_LOCAL_CUSTODY_PUBLIC_JWKS ?? "") as JSONWebKeySet;
  if (!Array.isArray(jwks.keys) || jwks.keys.length === 0 ||
      jwks.keys.some(key => key.kty !== "RSA" ||
        ["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some(name => name in key))) {
    throw new Error("Local public verification keys required");
  }
  const table = localCustodyTable(endpoint, "DashboardTokenCustodyLocal");
  const staffTable = localCustodyTable(endpoint, "StaffEvents");
  // Provision only the dedicated custody table, never canonical Staff data.
  await table.createTable();
  return {
    table, verification, resolveSigningKey: createLocalJWKSet(jwks),
    readStaffDirectory: () => readLocalCustodyStaffDirectory(staffTable),
    keys: {
      async currentVersion() { return environment.HOPE_LOCAL_CUSTODY_KEY_VERSION ?? ""; },
      async getKey(version) {
        if (version !== environment.HOPE_LOCAL_CUSTODY_KEY_VERSION) throw new Error("Key unavailable");
        const encoded = environment.HOPE_LOCAL_CUSTODY_KEY_BASE64 ?? "";
        const key = Buffer.from(encoded, "base64");
        if (key.length !== 32 || key.toString("base64") !== encoded) throw new Error("Key unavailable");
        return key;
      }
    }
  };
}

export async function dashboardTokenCustodyHttp(
  action: LocalCustodyAction, context: any, req: any,
  provider: LocalCustodyProvider = configuredDependencies,
  environment: CustodyEnvironment = process.env
): Promise<void> {
  const respond = (status: number, body: Record<string, unknown>) => {
    context.res = { status, headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store", pragma: "no-cache"
    }, body };
  };
  let endpoint: string;
  try { endpoint = requireLocalCustody(environment); }
  catch { respond(503, { ok: false, error: "Local token custody unavailable" }); return; }
  if (provider !== configuredDependencies &&
      (process.env.NODE_ENV !== "test" || environment.NODE_ENV !== "test")) {
    respond(503, { ok: false, error: "Local token custody unavailable" }); return;
  }

  const expected = environment.HOPE_API_KEY ?? "";
  const actual = readUnambiguousHeader(req, "x-api-key");
  if (!expected) {
    respond(503, { ok: false, error: "Local token custody unavailable" }); return;
  }
  if (!actual.present || !actual.valid ||
      Buffer.byteLength(actual.value) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(actual.value), Buffer.from(expected))) {
    respond(401, { ok: false, error: "Unauthorized" }); return;
  }
  // No browser access or client-supplied identity override on this server contract.
  if (["origin", "sec-fetch-site", "x-hope-staff-actor-id", "x-hope-admin-actor-id"]
    .some(name => readUnambiguousHeader(req, name).present)) {
    respond(403, { ok: false, error: "Unauthorized" }); return;
  }
  if (String(req?.method ?? "").toUpperCase() !== "POST") {
    respond(405, { ok: false, error: "POST required" }); return;
  }
  const field = action === "create" ? "accessToken" : "sessionReference";
  let body: unknown = req?.body;
  try {
    if (typeof body === "string") {
      if (Buffer.byteLength(body) > 32 * 1024) throw new Error();
      body = JSON.parse(body);
    }
  } catch { body = null; }
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).length !== 1 || !(field in body) ||
      typeof (body as any)[field] !== "string" ||
      !(body as any)[field] || (body as any)[field].length > (action === "create" ? 24 * 1024 : 43)) {
    respond(400, { ok: false, error: "Invalid request" }); return;
  }
  try {
    const service = new DashboardTokenCustodyLocal(await provider(endpoint, environment), environment);
    const value = (body as Record<string, string>)[field];
    if (action === "create") {
      respond(200, { ok: true, sessionReference: await service.create(value) });
    } else if (action === "resolve") {
      respond(200, { ok: true, ...await service.resolve(value) });
    } else {
      await service.revoke(value);
      respond(200, { ok: true });
    }
  } catch (error: any) {
    // Never log provider, JWT, storage, or encryption exceptions.
    const denied = error instanceof LocalCustodyDenied;
    respond(error?.statusCode === 412 ? 409 : denied ? 403 : 503, {
      ok: false, error: error?.statusCode === 412 ? "Custody conflict" :
        denied ? "Unauthorized" : "Local token custody unavailable"
    });
  }
}
