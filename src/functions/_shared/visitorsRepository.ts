import { randomUUID } from "crypto";
import type { TableClient } from "@azure/data-tables";
import { getTableClient } from "./tableClient";
import { ensureTableExists } from "../../shared/storage/ensureTableExists";
import { classifyConfiguredSyntheticVisitor } from "../../services/visitors/isSyntheticVisitorRecord";
import {
  createOperationalVisitorProvenance,
  parseVisitorProvenance,
  serializeVisitorProvenance,
  type VisitorProvenance
} from "../../contracts/visitorProvenance.v1";

export type FunctionVisitor = {
  visitorId: string;
  name: string;
  email?: string;
  phone?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  birthday?: string;
  provenance?: VisitorProvenance;
  createdAt: string;
  updatedAt: string;
};

export type FunctionVisitorRepositoryDependencies = {
  getTableClient?: (tableName: string) => TableClient;
  ensureTableExists?: (table: TableClient) => Promise<void>;
  now?: () => string;
  newVisitorId?: () => string;
};

export type FunctionCreateVisitorResult = {
  visitor: FunctionVisitor;
  created: boolean;
};

type VisitorEntity = {
  partitionKey: "VISITOR";
  rowKey: string;
  name: string;
  email?: string;
  emailLower?: string;
  phone?: string;
  phoneCanonical?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  birthday?: string;
  provenanceJson?: string;
  checkInCreationId?: string;
  createdAt: string;
  updatedAt: string;
};

type EmailIndexEntity = {
  partitionKey: "EMAIL";
  rowKey: string;
  visitorId: string;
  createdAt: string;
};

type PhoneIndexEntity = {
  partitionKey: "PHONE";
  rowKey: string;
  visitorId: string;
  createdAt: string;
};

const TABLE = "Visitors";
const VISITOR_PK: VisitorEntity["partitionKey"] = "VISITOR";

function nowIso(): string {
  return new Date().toISOString();
}

function toVisitor(entity: VisitorEntity): FunctionVisitor {
  const provenance = parseVisitorProvenance(entity.provenanceJson);
  return {
    visitorId: entity.rowKey,
    name: entity.name,
    email: entity.email,
    phone: entity.phone,
    address1: entity.address1,
    address2: entity.address2,
    city: entity.city,
    state: entity.state,
    postalCode: entity.postalCode,
    birthday: entity.birthday,
    ...(provenance ? { provenance } : {}),
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt
  };
}

export function normalizePhoneIdentifier(phone: string): string {
  const trimmed = phone.trim();
  if (!trimmed || !/^[0-9\s().+\-]+$/.test(trimmed)) return "";
  return trimmed.replace(/\D/g, "");
}

async function recoverMissingPhoneIdentity(
  table: any,
  rowKey: string,
  canonical: string,
  now: string
): Promise<{ visitorId: string } | null> {
  const canonicalFilter = `PartitionKey eq 'VISITOR' and phoneCanonical eq '${canonical.replace(/'/g, "''")}'`;
  const canonicalMatches: VisitorEntity[] = [];
  for await (const entity of table.listEntities({ queryOptions: { filter: canonicalFilter } })) {
    canonicalMatches.push(entity);
  }

  if (canonicalMatches.length > 1) throw new Error("PHONE_IDENTITY_CONFLICT");
  if (canonicalMatches.length === 1) {
    return await reserveRecoveredPhone(table, canonicalMatches[0], rowKey, canonical, now);
  }

  const legacyMatches: VisitorEntity[] = [];
  for await (const entity of table.listEntities({ queryOptions: { filter: "PartitionKey eq 'VISITOR'" } })) {
    if (normalizePhoneIdentifier(entity.phone || "") === canonical) legacyMatches.push(entity);
  }

  if (legacyMatches.length > 1) throw new Error("PHONE_IDENTITY_CONFLICT");
  if (legacyMatches.length === 0) return null;
  return await reserveRecoveredPhone(table, legacyMatches[0], rowKey, canonical, now);
}

async function reserveRecoveredPhone(
  table: any,
  entity: VisitorEntity,
  rowKey: string,
  canonical: string,
  now: string
): Promise<{ visitorId: string }> {
  let createdIndex = false;
  try {
    await table.createEntity({ partitionKey: "PHONE", rowKey, visitorId: entity.rowKey, createdAt: now });
    createdIndex = true;
  } catch (err: any) {
    const code = String(err?.code ?? "");
    const status = Number(err?.statusCode ?? err?.status ?? 0);
    if (!(status === 409 || code === "EntityAlreadyExists")) throw err;
    const existingIndex = await table.getEntity("PHONE", rowKey);
    if ((existingIndex as any).visitorId !== entity.rowKey) throw new Error("PHONE_IDENTITY_CONFLICT");
  }

  if (!entity.phoneCanonical) {
    try {
      await table.upsertEntity({ ...entity, phoneCanonical: canonical, updatedAt: now } as any, "Replace");
    } catch (err) {
      if (createdIndex) {
        try { await table.deleteEntity("PHONE", rowKey); } catch { }
      }
      throw err;
    }
  }

  return { visitorId: entity.rowKey };
}

async function resolveIdentity(
  table: any,
  partitionKey: "EMAIL" | "PHONE",
  rowKey: string,
  field: "emailLower" | "phoneCanonical",
  canonical: string,
  now: string
): Promise<{ visitorId: string } | null> {
  try {
    const index = await table.getEntity(partitionKey, rowKey);
    const visitorId = (index as any).visitorId as string | undefined;
    if (!visitorId) return null;

    const existing = await getVisitorById(visitorId);
    if (existing) return { visitorId };

    const escaped = canonical.replace(/'/g, "''");
    const filter = `PartitionKey eq 'VISITOR' and ${field} eq '${escaped}'`;
    let recovered: VisitorEntity | undefined;
    for await (const entity of table.listEntities({ queryOptions: { filter } })) {
      recovered = entity;
      break;
    }

    if (recovered) {
      const repaired = {
        partitionKey: partitionKey,
        rowKey,
        visitorId: recovered.rowKey,
        createdAt: now
      };
      await table.upsertEntity(repaired as any, "Replace");
      return { visitorId: recovered.rowKey };
    }

    throw new Error(`${partitionKey}_INDEX_STALE_OR_UNREADABLE`);
  } catch (err: any) {
    const code = String(err?.code ?? "");
    const status = Number(err?.statusCode ?? err?.status ?? 0);
    if (partitionKey === "PHONE" && (code === "ResourceNotFound" || status === 404)) {
      return await recoverMissingPhoneIdentity(table, rowKey, canonical, now);
    }
    if (code === "ResourceNotFound" || status === 404) return null;
    throw err;
  }
}

async function reserveIdentity(
  table: any,
  partitionKey: "EMAIL" | "PHONE",
  rowKey: string,
  visitorId: string,
  now: string
): Promise<{ visitorId?: string; created: boolean }> {
  try {
    await table.createEntity({ partitionKey, rowKey, visitorId, createdAt: now });
    return { created: true };
  } catch (err: any) {
    const code = String(err?.code ?? "");
    const status = Number(err?.statusCode ?? err?.status ?? 0);
    if (!(status === 409 || code === "EntityAlreadyExists")) throw err;

    const index = await table.getEntity(partitionKey, rowKey);
    return { visitorId: (index as any).visitorId as string | undefined, created: false };
  }
}

async function removeReservations(
  table: any,
  reservations: Array<{ partitionKey: "EMAIL" | "PHONE"; rowKey: string }>
): Promise<void> {
  for (const reservation of reservations) {
    try {
      await table.deleteEntity(reservation.partitionKey, reservation.rowKey);
    } catch {
    }
  }
}

export async function getVisitorById(
  visitorId: string,
  dependencies: FunctionVisitorRepositoryDependencies = {}
): Promise<FunctionVisitor | null> {
  return getVisitorByIdWithDependencies(visitorId, dependencies);
}

async function getVisitorByIdWithDependencies(
  visitorId: string,
  dependencies: FunctionVisitorRepositoryDependencies = {}
): Promise<FunctionVisitor | null> {
  const table = (dependencies.getTableClient ?? getTableClient)(TABLE);
  await (dependencies.ensureTableExists ?? ensureTableExists)(table);

  try {
    const entity = await table.getEntity<VisitorEntity>(VISITOR_PK, visitorId);
    return toVisitor(entity);
  } catch (err: any) {
    const code = String(err?.code ?? "");
    const status = Number(err?.statusCode ?? err?.status ?? 0);
    if (code === "ResourceNotFound" || status === 404) {
      return null;
    }
    throw err;
  }
}

export async function listVisitorsRecords(
  input: { limit: number },
  dependencies: FunctionVisitorRepositoryDependencies = {}
): Promise<{ items: Array<FunctionVisitor & { isConfiguredSynthetic: boolean }>; count: number }> {
  const table = (dependencies.getTableClient ?? getTableClient)(TABLE);
  await (dependencies.ensureTableExists ?? ensureTableExists)(table);
  const limit = Math.max(1, Math.min(input?.limit ?? 25, 200));
  const scanCap = 500;

  const all: FunctionVisitor[] = [];
  const filter = "PartitionKey eq 'VISITOR'";

  for await (const entity of table.listEntities<VisitorEntity>({ queryOptions: { filter } })) {
    all.push(toVisitor(entity));
    if (all.length >= scanCap) {
      break;
    }
  }

  all.sort((a, b) => {
    const au = a.updatedAt || a.createdAt || "";
    const bu = b.updatedAt || b.createdAt || "";
    if (au < bu) return 1;
    if (au > bu) return -1;

    const ai = a.visitorId || "";
    const bi = b.visitorId || "";
    if (ai < bi) return -1;
    if (ai > bi) return 1;
    return 0;
  });

  const items = all.slice(0, limit).map(classifyConfiguredSyntheticVisitor);
  return { items, count: all.length };
}

export async function createVisitorRecord(input: {
  name: string;
  email?: string;
  phone?: string;
  address1?: string;
  address2?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  birthday?: string;
}, dependencies: FunctionVisitorRepositoryDependencies = {}): Promise<FunctionCreateVisitorResult> {
  const table = (dependencies.getTableClient ?? getTableClient)(TABLE);
  await (dependencies.ensureTableExists ?? ensureTableExists)(table);
  const id = (dependencies.newVisitorId ?? randomUUID)();
  const now = (dependencies.now ?? nowIso)();

  const emailTrim = typeof input.email === "string" ? input.email.trim() : undefined;
  const emailLower = emailTrim ? emailTrim.toLowerCase() : undefined;
  const phoneTrim = typeof input.phone === "string" ? input.phone.trim() : undefined;
  const phoneCanonical = phoneTrim ? normalizePhoneIdentifier(phoneTrim) : undefined;
  const address1Trim = typeof input.address1 === "string" ? input.address1.trim() : undefined;
  const address2Trim = typeof input.address2 === "string" ? input.address2.trim() : undefined;
  const cityTrim = typeof input.city === "string" ? input.city.trim() : undefined;
  const stateTrim = typeof input.state === "string" ? input.state.trim() : undefined;
  const postalCodeTrim = typeof input.postalCode === "string" ? input.postalCode.trim() : undefined;
  const birthdayTrim = typeof input.birthday === "string" ? input.birthday.trim() : undefined;

  const createdReservations: Array<{ partitionKey: "EMAIL" | "PHONE"; rowKey: string }> = [];
  const emailExisting = emailLower
    ? await resolveIdentity(table, "EMAIL", encodeURIComponent(emailLower), "emailLower", emailLower, now)
    : null;
  const phoneExisting = phoneCanonical
    ? await resolveIdentity(table, "PHONE", encodeURIComponent(phoneCanonical), "phoneCanonical", phoneCanonical, now)
    : null;

  if (emailExisting && phoneExisting && emailExisting.visitorId !== phoneExisting.visitorId) {
    throw new Error("VISITOR_IDENTIFIER_CONFLICT");
  }

  const existingId = emailExisting?.visitorId ?? phoneExisting?.visitorId;
  const visitorId = existingId ?? id;

  for (const identity of [
    emailLower ? { partitionKey: "EMAIL" as const, rowKey: encodeURIComponent(emailLower) } : null,
    phoneCanonical ? { partitionKey: "PHONE" as const, rowKey: encodeURIComponent(phoneCanonical) } : null
  ]) {
    if (!identity) continue;
    const reservation = await reserveIdentity(table, identity.partitionKey, identity.rowKey, visitorId, now);
    if (reservation.visitorId && reservation.visitorId !== visitorId) {
      await removeReservations(table, createdReservations);
      throw new Error("VISITOR_IDENTIFIER_CONFLICT");
    }
    if (reservation.created) createdReservations.push(identity);
  }

  if (existingId) {
    const existingEntity = await table.getEntity<VisitorEntity>(VISITOR_PK, existingId);
    const existingEmailCanonical = existingEntity.emailLower || (existingEntity.email ? existingEntity.email.trim().toLowerCase() : "");
    const existingPhoneCanonical = existingEntity.phoneCanonical || normalizePhoneIdentifier(existingEntity.phone || "");
    if (
      (emailLower && existingEmailCanonical && existingEmailCanonical !== emailLower) ||
      (phoneCanonical && existingPhoneCanonical && existingPhoneCanonical !== phoneCanonical)
    ) {
      await removeReservations(table, createdReservations);
      throw new Error("VISITOR_IDENTIFIER_CONFLICT");
    }

    const attachedEntity: VisitorEntity = {
      ...existingEntity,
      email: existingEntity.email || emailTrim,
      emailLower: existingEntity.emailLower || emailLower,
      phone: existingEntity.phone || phoneTrim,
      phoneCanonical: existingEntity.phoneCanonical || phoneCanonical,
      updatedAt: now
    };

    try {
      if (
        attachedEntity.email !== existingEntity.email ||
        attachedEntity.emailLower !== existingEntity.emailLower ||
        attachedEntity.phone !== existingEntity.phone ||
        attachedEntity.phoneCanonical !== existingEntity.phoneCanonical
      ) {
        await table.upsertEntity(attachedEntity as any, "Replace");
      }
    } catch (err) {
      await removeReservations(table, createdReservations);
      throw err;
    }

    return { visitor: toVisitor(attachedEntity), created: false };
  }

  const entity: VisitorEntity = {
    partitionKey: VISITOR_PK,
    rowKey: visitorId,
    name: input.name,
    email: emailTrim,
    emailLower,
    phone: phoneTrim,
    phoneCanonical,
    address1: address1Trim,
    address2: address2Trim,
    city: cityTrim,
    state: stateTrim,
    postalCode: postalCodeTrim,
    birthday: birthdayTrim,
    provenanceJson: serializeVisitorProvenance(
      createOperationalVisitorProvenance(now)
    ),
    createdAt: now,
    updatedAt: now
  };

  try {
    await Promise.race([
      table.createEntity(entity as any),
      new Promise((_, reject) => setTimeout(() => reject(new Error("TABLE_CREATE_TIMEOUT")), 8000))
    ]);
  } catch (err: any) {
    await removeReservations(table, createdReservations);
    throw err;
  }

  return {
    visitor: toVisitor(entity),
    created: true
  };
}
/**
 * Create a new dual-contact visitor under an existing
 * durable arrival claim.
 *
 * Email and phone indexes occupy different partitions.
 * They cannot be committed in one Table transaction.
 *
 * Reserve both before publishing the profile. Never
 * transfer another visitor's index or blindly delete
 * a reservation after an uncertain storage outcome.
 */
async function createDualContactVisitorFromCheckIn(
  table: TableClient,
  input: {
    visitorId: string;
    submissionId: string;
    name: string;
    email: string;
    phone: string;
    now: string;
  }
): Promise<boolean> {
  const {
    visitorId, submissionId, name,
    email, phone, now
  } = input;

  if (!name ||
      email !== email.trim().toLowerCase() ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      !/^\d{7,15}$/.test(phone)) {
    return false;
  }

  const identities = [
    {
      kind: "EMAIL" as const,
      value: email
    },
    {
      kind: "PHONE" as const,
      value: phone
    }
  ];

  function isMissing(error: unknown): boolean {
    const value = error as {
      statusCode?: number;
      code?: string;
      details?: {
        errorCode?: string;
        odataError?: { code?: string };
      };
    } | null;

    if (value?.statusCode !== 404) return false;

    const codes = [
      value.code,
      value.details?.errorCode,
      value.details?.odataError?.code
    ].filter(code => code !== undefined);

    return codes.length > 0 &&
      codes.every(code =>
        code === "ResourceNotFound" ||
        code === "EntityNotFound"
      );
  }

  async function readProfile(): Promise<VisitorEntity | null> {
    try {
      return await table.getEntity<VisitorEntity>(
        VISITOR_PK, visitorId
      );
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  }

  function matchesProfile(entity: VisitorEntity): boolean {
    return entity.partitionKey === VISITOR_PK &&
      entity.rowKey === visitorId &&
      entity.checkInCreationId === submissionId &&
      entity.name === name &&
      entity.email === email &&
      entity.emailLower === email &&
      entity.phone === phone &&
      entity.phoneCanonical === phone;
  }

  const previous = await readProfile();

  if (previous && !matchesProfile(previous)) {
    return false;
  }

  // Preflight both indexes before creating anything.
  // A concurrent change is still guarded by create-only
  // index reservations below.
  const missing: typeof identities = [];

  for (const identity of identities) {
    const key = encodeURIComponent(identity.value);

    try {
      const row = await table.getEntity<{
        visitorId: string;
      }>(identity.kind, key);

      if (row.partitionKey !== identity.kind ||
          row.rowKey !== key ||
          row.visitorId !== visitorId) {
        return false;
      }
    } catch (error) {
      if (!isMissing(error)) throw error;
      missing.push(identity);
    }
  }

  // An existing profile must already own both indexes.
  // Do not silently repair or modify a published profile.
  if (previous) {
    return missing.length === 0;
  }

  for (const identity of missing) {
    const reservation = await reserveIdentity(
      table,
      identity.kind,
      encodeURIComponent(identity.value),
      visitorId,
      now
    );

    if (!reservation.created &&
        reservation.visitorId !== visitorId) {
      return false;
    }
  }

  const entity: VisitorEntity = {
    partitionKey: VISITOR_PK,
    rowKey: visitorId,
    checkInCreationId: submissionId,
    name,
    email,
    emailLower: email,
    phone,
    phoneCanonical: phone,
    provenanceJson: serializeVisitorProvenance(
      createOperationalVisitorProvenance(now)
    ),
    createdAt: now,
    updatedAt: now
  };

  try {
    await table.createEntity(entity);
  } catch (error) {
    // Recover only the exact profile owned by this claim.
    const committed = await readProfile();

    if (!committed || !matchesProfile(committed)) {
      throw error;
    }
  }

  return true;
}

/** Create only for a previously claimed check-in, using the canonical contact index. */
export async function createVisitorFromCheckIn(
  table: TableClient,
  input: {
    visitorId: string;
    submissionId: string;
    name: string;
    contact: { kind: "EMAIL" | "PHONE"; value: string };
    secondaryPhone?: string;
    now: string;
  }
): Promise<boolean> {
  const { visitorId, submissionId, name, contact, now } = input;

  if (input.secondaryPhone !== undefined) {
    if (contact.kind !== "EMAIL") return false;

    return createDualContactVisitorFromCheckIn(table, {
      visitorId,
      submissionId,
      name,
      email: contact.value,
      phone: input.secondaryPhone,
      now
    });
  }

  try {
    const existing = await table.getEntity<VisitorEntity>(VISITOR_PK, visitorId);
    return existing.checkInCreationId === submissionId;
  } catch (error) {
    if ((error as { statusCode?: number } | null)?.statusCode !== 404) throw error;
  }
  const reservation = await reserveIdentity(
    table, contact.kind, encodeURIComponent(contact.value), visitorId, now
  );
  if (!reservation.created && reservation.visitorId !== visitorId) return false;

  const entity: VisitorEntity = {
    partitionKey: VISITOR_PK,
    rowKey: visitorId,
    checkInCreationId: submissionId,
    name,
    ...(contact.kind === "EMAIL"
      ? { email: contact.value, emailLower: contact.value }
      : { phone: contact.value, phoneCanonical: contact.value }),
    provenanceJson: serializeVisitorProvenance(createOperationalVisitorProvenance(now)),
    createdAt: now,
    updatedAt: now
  };
  try {
    await table.createEntity(entity);
  } catch (error) {
    // Leave the reservation in place so an interrupted attempt can resume.
    // A matching marker proves this attempt owns the profile.
    const existing = await table.getEntity<VisitorEntity>(VISITOR_PK, visitorId).catch(() => null);
    if (existing?.checkInCreationId !== submissionId) throw error;
  }
  return true;
}

export async function updateVisitorRecord(
  visitorId: string,
  input: {
    name?: string;
    email?: string;
    phone?: string;
    address1?: string;
    address2?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    birthday?: string;
  },
  dependencies: FunctionVisitorRepositoryDependencies = {}
): Promise<FunctionVisitor | null> {
  const table = (dependencies.getTableClient ?? getTableClient)(TABLE);
  await (dependencies.ensureTableExists ?? ensureTableExists)(table);

  const visitor = await getVisitorByIdWithDependencies(visitorId, dependencies);
  if (!visitor) return null;

  const entity = await table.getEntity<VisitorEntity>(VISITOR_PK, visitorId);
  const now = (dependencies.now ?? nowIso)();

  const nextName = typeof input.name === "string" ? input.name.trim() : entity.name;
  const nextEmail = typeof input.email === "string" ? input.email.trim() : entity.email;
  const nextPhone = typeof input.phone === "string" ? input.phone.trim() : entity.phone;
  const nextAddress1 = typeof input.address1 === "string" ? input.address1.trim() : entity.address1;
  const nextAddress2 = typeof input.address2 === "string" ? input.address2.trim() : entity.address2;
  const nextCity = typeof input.city === "string" ? input.city.trim() : entity.city;
  const nextState = typeof input.state === "string" ? input.state.trim() : entity.state;
  const nextPostalCode = typeof input.postalCode === "string" ? input.postalCode.trim() : entity.postalCode;
  const nextBirthday = typeof input.birthday === "string" ? input.birthday.trim() : entity.birthday;

  if (!nextName) {
    throw new Error("name is required");
  }

  const updated: VisitorEntity = {
    ...entity,
    name: nextName,
    email: nextEmail || undefined,
    emailLower: nextEmail ? nextEmail.toLowerCase() : undefined,
    phone: nextPhone || undefined,
    address1: nextAddress1 || undefined,
    address2: nextAddress2 || undefined,
    city: nextCity || undefined,
    state: nextState || undefined,
    postalCode: nextPostalCode || undefined,
    birthday: nextBirthday || undefined,
    updatedAt: now
  };

  await table.upsertEntity(updated as any, "Replace");

  return toVisitor(updated);
}
