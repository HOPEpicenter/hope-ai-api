import { AsyncLocalStorage } from "node:async_hooks";

import {
  COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES,
  parseBrowserPossessionCredential,
  validateCacheV2Payload,
  type BrowserPossessionCredential
} from "../../contracts/communityIntelligenceSessionCacheCoordination.v2";
import type {
  CommunityIntelligenceSessionCacheCoordinationV2,
  SessionCacheCoordinationResultV2,
  SessionCacheOperationHandleV2,
  VerifiedMsalAccountV2
} from "./sessionCacheCoordinationV2";

export interface MsalTokenCacheV2 {
  deserialize(serializedCache: string): void | Promise<void>;
  serialize(): string;
}

export interface MsalCacheContextV2 {
  tokenCache: MsalTokenCacheV2;
  cacheHasChanged: boolean;
}

export interface CommunityIntelligenceMsalCacheOperationInputV2 {
  credential: unknown;
  account: unknown;
  tokenCache: MsalTokenCacheV2;
}

export class CommunityIntelligenceMsalCacheAdapterError extends Error {
  constructor(readonly status: string) {
    super(`Community Intelligence MSAL cache operation failed: ${status}`);
    this.name = "CommunityIntelligenceMsalCacheAdapterError";
  }
}

export class CommunityIntelligenceMsalCacheAdapterCleanupError extends Error {
  constructor(
    readonly operationError: unknown,
    readonly cleanupError: unknown
  ) {
    super("The MSAL cache operation and its coordination cleanup both failed.");
    this.name = "CommunityIntelligenceMsalCacheAdapterCleanupError";
  }
}

type CoordinationPort = Pick<
  CommunityIntelligenceSessionCacheCoordinationV2,
  | "acquire"
  | "loadForLease"
  | "markExternalIntent"
  | "saveChanged"
  | "releaseUnchanged"
  | "abortBeforeContact"
  | "reconcileUnknownExternalOutcome"
>;

type OperationPhase =
  | "new"
  | "acquiring"
  | "prepared"
  | "intent_pending"
  | "external_intent"
  | "finalizing"
  | "finalized";

interface OperationState {
  credential: BrowserPossessionCredential;
  account: VerifiedMsalAccountV2;
  tokenCache: MsalTokenCacheV2;
  deserialize: MsalTokenCacheV2["deserialize"];
  serialize: MsalTokenCacheV2["serialize"];
  operation: SessionCacheOperationHandleV2 | null;
  phase: OperationPhase;
  callbackEntryClosed: boolean;
  pendingCallbacks: Set<Promise<void>>;
  cacheAccessOpen: boolean;
  cacheAccessCompleted: boolean;
  cacheHasChanged: boolean;
  hasFailure: boolean;
  failure: unknown;
}

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HOME_ACCOUNT_ID = /^[^\r\n\u0000-\u001f\u007f]{1,512}$/;
const ACTIVE_TOKEN_CACHES = new WeakSet<object>();

function ownDataValue(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && descriptor.enumerable &&
      Object.prototype.hasOwnProperty.call(descriptor, "value")
    ? descriptor.value
    : undefined;
}

function isMsalTokenCache(value: unknown): value is MsalTokenCacheV2 {
  return !!value &&
    typeof value === "object" &&
    typeof Reflect.get(value, "deserialize") === "function" &&
    typeof Reflect.get(value, "serialize") === "function";
}

function snapshotAccount(value: unknown): VerifiedMsalAccountV2 | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const tenantId = ownDataValue(value, "tenantId");
    const localAccountId = ownDataValue(value, "localAccountId");
    const homeAccountId = ownDataValue(value, "homeAccountId");
    if (
      typeof tenantId !== "string" ||
      !UUID.test(tenantId) ||
      typeof localAccountId !== "string" ||
      !UUID.test(localAccountId) ||
      typeof homeAccountId !== "string" ||
      !HOME_ACCOUNT_ID.test(homeAccountId) ||
      homeAccountId !== homeAccountId.trim()
    ) return null;
    return Object.freeze({ tenantId, localAccountId, homeAccountId });
  } catch {
    return null;
  }
}

function finalOutcomeFailure(
  value: unknown,
  authorizedAccount: VerifiedMsalAccountV2
): string | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      if (value === undefined || value === null) return "missing_outcome";
      return "malformed";
    }
    if (
      ownDataValue(value, "success") === false ||
      (ownDataValue(value, "error") !== undefined &&
        ownDataValue(value, "error") !== null)
    ) return "failed";

    const accessToken = ownDataValue(value, "accessToken");
    const fromCache = ownDataValue(value, "fromCache");
    const returnedAccount = snapshotAccount(ownDataValue(value, "account"));
    if (
      typeof accessToken !== "string" ||
      accessToken.length === 0 ||
      accessToken !== accessToken.trim() ||
      typeof fromCache !== "boolean" ||
      !returnedAccount
    ) return "malformed";
    if (
      returnedAccount.tenantId !== authorizedAccount.tenantId ||
      returnedAccount.localAccountId !== authorizedAccount.localAccountId ||
      returnedAccount.homeAccountId !== authorizedAccount.homeAccountId
    ) return "account_mismatch";
    return null;
  } catch {
    return "malformed";
  }
}

function snapshotInput(
  value: unknown
): Omit<
  OperationState,
  | "operation"
  | "phase"
  | "callbackEntryClosed"
  | "pendingCallbacks"
  | "cacheAccessOpen"
  | "cacheAccessCompleted"
  | "cacheHasChanged"
  | "hasFailure"
  | "failure"
> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const credential = parseBrowserPossessionCredential(
      ownDataValue(value, "credential")
    );
    const account = snapshotAccount(ownDataValue(value, "account"));
    const tokenCache = ownDataValue(value, "tokenCache");
    if (!credential || !account || !isMsalTokenCache(tokenCache)) return null;
    const cache = tokenCache;
    return {
      credential,
      account,
      tokenCache: cache,
      deserialize: cache.deserialize.bind(cache),
      serialize: cache.serialize.bind(cache)
    };
  } catch {
    return null;
  }
}

function sameOperation(
  left: SessionCacheOperationHandleV2,
  right: SessionCacheOperationHandleV2
): boolean {
  return left.partitionKey === right.partitionKey &&
    left.sessionBindingId === right.sessionBindingId &&
    left.cacheId === right.cacheId &&
    left.operationId === right.operationId &&
    left.leaseId === right.leaseId &&
    left.fence === right.fence &&
    left.epoch === right.epoch;
}

function coordinationFailure(
  result: SessionCacheCoordinationResultV2
): CommunityIntelligenceMsalCacheAdapterError {
  return new CommunityIntelligenceMsalCacheAdapterError(result.status);
}

export class CommunityIntelligenceMsalCacheAdapterV2 {
  private readonly operationContext = new AsyncLocalStorage<OperationState>();

  constructor(private readonly coordinator: CoordinationPort) {}

  async runOperation<T>(
    input: CommunityIntelligenceMsalCacheOperationInputV2,
    execute: (account: Readonly<VerifiedMsalAccountV2>) => Promise<T>
  ): Promise<T> {
    const snapshot = snapshotInput(input);
    if (!snapshot || typeof execute !== "function") {
      throw new CommunityIntelligenceMsalCacheAdapterError("malformed");
    }
    if (ACTIVE_TOKEN_CACHES.has(snapshot.tokenCache)) {
      throw new CommunityIntelligenceMsalCacheAdapterError("conflict");
    }
    ACTIVE_TOKEN_CACHES.add(snapshot.tokenCache);

    const state: OperationState = {
      ...snapshot,
      operation: null,
      phase: "new",
      callbackEntryClosed: false,
      pendingCallbacks: new Set(),
      cacheAccessOpen: false,
      cacheAccessCompleted: false,
      cacheHasChanged: false,
      hasFailure: false,
      failure: undefined
    };
    try {
      let value!: T;
      let executionFailed = false;
      let executionError: unknown;
      try {
        value = await this.operationContext.run(
          state,
          () => execute(state.account)
        );
      } catch (error) {
        executionFailed = true;
        executionError = error;
      }

      await this.closeCallbackEntry(state);

      if (!executionFailed && !state.hasFailure) {
        try {
          const outcomeFailure = finalOutcomeFailure(value, state.account);
          if (outcomeFailure) {
            throw new CommunityIntelligenceMsalCacheAdapterError(
              outcomeFailure
            );
          }
          await this.finalizeCacheOperation(state);
          const postCommitFailure = finalOutcomeFailure(value, state.account);
          if (postCommitFailure) {
            throw new CommunityIntelligenceMsalCacheAdapterError(
              postCommitFailure
            );
          }
        } catch (error) {
          executionFailed = true;
          executionError = error;
        }
      }

      let cleanupFailed = false;
      let cleanupError: unknown;
      try {
        await this.cleanupUnfinishedOperation(state);
      } catch (error) {
        cleanupFailed = true;
        cleanupError = error;
      }

      if (executionFailed && cleanupFailed) {
        throw new CommunityIntelligenceMsalCacheAdapterCleanupError(
          executionError,
          cleanupError
        );
      }
      if (executionFailed) throw executionError;
      if (state.hasFailure) {
        if (cleanupFailed) {
          throw new CommunityIntelligenceMsalCacheAdapterCleanupError(
            state.failure,
            cleanupError
          );
        }
        throw state.failure;
      }
      if (cleanupFailed) throw cleanupError;
      if (state.phase !== "finalized") {
        throw new CommunityIntelligenceMsalCacheAdapterError(
          state.operation ? "indeterminate" : "not_finalized"
        );
      }
      return value;
    } finally {
      ACTIVE_TOKEN_CACHES.delete(snapshot.tokenCache);
    }
  }

  async beforeCacheAccess(context: MsalCacheContextV2): Promise<void> {
    const state = this.currentState();
    await this.trackCallback(state, () => this.loadAndMarkIntent(state, context));
  }

  async afterCacheAccess(context: MsalCacheContextV2): Promise<void> {
    const state = this.currentState();
    await this.trackCallback(state, () => this.completeCacheAccess(state, context));
  }

  private currentState(): OperationState {
    const state = this.operationContext.getStore();
    if (!state) {
      throw new CommunityIntelligenceMsalCacheAdapterError("indeterminate");
    }
    return state;
  }

  private trackCallback(
    state: OperationState,
    callback: () => Promise<void>
  ): Promise<void> {
    if (state.callbackEntryClosed) {
      const error = new CommunityIntelligenceMsalCacheAdapterError("conflict");
      this.recordCallbackFailure(state, error);
      return Promise.reject(error);
    }

    let pendingCallback!: Promise<void>;
    pendingCallback = Promise.resolve()
      .then(() => {
        this.assertCallbackEntryOpen(state);
        return callback();
      })
      .catch(error => {
        this.recordCallbackFailure(state, error);
        throw error;
      })
      .finally(() => state.pendingCallbacks.delete(pendingCallback));
    state.pendingCallbacks.add(pendingCallback);
    return pendingCallback;
  }

  private async closeCallbackEntry(state: OperationState): Promise<void> {
    state.callbackEntryClosed = true;
    const pendingCallbacks = Array.from(state.pendingCallbacks);
    if (pendingCallbacks.length === 0) return;

    await Promise.allSettled(pendingCallbacks);
    if (!state.hasFailure) {
      this.recordCallbackFailure(
        state,
        new CommunityIntelligenceMsalCacheAdapterError("indeterminate")
      );
    }
  }

  private assertCallbackEntryOpen(state: OperationState): void {
    if (state.callbackEntryClosed) {
      throw new CommunityIntelligenceMsalCacheAdapterError("conflict");
    }
  }

  private recordCallbackFailure(state: OperationState, error: unknown): void {
    if (state.hasFailure) return;
    state.hasFailure = true;
    state.failure = error;
  }

  private async loadAndMarkIntent(
    state: OperationState,
    context: MsalCacheContextV2
  ): Promise<void> {
    this.assertCallbackEntryOpen(state);
    if (!context || context.tokenCache !== state.tokenCache) {
      throw new CommunityIntelligenceMsalCacheAdapterError("conflict");
    }
    if (state.phase === "external_intent") {
      if (state.cacheAccessOpen) {
        throw new CommunityIntelligenceMsalCacheAdapterError("conflict");
      }
      state.cacheAccessOpen = true;
      return;
    }
    if (state.phase !== "new") {
      throw new CommunityIntelligenceMsalCacheAdapterError("conflict");
    }

    state.phase = "acquiring";
    const acquired = await this.coordinator.acquire(
      state.credential,
      state.account
    );
    if (acquired.status !== "acquired") {
      this.assertCallbackEntryOpen(state);
      throw coordinationFailure(acquired);
    }
    state.operation = acquired.operation;
    state.phase = "prepared";
    this.assertCallbackEntryOpen(state);
    if (!Number.isSafeInteger(acquired.leaseExpiresAtMs)) {
      throw new CommunityIntelligenceMsalCacheAdapterError("malformed");
    }

    const loaded = await this.coordinator.loadForLease(
      acquired.operation,
      state.credential,
      state.account
    );
    if (loaded.status !== "loaded") {
      this.assertCallbackEntryOpen(state);
      throw coordinationFailure(loaded);
    }

    try {
      this.assertCallbackEntryOpen(state);
      if (
        !sameOperation(loaded.operation, acquired.operation) ||
        !Buffer.isBuffer(loaded.payload) ||
        !validateCacheV2Payload(loaded.payload) ||
        loaded.payload.length > COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES
      ) throw new CommunityIntelligenceMsalCacheAdapterError("malformed");
      const serializedCache = loaded.payload.toString("utf8");
      if (!Buffer.from(serializedCache, "utf8").equals(loaded.payload)) {
        throw new CommunityIntelligenceMsalCacheAdapterError("malformed");
      }
      await state.deserialize(serializedCache);
      this.assertCallbackEntryOpen(state);
      state.phase = "intent_pending";
      const intent = await this.coordinator.markExternalIntent(
        acquired.operation,
        state.credential,
        state.account
      );
      if (intent.status === "acquired" &&
          sameOperation(intent.operation, acquired.operation)) {
        state.phase = "external_intent";
        this.assertCallbackEntryOpen(state);
        state.cacheAccessOpen = true;
        return;
      }
      this.assertCallbackEntryOpen(state);
      throw coordinationFailure(intent);
    } finally {
      if (Buffer.isBuffer(loaded.payload)) loaded.payload.fill(0);
    }
  }

  private async completeCacheAccess(
    state: OperationState,
    context: MsalCacheContextV2
  ): Promise<void> {
    if (
      state.phase !== "external_intent" ||
      !state.operation ||
      !state.cacheAccessOpen ||
      !context ||
      context.tokenCache !== state.tokenCache ||
      typeof context.cacheHasChanged !== "boolean"
    ) throw new CommunityIntelligenceMsalCacheAdapterError("conflict");

    state.cacheHasChanged ||= context.cacheHasChanged;
    state.cacheAccessOpen = false;
    state.cacheAccessCompleted = true;
  }

  private async finalizeCacheOperation(
    state: OperationState
  ): Promise<void> {
    const operation = state.operation;
    if (
      state.phase !== "external_intent" ||
      !operation ||
      state.cacheAccessOpen ||
      !state.cacheAccessCompleted
    ) throw new CommunityIntelligenceMsalCacheAdapterError("indeterminate");

    state.phase = "finalizing";
    if (!state.cacheHasChanged) {
      const released = await this.coordinator.releaseUnchanged(
        operation,
        state.credential,
        state.account,
        "known_success_unchanged"
      );
      if (released.status !== "released_unchanged" || !released.usable) {
        throw coordinationFailure(released);
      }
      if (state.hasFailure) throw state.failure;
      state.phase = "finalized";
      return;
    }

    const serializedCache = state.serialize();
    if (
      typeof serializedCache !== "string" ||
      Buffer.byteLength(serializedCache, "utf8") >
        COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES
    ) throw new CommunityIntelligenceMsalCacheAdapterError("payload_too_large");
    const payload = Buffer.from(serializedCache, "utf8");
    try {
      if (payload.toString("utf8") !== serializedCache) {
        throw new CommunityIntelligenceMsalCacheAdapterError("malformed");
      }
      const saved = await this.coordinator.saveChanged(
        operation,
        state.credential,
        state.account,
        payload,
        "known_success"
      );
      if (saved.status !== "committed" || !saved.usable) {
        throw coordinationFailure(saved);
      }
      if (state.hasFailure) throw state.failure;
      state.phase = "finalized";
    } finally {
      payload.fill(0);
    }
  }

  private async cleanupUnfinishedOperation(
    state: OperationState
  ): Promise<void> {
    const operation = state.operation;
    if (!operation || state.phase === "new" ||
        state.phase === "acquiring" || state.phase === "finalized") return;

    if (state.phase === "prepared") {
      const aborted = await this.coordinator.abortBeforeContact(
        operation,
        state.credential,
        state.account
      );
      if (aborted.status !== "aborted") throw coordinationFailure(aborted);
      return;
    }

    if (state.phase === "intent_pending") {
      const aborted = await this.coordinator.abortBeforeContact(
        operation,
        state.credential,
        state.account
      );
      if (aborted.status === "aborted") return;

      const reconciled = await this.coordinator.reconcileUnknownExternalOutcome(
        operation,
        state.credential,
        state.account
      );
      if (
        reconciled.status !== "terminalized" &&
        reconciled.status !== "committed_late" &&
        !(reconciled.status === "committed" && reconciled.usable)
      ) throw coordinationFailure(reconciled);
      return;
    }

    const reconciled = await this.coordinator.reconcileUnknownExternalOutcome(
      operation,
      state.credential,
      state.account
    );
    if (
      reconciled.status !== "terminalized" &&
      reconciled.status !== "committed_late" &&
      !(reconciled.status === "committed" && reconciled.usable)
    ) throw coordinationFailure(reconciled);
  }
}
