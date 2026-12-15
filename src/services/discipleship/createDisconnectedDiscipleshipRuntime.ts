import type { createTrustedDiscipleshipProviders } from "./createTrustedDiscipleshipProviders";

type Providers = Awaited<ReturnType<typeof createTrustedDiscipleshipProviders>>;
type Composition = Awaited<ReturnType<Providers["compose"]>>;
type Command<K extends keyof Composition> = Parameters<Composition[K]>[0];
type ProviderCommand<K extends Exclude<keyof Providers, "compose">> = Parameters<Providers[K]>[0];
type AccessMode = "read" | "write";

export class DiscipleshipRuntimeError extends Error {
  constructor(readonly code: "DISABLED" | "UNAVAILABLE" | "ACCESS_DENIED") {
    super(code);
    this.name = "DiscipleshipRuntimeError";
  }
}

function flag(value: unknown): boolean {
  if (value === undefined || (typeof value === "string" && ["", "false"].includes(value.trim().toLowerCase()))) return false;
  if (typeof value === "string" && value.trim().toLowerCase() === "true") return true;
  throw new DiscipleshipRuntimeError("UNAVAILABLE");
}

/** Disconnected runtime boundary; no environment, host registration or live client.
 * Inject an already constructed trusted provider, never a raw repository or
 * arbitrary caller-selected operation. Configuration is captured at construction.
 * Owner approval remains a separate provider command outside this runtime.
 * Each composed operation obtains a new activation-checked composition; no
 * composition or authorization decision is retained across requests. Provider
 * commands already perform their own fresh authority and activation checks. */
export function createDisconnectedDiscipleshipRuntime(configuration: Readonly<{
  feature?: unknown;
  readFeature?: unknown;
  writeFeature?: unknown;
  providers?: Providers;
}> = {}) {
  const { feature, readFeature, writeFeature, providers } = configuration;
  function requireEnabled(mode: AccessMode): Providers {
    const enabled = flag(feature), reads = flag(readFeature), writes = flag(writeFeature);
    if (!enabled || !(mode === "read" ? reads : writes)) throw new DiscipleshipRuntimeError("DISABLED");
    if (!providers) throw new DiscipleshipRuntimeError("UNAVAILABLE");
    return providers;
  }
  async function composed<R extends { accessToken: string }, T>(mode: AccessMode, request: R,
    operation: (composition: Composition, snapshot: R) => Promise<T>): Promise<T> {
    const trusted = requireEnabled(mode);
    const snapshot = structuredClone(request);
    let composition: Composition;
    try { composition = await trusted.compose(snapshot.accessToken); }
    catch (error) {
      if (error instanceof Error && error.message === "ACCESS_DENIED") throw new DiscipleshipRuntimeError("ACCESS_DENIED");
      throw error;
    }
    return operation(composition, snapshot);
  }
  async function direct<R, T>(mode: AccessMode, request: R,
    operation: (trusted: Providers, snapshot: R) => Promise<T>): Promise<T> {
    const trusted = requireEnabled(mode);
    return operation(trusted, structuredClone(request));
  }
  return Object.freeze({
    readPassport: (r: Command<"readPassport">) => composed("read", r, (c, q) => c.readPassport(q)),
    readPastoralState: (r: Command<"readPastoralState">) => composed("read", r, (c, q) => c.readPastoralState(q)),
    inspectMentorRecovery: (r: ProviderCommand<"inspectMentorRecovery">) => direct("read", r, (p, q) => p.inspectMentorRecovery(q)),
    enroll: (r: Command<"enroll">) => composed("write", r, (c, q) => c.enroll(q)),
    createCohort: (r: Command<"createCohort">) => composed("write", r, (c, q) => c.createCohort(q)),
    assignCohort: (r: Command<"assignCohort">) => composed("write", r, (c, q) => c.assignCohort(q)),
    assignMentor: (r: Command<"assignMentor">) => composed("write", r, (c, q) => c.assignMentor(q)),
    verifyCompletion: (r: Command<"verifyCompletion">) => composed("write", r, (c, q) => c.verifyCompletion(q)),
    correctCompletion: (r: Command<"correctCompletion">) => composed("write", r, (c, q) => c.correctCompletion(q)),
    decideAdvancement: (r: Command<"decideAdvancement">) => composed("write", r, (c, q) => c.decideAdvancement(q)),
    recordLearningReview: (r: ProviderCommand<"recordLearningReview">) => direct("write", r, (p, q) => p.recordLearningReview(q)),
    withdrawUnusedLearningReview: (r: ProviderCommand<"withdrawUnusedLearningReview">) => direct("write", r, (p, q) => p.withdrawUnusedLearningReview(q)),
    approveMentor: (r: ProviderCommand<"approveMentor">) => direct("write", r, (p, q) => p.approveMentor(q)),
    reapproveMentor: (r: ProviderCommand<"reapproveMentor">) => direct("write", r, (p, q) => p.reapproveMentor(q)),
    withdrawMentor: (r: ProviderCommand<"withdrawMentor">) => direct("write", r, (p, q) => p.withdrawMentor(q)),
    recoverMentorOperation: (r: ProviderCommand<"recoverMentorOperation">) => direct("write", r, (p, q) => p.recoverMentorOperation(q))
  });
}
