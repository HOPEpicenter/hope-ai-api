import assert from "node:assert/strict";
import type { ICachePlugin } from "@azure/msal-node";

import {
  COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES,
  createBrowserPossessionCredential,
  createCoordinationUuid,
  createInternalSessionBindingId,
  deriveBrowserPossessionDigest,
  deriveCoordinationPartitionKey
} from "../../src/contracts/communityIntelligenceSessionCacheCoordination.v2";
import {
  CommunityIntelligenceMsalCacheAdapterError,
  CommunityIntelligenceMsalCacheAdapterV2,
  type MsalCacheContextV2,
  type MsalTokenCacheV2
} from "../../src/services/communityIntelligence/msalCacheAdapterV2";
import type {
  CommunityIntelligenceSessionCacheCoordinationV2,
  SessionCacheCoordinationResultV2,
  SessionCacheOperationHandleV2,
  VerifiedMsalAccountV2
} from "../../src/services/communityIntelligence/sessionCacheCoordinationV2";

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

const credential = createBrowserPossessionCredential();
const account: VerifiedMsalAccountV2 = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  localAccountId: "22222222-2222-4222-8222-222222222222",
  homeAccountId: "home-account-22222222"
};
const operation: SessionCacheOperationHandleV2 = {
  partitionKey: deriveCoordinationPartitionKey(
    deriveBrowserPossessionDigest(credential)
  ),
  sessionBindingId: createInternalSessionBindingId(),
  cacheId: createCoordinationUuid(),
  operationId: createCoordinationUuid(),
  leaseId: createCoordinationUuid(),
  fence: 1,
  epoch: 1
};

function createCoordinator(
  events: string[],
  options: {
    loadedPayload?: Buffer;
    intentStatus?: SessionCacheCoordinationResultV2;
    saveStatus?: SessionCacheCoordinationResultV2;
    observedAccounts?: VerifiedMsalAccountV2[];
    acquireStarted?: () => void;
    waitForAcquire?: () => Promise<void>;
    loadStarted?: () => void;
    waitForLoad?: () => Promise<void>;
    intentStarted?: () => void;
    waitForIntent?: () => Promise<void>;
    saveStarted?: () => void;
    waitForSave?: () => Promise<void>;
    releaseStarted?: () => void;
    waitForRelease?: () => Promise<void>;
  } = {}
): CoordinationPort {
  const loadedPayload = options.loadedPayload ??
    Buffer.from('{"synthetic":"cache"}', "utf8");
  return {
    async acquire(receivedCredential, receivedAccount) {
      events.push("acquire");
      options.acquireStarted?.();
      await options.waitForAcquire?.();
      assert.equal(receivedCredential, credential);
      assert.ok(Object.isFrozen(receivedAccount));
      options.observedAccounts?.push(receivedAccount);
      return {
        status: "acquired",
        operation,
        leaseExpiresAtMs: 30_000
      };
    },
    async loadForLease(receivedOperation) {
      events.push("load");
      options.loadStarted?.();
      await options.waitForLoad?.();
      assert.equal(receivedOperation, operation);
      return {
        status: "loaded",
        operation,
        payload: Buffer.from(loadedPayload)
      };
    },
    async markExternalIntent(receivedOperation) {
      events.push("intent");
      options.intentStarted?.();
      await options.waitForIntent?.();
      assert.equal(receivedOperation, operation);
      return options.intentStatus ?? {
        status: "acquired",
        operation,
        leaseExpiresAtMs: 30_000
      };
    },
    async saveChanged(receivedOperation, _credential, _account, payload) {
      events.push("save");
      options.saveStarted?.();
      await options.waitForSave?.();
      assert.equal(receivedOperation, operation);
      events.push(`saved-bytes:${payload.length}`);
      payload.fill(0);
      return options.saveStatus ?? {
        status: "committed",
        operation,
        cacheRevision: 2,
        usable: true
      };
    },
    async releaseUnchanged(receivedOperation) {
      events.push("release");
      options.releaseStarted?.();
      await options.waitForRelease?.();
      assert.equal(receivedOperation, operation);
      return {
        status: "released_unchanged",
        operation,
        cacheRevision: 2,
        usable: true
      };
    },
    async abortBeforeContact() {
      events.push("abort");
      return { status: "aborted" };
    },
    async reconcileUnknownExternalOutcome() {
      events.push("reconcile");
      return { status: "terminalized", reason: "reauth_required" };
    }
  };
}

function createTokenCache(
  events: string[],
  serialized = '{"synthetic":"updated"}'
): MsalTokenCacheV2 {
  return {
    deserialize(value) {
      events.push(`deserialize:${value}`);
    },
    serialize() {
      events.push("serialize");
      return serialized;
    }
  };
}

function context(
  tokenCache: MsalTokenCacheV2,
  cacheHasChanged: boolean
): MsalCacheContextV2 {
  return { tokenCache, cacheHasChanged };
}

function successfulOutcome(
  returnedAccount: unknown = account,
  accessToken: unknown = "synthetic-access-token"
): { account: unknown; accessToken: unknown; fromCache: boolean } {
  return { account: returnedAccount, accessToken, fromCache: false };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>(resolvePromise => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function assertTerminationDuringPendingCoordination(
  stage: "acquire" | "load" | "intent"
): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const coordinationStarted = deferred();
  const continueCoordination = deferred();
  const executionReturned = deferred();
  const callbackSettled = deferred();
  const waitForCoordination = () => continueCoordination.promise;
  const options = stage === "acquire"
    ? {
        acquireStarted: coordinationStarted.resolve,
        waitForAcquire: waitForCoordination
      }
    : stage === "load"
      ? {
          loadStarted: coordinationStarted.resolve,
          waitForLoad: waitForCoordination
        }
      : {
          intentStarted: coordinationStarted.resolve,
          waitForIntent: waitForCoordination
        };
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, options)
  );
  let callbackError: unknown;
  let operationSettled = false;
  const operationPromise = adapter.runOperation(
    { credential, account, tokenCache: cache },
    async () => {
      void adapter.beforeCacheAccess(context(cache, false)).then(
        () => callbackSettled.resolve(),
        error => {
          callbackError = error;
          callbackSettled.resolve();
        }
      );
      await coordinationStarted.promise;
      executionReturned.resolve();
      return successfulOutcome();
    }
  );
  void operationPromise.then(
    () => {
      operationSettled = true;
    },
    () => {
      operationSettled = true;
    }
  );

  await executionReturned.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(operationSettled, false);

  let reusedCacheOperationStarted = false;
  await assert.rejects(
    adapter.runOperation(
      { credential, account, tokenCache: cache },
      async () => {
        reusedCacheOperationStarted = true;
        return successfulOutcome();
      }
    ),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "conflict"
  );
  assert.equal(reusedCacheOperationStarted, false);

  continueCoordination.resolve();
  await callbackSettled.promise;
  assert.ok(callbackError instanceof CommunityIntelligenceMsalCacheAdapterError);
  assert.equal(callbackError.status, "conflict");
  await assert.rejects(
    operationPromise,
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "conflict"
  );

  assert.equal(events.filter(event => event === "acquire").length, 1);
  assert.equal(
    events.filter(event => event === "load").length,
    stage === "acquire" ? 0 : 1
  );
  assert.equal(
    events.filter(event => event === "intent").length,
    stage === "intent" ? 1 : 0
  );
  assert.equal(
    events.filter(event => event === "abort").length,
    stage === "intent" ? 0 : 1
  );
  assert.equal(
    events.filter(event => event === "reconcile").length,
    stage === "intent" ? 1 : 0
  );
}

async function testTerminationDuringPendingAcquireAbortsLease(): Promise<void> {
  await assertTerminationDuringPendingCoordination("acquire");
}

async function testTerminationDuringPendingLoadAbortsLease(): Promise<void> {
  await assertTerminationDuringPendingCoordination("load");
}

async function testTerminationDuringPendingIntentReconcilesOutcome(): Promise<void> {
  await assertTerminationDuringPendingCoordination("intent");
}

async function testChangedCacheFinalizesAfterVerifiedOperationSuccess(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events)
  );
  const result = await adapter.runOperation(
    { credential, account, tokenCache: cache },
    async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      events.push("sdk-call");
      await adapter.afterCacheAccess(context(cache, true));
      assert.ok(!events.includes("serialize"));
      assert.ok(!events.includes("save"));
      events.push("sdk-result");
      return successfulOutcome();
    }
  );

  assert.deepEqual(result, successfulOutcome());
  assert.deepEqual(events.map(value => value.split(":")[0]), [
    "acquire",
    "load",
    "deserialize",
    "intent",
    "sdk-call",
    "sdk-result",
    "serialize",
    "save",
    "saved-bytes"
  ]);
}

async function testLateCommitCannotReturnSdkResult(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, {
      saveStatus: {
        status: "committed_late",
        operation,
        cacheRevision: 2,
        usable: false
      }
    })
  );

  await assert.rejects(
    adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      await adapter.afterCacheAccess(context(cache, true));
      return successfulOutcome();
    }),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "committed_late"
  );
  assert.ok(events.includes("reconcile"));
}

async function testDeadlineFailurePreventsSdkCall(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, {
      intentStatus: { status: "conflict" }
    })
  );

  await assert.rejects(
    adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      events.push("sdk-call");
    }),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "conflict"
  );
  assert.ok(!events.includes("sdk-call"));
  assert.ok(events.includes("abort"));
}

async function testUnchangedCacheUsesTransactionalRelease(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events)
  );

  await adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
    await adapter.beforeCacheAccess(context(cache, false));
    await adapter.afterCacheAccess(context(cache, false));
    return successfulOutcome();
  });

  assert.ok(events.includes("release"));
  assert.ok(!events.includes("save"));
}

async function testMaximumPayloadAcceptedAndOversizeRejected(): Promise<void> {
  const events: string[] = [];
  const exactCache = createTokenCache(
    events,
    "x".repeat(COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES)
  );
  const exactAdapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events)
  );
  await exactAdapter.runOperation(
    { credential, account, tokenCache: exactCache },
    async () => {
      await exactAdapter.beforeCacheAccess(context(exactCache, false));
      await exactAdapter.afterCacheAccess(context(exactCache, true));
      return successfulOutcome();
    }
  );
  assert.ok(events.includes(
    `saved-bytes:${COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES}`
  ));

  const oversizedEvents: string[] = [];
  const oversizedCache = createTokenCache(
    oversizedEvents,
    "x".repeat(COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES + 1)
  );
  const oversizedAdapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(oversizedEvents)
  );
  await assert.rejects(
    oversizedAdapter.runOperation(
      { credential, account, tokenCache: oversizedCache },
      async () => {
        await oversizedAdapter.beforeCacheAccess(
          context(oversizedCache, false)
        );
        await oversizedAdapter.afterCacheAccess(
          context(oversizedCache, true)
        );
        return successfulOutcome();
      }
    ),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "payload_too_large"
  );
  assert.ok(!oversizedEvents.includes("save"));
  assert.ok(oversizedEvents.includes("reconcile"));

  const invalidTextEvents: string[] = [];
  const invalidTextCache = createTokenCache(invalidTextEvents, "\ud800");
  const invalidTextAdapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(invalidTextEvents)
  );
  await assert.rejects(
    invalidTextAdapter.runOperation(
      { credential, account, tokenCache: invalidTextCache },
      async () => {
        await invalidTextAdapter.beforeCacheAccess(
          context(invalidTextCache, false)
        );
        await invalidTextAdapter.afterCacheAccess(
          context(invalidTextCache, true)
        );
        return successfulOutcome();
      }
    ),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "malformed"
  );
  assert.ok(!invalidTextEvents.includes("save"));
}

async function testOversizedDurablePayloadAbortsBeforeIntent(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, {
      loadedPayload: Buffer.alloc(
        COMMUNITY_INTELLIGENCE_V2_MAX_PAYLOAD_BYTES + 1,
        0x61
      )
    })
  );

  await assert.rejects(
    adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
      await adapter.beforeCacheAccess(context(cache, false));
    }),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "malformed"
  );
  assert.ok(!events.includes("intent"));
  assert.ok(events.includes("abort"));
  assert.ok(!events.some(event => event.startsWith("deserialize:")));
}

async function testMissingSdkFinalizationReconcilesAndRejectsResult(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events)
  );

  await assert.rejects(
    adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      return successfulOutcome();
    }),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "indeterminate"
  );
  assert.ok(events.includes("reconcile"));
}

async function testAccountSnapshotAndConcurrentCacheIsolation(): Promise<void> {
  const events: string[] = [];
  const mutableAccount = { ...account };
  const observedAccounts: VerifiedMsalAccountV2[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, { observedAccounts })
  );
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const first = adapter.runOperation(
    { credential, account: mutableAccount, tokenCache: cache },
    async executeAccount => {
      assert.equal(executeAccount.tenantId, account.tenantId);
      entered();
      await gate;
      await adapter.beforeCacheAccess(context(cache, false));
      await adapter.afterCacheAccess(context(cache, false));
      return successfulOutcome(executeAccount);
    }
  );
  mutableAccount.tenantId = "33333333-3333-4333-8333-333333333333";
  await started;
  const secondAdapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator([], {})
  );
  await assert.rejects(
    secondAdapter.runOperation(
      { credential, account, tokenCache: cache },
      async () => successfulOutcome()
    ),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "conflict"
  );
  release();
  await first;
  assert.ok(events.includes("acquire"));
  assert.equal(observedAccounts[0].tenantId, account.tenantId);
}

async function testSdkFailureAfterCacheCallbackDoesNotCommit(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events)
  );

  await assert.rejects(
    adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      await adapter.afterCacheAccess(context(cache, true));
      throw new Error("synthetic SDK failure");
    }),
    /synthetic SDK failure/
  );
  assert.ok(!events.includes("serialize"));
  assert.ok(!events.includes("save"));
  assert.ok(!events.includes("release"));
  assert.ok(events.includes("reconcile"));
}

async function testSequentialCallbackCyclesKeepPendingChanges(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events)
  );

  await adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
    await adapter.beforeCacheAccess(context(cache, false));
    await adapter.afterCacheAccess(context(cache, true));
    await adapter.beforeCacheAccess(context(cache, false));
    await adapter.afterCacheAccess(context(cache, false));
    assert.ok(!events.includes("save"));
    events.push("execute-complete");
    return successfulOutcome();
  });

  assert.equal(events.filter(event => event === "acquire").length, 1);
  assert.equal(events.filter(event => event === "load").length, 1);
  assert.equal(events.filter(event => event === "intent").length, 1);
  assert.equal(events.filter(event => event === "save").length, 1);
  assert.ok(events.indexOf("execute-complete") < events.indexOf("save"));
  assert.ok(!events.includes("release"));
}

async function assertOutcomeRejected(
  outcome: unknown,
  expectedStatus: string
): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events)
  );

  await assert.rejects(
    adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      await adapter.afterCacheAccess(context(cache, false));
      return outcome;
    }),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === expectedStatus
  );
  assert.ok(!events.includes("save"));
  assert.ok(!events.includes("release"));
}

async function testFinalOutcomesAreValidatedAgainstAuthorizedAccount(): Promise<void> {
  await assertOutcomeRejected(undefined, "missing_outcome");
  await assertOutcomeRejected({}, "malformed");
  await assertOutcomeRejected({ account, accessToken: "token" }, "malformed");
  await assertOutcomeRejected(
    { account, accessToken: "" },
    "malformed"
  );
  await assertOutcomeRejected(
    {
      account: { ...account, tenantId: "not-a-tenant" },
      accessToken: "token"
    },
    "malformed"
  );
  await assertOutcomeRejected(
    { ...successfulOutcome(), success: false },
    "failed"
  );
  await assertOutcomeRejected(
    { ...successfulOutcome(), error: { code: "synthetic_failure" } },
    "failed"
  );
  await assertOutcomeRejected(
    successfulOutcome({
      ...account,
      tenantId: "33333333-3333-4333-8333-333333333333"
    }),
    "account_mismatch"
  );
  await assertOutcomeRejected(
    successfulOutcome({
      ...account,
      localAccountId: "44444444-4444-4444-8444-444444444444"
    }),
    "account_mismatch"
  );
  await assertOutcomeRejected(
    successfulOutcome({ ...account, homeAccountId: "home-account-other" }),
    "account_mismatch"
  );
}

async function testSwallowedCallbackFailureStillRejects(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, { intentStatus: { status: "conflict" } })
  );

  await assert.rejects(
    adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
      try {
        await adapter.beforeCacheAccess(context(cache, false));
      } catch {
        // The adapter must retain this callback failure after the SDK catches it.
      }
      return successfulOutcome();
    }),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "conflict"
  );
  assert.ok(events.includes("abort"));
  assert.ok(!events.includes("save"));
  assert.ok(!events.includes("release"));
}

async function testMissingAndIncompleteCallbackSequencesReject(): Promise<void> {
  const missingEvents: string[] = [];
  const missingCache = createTokenCache(missingEvents);
  const missingAdapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(missingEvents)
  );
  await assert.rejects(
    missingAdapter.runOperation(
      { credential, account, tokenCache: missingCache },
      async () => successfulOutcome()
    ),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "indeterminate"
  );
  assert.ok(!missingEvents.includes("acquire"));

  const incompleteEvents: string[] = [];
  const incompleteCache = createTokenCache(incompleteEvents);
  const incompleteAdapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(incompleteEvents)
  );
  await assert.rejects(
    incompleteAdapter.runOperation(
      { credential, account, tokenCache: incompleteCache },
      async () => {
        await incompleteAdapter.beforeCacheAccess(context(incompleteCache, false));
        return successfulOutcome();
      }
    ),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "indeterminate"
  );
  assert.ok(incompleteEvents.includes("reconcile"));

  const afterOnlyEvents: string[] = [];
  const afterOnlyCache = createTokenCache(afterOnlyEvents);
  const afterOnlyAdapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(afterOnlyEvents)
  );
  await assert.rejects(
    afterOnlyAdapter.runOperation(
      { credential, account, tokenCache: afterOnlyCache },
      async () => {
        try {
          await afterOnlyAdapter.afterCacheAccess(
            context(afterOnlyCache, false)
          );
        } catch {
          // Confirm that swallowing an out-of-sequence callback cannot succeed.
        }
        return successfulOutcome();
      }
    ),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "conflict"
  );
}

async function testUnusableCommitCannotReturnSdkResult(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const unusableCommit: SessionCacheCoordinationResultV2 = {
    status: "committed",
    operation,
    cacheRevision: 2,
    usable: true
  };
  // Simulate malformed runtime data that violates the typed coordinator contract.
  Object.defineProperty(unusableCommit, "usable", {
    value: false,
    enumerable: true,
    configurable: true,
    writable: true
  });
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, {
      saveStatus: unusableCommit
    })
  );

  await assert.rejects(
    adapter.runOperation({ credential, account, tokenCache: cache }, async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      await adapter.afterCacheAccess(context(cache, true));
      return successfulOutcome();
    }),
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "committed"
  );
  assert.ok(events.includes("reconcile"));
}
async function assertDelayedCallbackRejectedDuringFinalization(
  cacheChanged: boolean,
  callback: "before" | "after"
): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const finalizationStarted = deferred();
  const continueFinalization = deferred();
  const triggerDelayedCallback = deferred();
  const delayedCallbackHandled = deferred();
  const options = cacheChanged
    ? {
        saveStarted: finalizationStarted.resolve,
        waitForSave: () => continueFinalization.promise
      }
    : {
        releaseStarted: finalizationStarted.resolve,
        waitForRelease: () => continueFinalization.promise
      };
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, options)
  );
  let delayedCallbackError: unknown;
  const operationPromise = adapter.runOperation(
    { credential, account, tokenCache: cache },
    async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      await adapter.afterCacheAccess(context(cache, cacheChanged));
      void triggerDelayedCallback.promise.then(async () => {
        try {
          if (callback === "before") {
            await adapter.beforeCacheAccess(context(cache, false));
          } else {
            await adapter.afterCacheAccess(context(cache, false));
          }
        } catch (error) {
          delayedCallbackError = error;
        } finally {
          delayedCallbackHandled.resolve();
        }
      });
      return successfulOutcome();
    }
  );

  await finalizationStarted.promise;
  triggerDelayedCallback.resolve();
  await delayedCallbackHandled.promise;
  assert.ok(
    delayedCallbackError instanceof CommunityIntelligenceMsalCacheAdapterError
  );
  assert.equal(
    delayedCallbackError.status,
    "conflict"
  );
  continueFinalization.resolve();
  await assert.rejects(
    operationPromise,
    error => error instanceof CommunityIntelligenceMsalCacheAdapterError &&
      error.status === "conflict"
  );

  assert.equal(events.filter(event => event === "acquire").length, 1);
  assert.equal(events.filter(event => event === "load").length, 1);
  assert.equal(events.filter(event => event === "intent").length, 1);
  assert.equal(
    events.filter(event => event === "save").length,
    cacheChanged ? 1 : 0
  );
  assert.equal(
    events.filter(event => event === "release").length,
    cacheChanged ? 0 : 1
  );
  assert.ok(events.includes("reconcile"));
}

async function testDelayedBeforeCallbackDuringPendingSaveIsRejected(): Promise<void> {
  await assertDelayedCallbackRejectedDuringFinalization(true, "before");
}

async function testDelayedAfterCallbackDuringPendingSaveIsRejected(): Promise<void> {
  await assertDelayedCallbackRejectedDuringFinalization(true, "after");
}

async function testDelayedCallbacksDuringPendingReleaseAreRejected(): Promise<void> {
  await assertDelayedCallbackRejectedDuringFinalization(false, "before");
  await assertDelayedCallbackRejectedDuringFinalization(false, "after");
}

async function testPostCompletionStaleCallbacksDoNotAffectNextOperation(): Promise<void> {
  const events: string[] = [];
  const cache = createTokenCache(events);
  const staleBeforeTrigger = deferred();
  const staleAfterTrigger = deferred();
  const staleBeforeHandled = deferred();
  const staleAfterHandled = deferred();
  const secondAcquireStarted = deferred();
  const continueSecondAcquire = deferred();
  let acquireCalls = 0;
  const adapter = new CommunityIntelligenceMsalCacheAdapterV2(
    createCoordinator(events, {
      acquireStarted() {
        acquireCalls += 1;
        if (acquireCalls === 2) secondAcquireStarted.resolve();
      },
      waitForAcquire() {
        return acquireCalls === 2
          ? continueSecondAcquire.promise
          : Promise.resolve();
      }
    })
  );
  const msalCachePlugin: ICachePlugin = adapter;
  assert.strictEqual(msalCachePlugin, adapter);

  let staleBeforeError: unknown;
  let staleAfterError: unknown;
  const firstOutcome = successfulOutcome();
  const firstResult = await adapter.runOperation(
    { credential, account, tokenCache: cache },
    async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      await adapter.afterCacheAccess(context(cache, false));
      void staleBeforeTrigger.promise.then(async () => {
        try {
          await adapter.beforeCacheAccess(context(cache, false));
        } catch (error) {
          staleBeforeError = error;
        } finally {
          staleBeforeHandled.resolve();
        }
      });
      void staleAfterTrigger.promise.then(async () => {
        try {
          await adapter.afterCacheAccess(context(cache, false));
        } catch (error) {
          staleAfterError = error;
        } finally {
          staleAfterHandled.resolve();
        }
      });
      return firstOutcome;
    }
  );
  assert.strictEqual(firstResult, firstOutcome);

  let secondOperationReturned = false;
  const secondOutcome = successfulOutcome();
  const secondOperation = adapter.runOperation(
    { credential, account, tokenCache: cache },
    async () => {
      await adapter.beforeCacheAccess(context(cache, false));
      await adapter.afterCacheAccess(context(cache, false));
      secondOperationReturned = true;
      return secondOutcome;
    }
  );
  await secondAcquireStarted.promise;
  assert.equal(secondOperationReturned, false);
  const eventsWhileSecondOperationIsPending = [...events];

  staleBeforeTrigger.resolve();
  staleAfterTrigger.resolve();
  await Promise.all([
    staleBeforeHandled.promise,
    staleAfterHandled.promise
  ]);
  assert.ok(
    staleBeforeError instanceof CommunityIntelligenceMsalCacheAdapterError
  );
  assert.equal(staleBeforeError.status, "conflict");
  assert.ok(
    staleAfterError instanceof CommunityIntelligenceMsalCacheAdapterError
  );
  assert.equal(staleAfterError.status, "conflict");
  assert.deepEqual(events, eventsWhileSecondOperationIsPending);
  assert.equal(secondOperationReturned, false);

  continueSecondAcquire.resolve();
  const secondResult = await secondOperation;
  assert.strictEqual(secondResult, secondOutcome);
  assert.equal(secondOperationReturned, true);
  for (const event of ["acquire", "load", "intent", "release"]) {
    assert.equal(events.filter(value => value === event).length, 2);
  }
  assert.equal(
    events.filter(value => value.startsWith("deserialize:")).length,
    2
  );
  assert.equal(events.includes("serialize"), false);
  assert.equal(events.includes("abort"), false);
  assert.equal(events.includes("reconcile"), false);
}

async function main(): Promise<void> {
  await testTerminationDuringPendingAcquireAbortsLease();
  await testTerminationDuringPendingLoadAbortsLease();
  await testTerminationDuringPendingIntentReconcilesOutcome();
  await testChangedCacheFinalizesAfterVerifiedOperationSuccess();
  await testLateCommitCannotReturnSdkResult();
  await testSdkFailureAfterCacheCallbackDoesNotCommit();
  await testSequentialCallbackCyclesKeepPendingChanges();
  await testFinalOutcomesAreValidatedAgainstAuthorizedAccount();
  await testSwallowedCallbackFailureStillRejects();
  await testMissingAndIncompleteCallbackSequencesReject();
  await testUnusableCommitCannotReturnSdkResult();
  await testDelayedBeforeCallbackDuringPendingSaveIsRejected();
  await testDelayedAfterCallbackDuringPendingSaveIsRejected();
  await testDelayedCallbacksDuringPendingReleaseAreRejected();
  await testPostCompletionStaleCallbacksDoNotAffectNextOperation();
  await testDeadlineFailurePreventsSdkCall();
  await testUnchangedCacheUsesTransactionalRelease();
  await testMaximumPayloadAcceptedAndOversizeRejected();
  await testOversizedDurablePayloadAbortsBeforeIntent();
  await testMissingSdkFinalizationReconcilesAndRejectsResult();
  await testAccountSnapshotAndConcurrentCacheIsolation();
  console.log("Community Intelligence MSAL cache adapter V2 tests passed.");
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
