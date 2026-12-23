import type {
  TableEntity,
  TransactionAction
} from "@azure/data-tables";

import {
  COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW,
  COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS,
  COMMUNITY_INTELLIGENCE_V2_MAX_RECEIPT_JSON_CODE_UNITS,
  COMMUNITY_INTELLIGENCE_V2_MAX_SESSION_JSON_CODE_UNITS,
  COMMUNITY_INTELLIGENCE_V2_MAX_TRANSACTION_WIRE_BYTES,
  COMMUNITY_INTELLIGENCE_COORDINATION_V2_SESSION_ROW,
  isCommunityIntelligenceCacheV2,
  isCommunityIntelligenceCoordinationBundleV2,
  isCommunityIntelligenceOperationReceiptV2,
  isCommunityIntelligenceSessionV2,
  isCoordinationPartitionKey,
  isCoordinationUuid,
  operationRowKey,
  deriveCoordinationPartitionKey,
  parseStrictV2Record,
  serializeStrictV2Record,
  validateCacheV2Capacity,
  type CommunityIntelligenceCacheV2,
  type CommunityIntelligenceOperationReceiptV2,
  type CommunityIntelligenceSessionV2,
  type CoordinationPartitionKey,
  type CoordinationUuid
} from "../contracts/communityIntelligenceSessionCacheCoordination.v2";

export type CommunityIntelligenceCoordinationStoredEntity<T> = Readonly<{
  value: T;
  etag: string;
}>;

export type CommunityIntelligenceCoordinationReadResult<T> =
  | { status: "found"; entity: CommunityIntelligenceCoordinationStoredEntity<T> }
  | { status: "missing" | "malformed" | "conflict" | "unavailable" };

export type CommunityIntelligenceCoordinationTransactionResult =
  | { status: "committed" }
  | { status: "conflict" | "malformed" | "unavailable" };

export interface CommunityIntelligenceCoordinationV2TablePort {
  getEntity(partitionKey: string, rowKey: string): Promise<unknown>;
  submitTransaction(actions: TransactionAction[]): Promise<unknown>;
}

type RowProperty = "sessionJson" | "recordJson" | "receiptJson";

type RowDefinition<T> = Readonly<{
  rowKey: string;
  property: RowProperty;
  maximumCodeUnits: number;
  validate: (value: unknown) => value is T;
}>;

const SESSION_ROW: RowDefinition<CommunityIntelligenceSessionV2> = {
  rowKey: COMMUNITY_INTELLIGENCE_COORDINATION_V2_SESSION_ROW,
  property: "sessionJson",
  maximumCodeUnits: COMMUNITY_INTELLIGENCE_V2_MAX_SESSION_JSON_CODE_UNITS,
  validate: isCommunityIntelligenceSessionV2
};

const CACHE_ROW: RowDefinition<CommunityIntelligenceCacheV2> = {
  rowKey: COMMUNITY_INTELLIGENCE_COORDINATION_V2_CACHE_ROW,
  property: "recordJson",
  maximumCodeUnits: COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS,
  validate: (value): value is CommunityIntelligenceCacheV2 =>
    isCommunityIntelligenceCacheV2(value) &&
    validateCacheV2Capacity(value)
};

function storageStatus(error: unknown): number {
  if (!error || typeof error !== "object") return 0;
  const value = error as {
    statusCode?: unknown;
    status?: unknown;
    code?: unknown;
    details?: { errorCode?: unknown };
  };
  return Number(value.statusCode ?? value.status ?? 0);
}

function isMissingError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as {
    statusCode?: unknown;
    status?: unknown;
    code?: unknown;
    details?: { errorCode?: unknown };
  };
  return Number(value.statusCode ?? value.status ?? 0) === 404 ||
    value.code === "ResourceNotFound" ||
    value.code === "EntityNotFound" ||
    value.details?.errorCode === "ResourceNotFound" ||
    value.details?.errorCode === "EntityNotFound";
}

function validEtag(value: unknown): value is string {
  return typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    value !== "*";
}

function entityHasOnlyAllowedProperties(
  entity: Record<string, unknown>,
  property: RowProperty
): boolean {
  const systemProperties = new Set([
    "partitionKey",
    "rowKey",
    "etag",
    "timestamp",
    "odata.metadata"
  ]);
  return Object.keys(entity).every(key =>
    systemProperties.has(key) || key === property
  );
}

function isTableEntity(value: unknown): value is Record<string, unknown> {
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function transactionActionsAreSafe(
  actions: TransactionAction[]
): boolean {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > 3) {
    return false;
  }

  const keys = new Set<string>();
  let partitionKey: string | null = null;
  for (const action of actions) {
    if (!Array.isArray(action) ||
        (action[0] !== "create" && action[0] !== "update")) return false;
    const entity = action[1];
    if (!entity || typeof entity !== "object" ||
        typeof entity.partitionKey !== "string" ||
        typeof entity.rowKey !== "string" ||
        !entity.partitionKey ||
        !entity.rowKey) return false;
    if (partitionKey === null) partitionKey = entity.partitionKey;
    if (partitionKey !== entity.partitionKey || keys.has(entity.rowKey)) {
      return false;
    }
    keys.add(entity.rowKey);

    if (action[0] === "update") {
      if (action[2] !== "Replace" ||
          !action[3] ||
          !validEtag(action[3].etag)) return false;
    }
  }

  return true;
}

function transactionWireSizeWithinLimit(
  actions: TransactionAction[]
): boolean {
  try {
    const serializedActions = JSON.stringify(actions);
    if (typeof serializedActions !== "string") return false;
    const jsonBytes = Buffer.byteLength(serializedActions, "utf8");
    const boundaryAndHeaderAllowance = 4_096 * (actions.length + 1);
    return jsonBytes + boundaryAndHeaderAllowance <=
      COMMUNITY_INTELLIGENCE_V2_MAX_TRANSACTION_WIRE_BYTES;
  } catch {
    return false;
  }
}

export class CommunityIntelligenceSessionCacheCoordinationV2Repository {
  constructor(private readonly table: CommunityIntelligenceCoordinationV2TablePort) {}

  readSession(
    partitionKey: CoordinationPartitionKey
  ): Promise<CommunityIntelligenceCoordinationReadResult<CommunityIntelligenceSessionV2>> {
    return this.readRow(partitionKey, SESSION_ROW);
  }

  readCache(
    partitionKey: CoordinationPartitionKey
  ): Promise<CommunityIntelligenceCoordinationReadResult<CommunityIntelligenceCacheV2>> {
    return this.readRow(partitionKey, CACHE_ROW);
  }

  readReceipt(
    partitionKey: CoordinationPartitionKey,
    operationId: CoordinationUuid
  ): Promise<CommunityIntelligenceCoordinationReadResult<CommunityIntelligenceOperationReceiptV2>> {
    if (!isCoordinationUuid(operationId)) {
      return Promise.resolve({ status: "malformed" });
    }
    return this.readRow(partitionKey, {
      rowKey: operationRowKey(operationId),
      property: "receiptJson",
      maximumCodeUnits: COMMUNITY_INTELLIGENCE_V2_MAX_RECEIPT_JSON_CODE_UNITS,
      validate: isCommunityIntelligenceOperationReceiptV2
    });
  }

  createInitialPair(
    partitionKey: CoordinationPartitionKey,
    session: CommunityIntelligenceSessionV2,
    cache: CommunityIntelligenceCacheV2
  ): Promise<CommunityIntelligenceCoordinationTransactionResult> {
    const sessionJson = serializeStrictV2Record(
      session,
      COMMUNITY_INTELLIGENCE_V2_MAX_SESSION_JSON_CODE_UNITS
    );
    const cacheJson = serializeStrictV2Record(
      cache,
      COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS
    );
    if (
      !sessionJson ||
      !cacheJson ||
      !isCommunityIntelligenceSessionV2(session) ||
      !validateCacheV2Capacity(cache) ||
      !isCommunityIntelligenceCoordinationBundleV2({
        partitionKey,
        session,
        cache,
        receipt: null
      }) ||
      deriveCoordinationPartitionKey(session.possessionDigest) !== partitionKey ||
      session.cacheId !== cache.cacheId ||
      session.sessionBindingId !== cache.owner.sessionBindingId ||
      session.tenantId !== cache.owner.tenantId ||
      session.entraObjectId !== cache.owner.entraObjectId ||
      session.canonicalStaffId !== cache.owner.canonicalStaffId ||
      session.absoluteExpiresAtMs !== cache.absoluteExpiresAtMs ||
      session.epoch !== cache.sessionEpoch ||
      cache.status !== "ready" ||
      !cache.encryptedCache
    ) return Promise.resolve({ status: "malformed" });

    const actions: TransactionAction[] = [
      ["create", this.entity(
        partitionKey,
        SESSION_ROW.rowKey,
        SESSION_ROW.property,
        sessionJson
      )],
      ["create", this.entity(
        partitionKey,
        CACHE_ROW.rowKey,
        CACHE_ROW.property,
        cacheJson
      )]
    ];
    return this.submit(actions);
  }

  updateSessionCacheReceipt(
    partitionKey: CoordinationPartitionKey,
    session: CommunityIntelligenceSessionV2,
    sessionEtag: string,
    cache: CommunityIntelligenceCacheV2,
    cacheEtag: string,
    receipt: CommunityIntelligenceOperationReceiptV2,
    receiptEtag: string | null,
    receiptCreateOnly: boolean
  ): Promise<CommunityIntelligenceCoordinationTransactionResult> {
    if (
      !isCommunityIntelligenceSessionV2(session) ||
      !validateCacheV2Capacity(cache) ||
      !isCommunityIntelligenceOperationReceiptV2(receipt) ||
      !isCoordinationPartitionKey(partitionKey) ||
      !validEtag(sessionEtag) ||
      !validEtag(cacheEtag) ||
      deriveCoordinationPartitionKey(session.possessionDigest) !== partitionKey ||
      session.cacheId !== cache.cacheId ||
      session.sessionBindingId !== cache.owner.sessionBindingId ||
      session.tenantId !== cache.owner.tenantId ||
      session.entraObjectId !== cache.owner.entraObjectId ||
      session.canonicalStaffId !== cache.owner.canonicalStaffId ||
      session.absoluteExpiresAtMs !== cache.absoluteExpiresAtMs ||
      session.epoch !== cache.sessionEpoch ||
      receipt.sessionBindingId !== session.sessionBindingId ||
      receipt.cacheId !== cache.cacheId ||
      !isCommunityIntelligenceCoordinationBundleV2({
        partitionKey,
        session,
        cache,
        receipt
      })
    ) return Promise.resolve({ status: "malformed" });

    const sessionJson = serializeStrictV2Record(
      session,
      COMMUNITY_INTELLIGENCE_V2_MAX_SESSION_JSON_CODE_UNITS
    );
    const cacheJson = serializeStrictV2Record(
      cache,
      COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS
    );
    const receiptJson = serializeStrictV2Record(
      receipt,
      COMMUNITY_INTELLIGENCE_V2_MAX_RECEIPT_JSON_CODE_UNITS
    );
    if (!sessionJson || !cacheJson || !receiptJson) {
      return Promise.resolve({ status: "malformed" });
    }

    const receiptRow = operationRowKey(receipt.operationId);
    const actions: TransactionAction[] = [
      ["update", this.entity(
        partitionKey,
        SESSION_ROW.rowKey,
        SESSION_ROW.property,
        sessionJson
      ), "Replace", { etag: sessionEtag }],
      ["update", this.entity(
        partitionKey,
        CACHE_ROW.rowKey,
        CACHE_ROW.property,
        cacheJson
      ), "Replace", { etag: cacheEtag }],
      receiptCreateOnly
        ? ["create", this.entity(
          partitionKey,
          receiptRow,
          "receiptJson",
          receiptJson
        )]
        : ["update", this.entity(
          partitionKey,
          receiptRow,
          "receiptJson",
          receiptJson
        ), "Replace", { etag: receiptEtag ?? "" }]
    ];
    if (!receiptCreateOnly && !validEtag(receiptEtag)) {
      return Promise.resolve({ status: "malformed" });
    }
    return this.submit(actions);
  }

  updateSessionAndCache(
    partitionKey: CoordinationPartitionKey,
    session: CommunityIntelligenceSessionV2,
    sessionEtag: string,
    cache: CommunityIntelligenceCacheV2,
    cacheEtag: string,
    receipt: CommunityIntelligenceOperationReceiptV2 | null
  ): Promise<CommunityIntelligenceCoordinationTransactionResult> {
    if (
      !isCommunityIntelligenceSessionV2(session) ||
      !validateCacheV2Capacity(cache) ||
      !isCoordinationPartitionKey(partitionKey) ||
      !validEtag(sessionEtag) ||
      !validEtag(cacheEtag) ||
      deriveCoordinationPartitionKey(session.possessionDigest) !== partitionKey ||
      session.cacheId !== cache.cacheId ||
      session.sessionBindingId !== cache.owner.sessionBindingId ||
      session.tenantId !== cache.owner.tenantId ||
      session.entraObjectId !== cache.owner.entraObjectId ||
      session.canonicalStaffId !== cache.owner.canonicalStaffId ||
      session.absoluteExpiresAtMs !== cache.absoluteExpiresAtMs ||
      session.epoch !== cache.sessionEpoch ||
      session.status === "active" ||
      cache.status !== "terminal" ||
      cache.encryptedCache !== null ||
      (receipt !== null &&
        (!isCommunityIntelligenceOperationReceiptV2(receipt) ||
          !serializeStrictV2Record(
            receipt,
            COMMUNITY_INTELLIGENCE_V2_MAX_RECEIPT_JSON_CODE_UNITS
          ))) ||
      !isCommunityIntelligenceCoordinationBundleV2({
        partitionKey,
        session,
        cache,
        receipt
      })
    ) return Promise.resolve({ status: "malformed" });

    const sessionJson = serializeStrictV2Record(
      session,
      COMMUNITY_INTELLIGENCE_V2_MAX_SESSION_JSON_CODE_UNITS
    );
    const cacheJson = serializeStrictV2Record(
      cache,
      COMMUNITY_INTELLIGENCE_V2_MAX_CACHE_JSON_CODE_UNITS
    );
    if (!sessionJson || !cacheJson) {
      return Promise.resolve({ status: "malformed" });
    }
    return this.submit([
      ["update", this.entity(
        partitionKey,
        SESSION_ROW.rowKey,
        SESSION_ROW.property,
        sessionJson
      ), "Replace", { etag: sessionEtag }],
      ["update", this.entity(
        partitionKey,
        CACHE_ROW.rowKey,
        CACHE_ROW.property,
        cacheJson
      ), "Replace", { etag: cacheEtag }]
    ]);
  }

  private async readRow<T>(
    partitionKey: CoordinationPartitionKey,
    definition: RowDefinition<T>
  ): Promise<CommunityIntelligenceCoordinationReadResult<T>> {
    if (!this.table || typeof this.table.getEntity !== "function" ||
        !isCoordinationPartitionKey(partitionKey)) {
      return { status: "unavailable" };
    }

    let raw: unknown;
    try {
      raw = await this.table.getEntity(partitionKey, definition.rowKey);
    } catch (error) {
      if (isMissingError(error)) return { status: "missing" };
      const status = storageStatus(error);
      return status === 409 || status === 412
        ? { status: "conflict" }
        : { status: "unavailable" };
    }

    if (!isTableEntity(raw) ||
        raw.partitionKey !== partitionKey ||
        raw.rowKey !== definition.rowKey ||
        !validEtag(raw.etag) ||
        typeof raw[definition.property] !== "string" ||
        !entityHasOnlyAllowedProperties(raw, definition.property)) {
      return { status: "malformed" };
    }
    const parsed = parseStrictV2Record(
      raw[definition.property],
      definition.maximumCodeUnits
    );
    if (!definition.validate(parsed)) {
      return { status: "malformed" };
    }
    return {
      status: "found",
      entity: {
        value: parsed,
        etag: raw.etag
      }
    };
  }

  private entity(
    partitionKey: string,
    rowKey: string,
    property: RowProperty,
    value: string
  ): TableEntity<Record<string, unknown>> {
    const entity: Record<string, unknown> & {
      partitionKey: string;
      rowKey: string;
    } = {
      partitionKey,
      rowKey
    };
    entity[property] = value;
    return entity;
  }

  private async submit(
    actions: TransactionAction[]
  ): Promise<CommunityIntelligenceCoordinationTransactionResult> {
    if (
      !this.table ||
      typeof this.table.submitTransaction !== "function" ||
      !transactionActionsAreSafe(actions) ||
      !transactionWireSizeWithinLimit(actions)
    ) return { status: "malformed" };

    try {
      await this.table.submitTransaction(actions);
      return { status: "committed" };
    } catch (error) {
      const status = storageStatus(error);
      return status === 409 || status === 412
        ? { status: "conflict" }
        : { status: "unavailable" };
    }
  }
}
