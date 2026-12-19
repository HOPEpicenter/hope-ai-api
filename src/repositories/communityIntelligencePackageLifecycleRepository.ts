import { createHash } from "node:crypto";
import type { TableClient, TransactionAction } from "@azure/data-tables";
import {
  isApprovedSourceManifestBinding,
  parseCandidateSnapshotReferences,
  type CandidateSnapshotReference,
  type SourceManifestBinding
} from "../domain/communityIntelligence/sourceManifestDigest";

export type PackageLifecycleTable = Pick<
  TableClient,
  "getEntity" | "submitTransaction"
>;

export type PackageLifecycleActor = Readonly<{
  active: boolean;
  role: string;
  verifiedStaffId: string;
}>;

export type AcceptedSourcePackage = Readonly<{
  recordType: "accepted-source-package";
  schemaVersion: 1;
  packageId: string;
  manifestSchemaVersion: number;
  canonicalizationVersion: string;
  manifestSha256: string;
  candidateReferences: readonly CandidateSnapshotReference[];
  acceptanceRevision: number;
  acceptedByStaffId: string;
  acceptedAtUtc: string;
}>;

export type PackageLifecycleEvent = Readonly<{
  recordType: "package-lifecycle-event";
  schemaVersion: 1;
  revision: number;
  operation: "accept" | "select" | "rollback";
  packageId: string;
  manifestSchemaVersion: number;
  canonicalizationVersion: string;
  manifestSha256: string;
  candidateReferences: readonly CandidateSnapshotReference[];
  previousPackageId: string | null;
  previousManifestSchemaVersion: number | null;
  previousCanonicalizationVersion: string | null;
  previousManifestSha256: string | null;
  actorStaffId: string;
  actorRole: "pastor";
  occurredAtUtc: string;
  previousEventSha256: string | null;
  eventSha256: string;
}>;

export type PackageLifecycleState = Readonly<{
  revision: number;
  activePackageId: string | null;
  activeManifestSchemaVersion: number | null;
  activeCanonicalizationVersion: string | null;
  activeManifestSha256: string | null;
  lastEvent: PackageLifecycleEvent | null;
}>;

type Head = Readonly<{
  recordType: "package-lifecycle-head";
  schemaVersion: 1;
  revision: number;
  activePackageId: string | null;
  activeManifestSchemaVersion: number | null;
  activeCanonicalizationVersion: string | null;
  activeManifestSha256: string | null;
  lastEventSha256: string | null;
}>;

type PackageBinding = Readonly<{
  packageId: string;
  manifestSchemaVersion: number;
  canonicalizationVersion: string;
  manifestSha256: string;
}>;

type StoredEntity = Readonly<{
  partitionKey: string;
  rowKey: string;
  recordType: string;
  schemaVersion: number;
  recordJson: string;
  etag: string;
}>;

type LoadedState = Readonly<{
  state: PackageLifecycleState;
  head: Head | null;
  etag: string | null;
}>;

const PARTITION_KEY = "community-intelligence-package-lifecycle-v1";
const HEAD_ROW_KEY = "head";
const RECORD_SCHEMA_VERSION = 1;
const MAX_RECORD_JSON_BYTES = 16384;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const NO_CANDIDATE_REFERENCES: readonly CandidateSnapshotReference[] =
  Object.freeze([]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function notFound(error: unknown): boolean {
  if (!isRecord(error)) return false;
  const details = isRecord(error.details) ? error.details : null;
  const code = details?.errorCode ?? error.code;
  return error.statusCode === 404 &&
    (code === "ResourceNotFound" || code === "EntityNotFound");
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function acceptedRowKey(manifestSha256: string): string {
  if (!DIGEST_PATTERN.test(manifestSha256)) {
    throw new Error("INVALID_SOURCE_MANIFEST_DIGEST");
  }
  return `accepted-${manifestSha256}`;
}

function eventRowKey(revision: number): string {
  return `event-${String(revision).padStart(12, "0")}`;
}

function validRevision(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 1;
}

function validManifestSchemaVersion(value: unknown): value is number {
  return Number.isSafeInteger(value) && typeof value === "number" && value >= 1;
}

function validPackageId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function validCanonicalizationVersion(value: unknown): value is string {
  return typeof value === "string" &&
    /^HOPE-ACS-SOURCE-MANIFEST-V[1-9][0-9]*$/.test(value);
}

function validStaffId(value: unknown): value is string {
  return typeof value === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value);
}

function validTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const timestamp = new Date(value);
  return Number.isFinite(timestamp.getTime()) &&
    timestamp.toISOString() === value;
}

function bindingFrom(value: unknown): PackageBinding {
  if (!isRecord(value)) throw new Error("INVALID_SOURCE_PACKAGE_BINDING");
  if (!validPackageId(value.packageId) ||
      !validManifestSchemaVersion(value.manifestSchemaVersion) ||
      !validCanonicalizationVersion(value.canonicalizationVersion) ||
      typeof value.manifestSha256 !== "string" ||
      !DIGEST_PATTERN.test(value.manifestSha256)) {
    throw new Error("INVALID_SOURCE_PACKAGE_BINDING");
  }
  return Object.freeze({
    packageId: value.packageId,
    manifestSchemaVersion: value.manifestSchemaVersion,
    canonicalizationVersion: value.canonicalizationVersion,
    manifestSha256: value.manifestSha256
  });
}

function approvedBindingFrom(
  value: SourceManifestBinding
): PackageBinding {
  const binding = bindingFrom({
    packageId: value.packageId,
    manifestSchemaVersion: value.manifestSchemaVersion,
    canonicalizationVersion: value.canonicalizationVersion,
    manifestSha256: value.sha256
  });
  if (!isApprovedSourceManifestBinding({
    packageId: binding.packageId,
    manifestSchemaVersion: binding.manifestSchemaVersion,
    canonicalizationVersion: binding.canonicalizationVersion,
    sha256: binding.manifestSha256
  })) {
    throw new Error("SOURCE_MANIFEST_NOT_APPROVED");
  }
  return binding;
}

function eventWithoutHash(
  event: Omit<PackageLifecycleEvent, "eventSha256">
): Omit<PackageLifecycleEvent, "eventSha256"> {
  return event;
}

function createEvent(
  input: Omit<PackageLifecycleEvent, "eventSha256">
): PackageLifecycleEvent {
  const canonical = eventWithoutHash(input);
  return Object.freeze({ ...canonical, eventSha256: digest(canonical) });
}

function acceptedRecord(
  binding: PackageBinding,
  candidateReferences: readonly CandidateSnapshotReference[],
  revision: number,
  actorStaffId: string,
  acceptedAtUtc: string
): AcceptedSourcePackage {
  return Object.freeze({
    recordType: "accepted-source-package",
    schemaVersion: RECORD_SCHEMA_VERSION,
    ...binding,
    candidateReferences,
    acceptanceRevision: revision,
    acceptedByStaffId: actorStaffId,
    acceptedAtUtc
  });
}

function recordEntity(
  rowKey: string,
  recordType: string,
  value: unknown
) {
  const recordJson = JSON.stringify(value);
  if (Buffer.byteLength(recordJson, "utf8") > MAX_RECORD_JSON_BYTES) {
    throw new Error("PACKAGE_LIFECYCLE_RECORD_TOO_LARGE");
  }
  return {
    partitionKey: PARTITION_KEY,
    rowKey,
    schemaVersion: RECORD_SCHEMA_VERSION,
    recordType,
    recordJson
  };
}

export class CommunityIntelligencePackageLifecycleRepository {
  constructor(private readonly table: PackageLifecycleTable) {}

  private async readEntity(
    rowKey: string,
    recordType: string
  ): Promise<StoredEntity | null> {
    let entity;
    try {
      entity = await this.table.getEntity(PARTITION_KEY, rowKey);
    } catch (error) {
      if (notFound(error)) return null;
      throw new Error("PACKAGE_LIFECYCLE_READ_UNAVAILABLE");
    }

    if (entity.partitionKey !== PARTITION_KEY ||
        entity.rowKey !== rowKey ||
        entity.recordType !== recordType ||
        entity.schemaVersion !== RECORD_SCHEMA_VERSION ||
        typeof entity.recordJson !== "string" ||
        Buffer.byteLength(entity.recordJson, "utf8") > MAX_RECORD_JSON_BYTES ||
        typeof entity.etag !== "string" || !entity.etag ||
        entity.etag === "*") {
      throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_ENTITY");
    }
    return entity as StoredEntity;
  }

  private async readAccepted(
    binding: PackageBinding
  ): Promise<AcceptedSourcePackage | null> {
    const entity = await this.readEntity(
      acceptedRowKey(binding.manifestSha256),
      "accepted-source-package"
    );
    if (!entity) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(entity.recordJson);
    } catch {
      throw new Error("INVALID_STORED_ACCEPTED_SOURCE_PACKAGE");
    }
    let candidateReferences: readonly CandidateSnapshotReference[];
    try {
      if (!isRecord(parsed)) throw new Error("INVALID");
      candidateReferences = parseCandidateSnapshotReferences(
        parsed.candidateReferences
      );
    } catch {
      throw new Error("INVALID_STORED_ACCEPTED_SOURCE_PACKAGE");
    }
    if (!isRecord(parsed) ||
        parsed.recordType !== "accepted-source-package" ||
        parsed.schemaVersion !== RECORD_SCHEMA_VERSION ||
        parsed.packageId !== binding.packageId ||
        parsed.manifestSchemaVersion !== binding.manifestSchemaVersion ||
        parsed.canonicalizationVersion !== binding.canonicalizationVersion ||
        parsed.manifestSha256 !== binding.manifestSha256 ||
        JSON.stringify(parsed.candidateReferences) !==
          JSON.stringify(candidateReferences) ||
        !validRevision(parsed.acceptanceRevision) ||
        !validStaffId(parsed.acceptedByStaffId) ||
        !validTimestamp(parsed.acceptedAtUtc) ||
        JSON.stringify(parsed) !== entity.recordJson) {
      throw new Error("INVALID_STORED_ACCEPTED_SOURCE_PACKAGE");
    }

    const eventEntity = await this.readEntity(
      eventRowKey(parsed.acceptanceRevision),
      "package-lifecycle-event"
    );
    if (!eventEntity) {
      throw new Error("ACCEPTED_SOURCE_PACKAGE_EVENT_MISSING");
    }
    const event = this.parseEvent(eventEntity);
    if (event.operation !== "accept" ||
        event.revision !== parsed.acceptanceRevision ||
        event.packageId !== binding.packageId ||
        event.manifestSchemaVersion !== binding.manifestSchemaVersion ||
        event.canonicalizationVersion !== binding.canonicalizationVersion ||
        event.manifestSha256 !== binding.manifestSha256 ||
        JSON.stringify(event.candidateReferences) !==
          JSON.stringify(candidateReferences) ||
        event.actorStaffId !== parsed.acceptedByStaffId ||
        event.occurredAtUtc !== parsed.acceptedAtUtc) {
      throw new Error("ACCEPTED_SOURCE_PACKAGE_EVENT_MISMATCH");
    }
    return parsed as AcceptedSourcePackage;
  }

  private parseEvent(entity: StoredEntity): PackageLifecycleEvent {
    let parsed: unknown;
    try {
      parsed = JSON.parse(entity.recordJson);
    } catch {
      throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_EVENT");
    }
    let candidateReferences: readonly CandidateSnapshotReference[];
    try {
      if (!isRecord(parsed)) throw new Error("INVALID");
      if (parsed.operation === "accept") {
        candidateReferences = parseCandidateSnapshotReferences(
          parsed.candidateReferences
        );
      } else if (Array.isArray(parsed.candidateReferences) &&
          parsed.candidateReferences.length === 0) {
        candidateReferences = NO_CANDIDATE_REFERENCES;
      } else {
        throw new Error("INVALID");
      }
    } catch {
      throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_EVENT");
    }
    if (!isRecord(parsed) ||
        parsed.recordType !== "package-lifecycle-event" ||
        parsed.schemaVersion !== RECORD_SCHEMA_VERSION ||
        !validRevision(parsed.revision) ||
        !["accept", "select", "rollback"].includes(String(parsed.operation)) ||
        !validPackageId(parsed.packageId) ||
        !validManifestSchemaVersion(parsed.manifestSchemaVersion) ||
        !validCanonicalizationVersion(parsed.canonicalizationVersion) ||
        typeof parsed.manifestSha256 !== "string" ||
        !DIGEST_PATTERN.test(parsed.manifestSha256) ||
        JSON.stringify(parsed.candidateReferences) !==
          JSON.stringify(candidateReferences) ||
        (parsed.previousPackageId !== null &&
          !validPackageId(parsed.previousPackageId)) ||
        (parsed.previousManifestSchemaVersion !== null &&
          !validManifestSchemaVersion(parsed.previousManifestSchemaVersion)) ||
        (parsed.previousCanonicalizationVersion !== null &&
          !validCanonicalizationVersion(parsed.previousCanonicalizationVersion)) ||
        (parsed.previousManifestSha256 !== null &&
          (typeof parsed.previousManifestSha256 !== "string" ||
            !DIGEST_PATTERN.test(parsed.previousManifestSha256))) ||
        (parsed.previousPackageId === null) !==
          (parsed.previousManifestSchemaVersion === null) ||
        (parsed.previousPackageId === null) !==
          (parsed.previousCanonicalizationVersion === null) ||
        (parsed.previousPackageId === null) !==
          (parsed.previousManifestSha256 === null) ||
        !validStaffId(parsed.actorStaffId) ||
        parsed.actorRole !== "pastor" ||
        !validTimestamp(parsed.occurredAtUtc) ||
        (parsed.previousEventSha256 !== null &&
          (typeof parsed.previousEventSha256 !== "string" ||
            !DIGEST_PATTERN.test(parsed.previousEventSha256))) ||
        typeof parsed.eventSha256 !== "string" ||
        !DIGEST_PATTERN.test(parsed.eventSha256) ||
        JSON.stringify(parsed) !== entity.recordJson) {
      throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_EVENT");
    }
    const { eventSha256, ...withoutHash } =
      parsed as PackageLifecycleEvent;
    if (digest(withoutHash) !== eventSha256) {
      throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_EVENT_HASH");
    }
    return parsed as PackageLifecycleEvent;
  }

  private async loadState(): Promise<LoadedState> {
    const entity = await this.readEntity(HEAD_ROW_KEY, "package-lifecycle-head");
    if (!entity) {
      return {
        state: Object.freeze({
          revision: 0,
          activePackageId: null,
          activeManifestSchemaVersion: null,
          activeCanonicalizationVersion: null,
          activeManifestSha256: null,
          lastEvent: null
        }),
        head: null,
        etag: null
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(entity.recordJson);
    } catch {
      throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_HEAD");
    }
    if (!isRecord(parsed) ||
        parsed.recordType !== "package-lifecycle-head" ||
        parsed.schemaVersion !== RECORD_SCHEMA_VERSION ||
        !validRevision(parsed.revision) ||
        (parsed.activePackageId !== null &&
          !validPackageId(parsed.activePackageId)) ||
        (parsed.activeManifestSchemaVersion !== null &&
          !validManifestSchemaVersion(parsed.activeManifestSchemaVersion)) ||
        (parsed.activeCanonicalizationVersion !== null &&
          !validCanonicalizationVersion(parsed.activeCanonicalizationVersion)) ||
        (parsed.activeManifestSha256 !== null &&
          (typeof parsed.activeManifestSha256 !== "string" ||
            !DIGEST_PATTERN.test(parsed.activeManifestSha256))) ||
        typeof parsed.lastEventSha256 !== "string" ||
        !DIGEST_PATTERN.test(parsed.lastEventSha256) ||
        JSON.stringify(parsed) !== entity.recordJson) {
      throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_HEAD");
    }
    const activeParts = [
      parsed.activePackageId,
      parsed.activeManifestSchemaVersion,
      parsed.activeCanonicalizationVersion,
      parsed.activeManifestSha256
    ];
    if (activeParts.some(part => part === null) &&
        activeParts.some(part => part !== null)) {
      throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_HEAD");
    }

    const head = parsed as Head;
    const lastEntity = await this.readEntity(
      eventRowKey(head.revision),
      "package-lifecycle-event"
    );
    if (!lastEntity) throw new Error("PACKAGE_LIFECYCLE_HEAD_EVENT_MISSING");
    const lastEvent = this.parseEvent(lastEntity);
    if (lastEvent.revision !== head.revision ||
        lastEvent.eventSha256 !== head.lastEventSha256 ||
        (lastEvent.operation !== "accept" &&
          (lastEvent.packageId !== head.activePackageId ||
            lastEvent.manifestSchemaVersion !==
              head.activeManifestSchemaVersion ||
            lastEvent.canonicalizationVersion !==
              head.activeCanonicalizationVersion ||
            lastEvent.manifestSha256 !== head.activeManifestSha256))) {
      throw new Error("PACKAGE_LIFECYCLE_HEAD_EVENT_MISMATCH");
    }
    if (lastEvent.operation === "accept" &&
        (lastEvent.previousPackageId !== head.activePackageId ||
          lastEvent.previousManifestSchemaVersion !==
            head.activeManifestSchemaVersion ||
          lastEvent.previousCanonicalizationVersion !==
            head.activeCanonicalizationVersion ||
          lastEvent.previousManifestSha256 !== head.activeManifestSha256)) {
      throw new Error("PACKAGE_LIFECYCLE_HEAD_EVENT_MISMATCH");
    }

    if (head.activeManifestSha256 !== null) {
      if (head.activePackageId === null ||
          head.activeManifestSchemaVersion === null ||
          head.activeCanonicalizationVersion === null) {
        throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_HEAD");
      }
      const activeBinding: PackageBinding = {
        packageId: head.activePackageId,
        manifestSchemaVersion: head.activeManifestSchemaVersion,
        canonicalizationVersion: head.activeCanonicalizationVersion,
        manifestSha256: head.activeManifestSha256
      };
      if (!await this.readAccepted(activeBinding)) {
        throw new Error("ACTIVE_SOURCE_PACKAGE_NOT_ACCEPTED");
      }
    }

    return {
      state: Object.freeze({
        revision: head.revision,
        activePackageId: head.activePackageId,
        activeManifestSchemaVersion: head.activeManifestSchemaVersion,
        activeCanonicalizationVersion: head.activeCanonicalizationVersion,
        activeManifestSha256: head.activeManifestSha256,
        lastEvent
      }),
      head,
      etag: entity.etag
    };
  }

  private async wasPreviouslyActive(
    target: PackageBinding | null,
    state: PackageLifecycleState
  ): Promise<boolean> {
    let active: PackageBinding | null = null;
    let previousEventSha256: string | null = null;
    let targetWasActive = false;
    for (let index = 1; index <= state.revision; index++) {
      const entity = await this.readEntity(
        eventRowKey(index),
        "package-lifecycle-event"
      );
      if (!entity) throw new Error("PACKAGE_LIFECYCLE_HISTORY_INCOMPLETE");
      const event = this.parseEvent(entity);
      if (event.revision !== index ||
          event.previousEventSha256 !== previousEventSha256 ||
          event.previousPackageId !== (active?.packageId ?? null) ||
          event.previousManifestSchemaVersion !==
            (active?.manifestSchemaVersion ?? null) ||
          event.previousCanonicalizationVersion !==
            (active?.canonicalizationVersion ?? null) ||
          event.previousManifestSha256 !== (active?.manifestSha256 ?? null)) {
        throw new Error("PACKAGE_LIFECYCLE_HISTORY_INVALID");
      }

      const eventBinding: PackageBinding = {
        packageId: event.packageId,
        manifestSchemaVersion: event.manifestSchemaVersion,
        canonicalizationVersion: event.canonicalizationVersion,
        manifestSha256: event.manifestSha256
      };
      const accepted = await this.readAccepted(eventBinding);
      if (!accepted ||
          (event.operation === "accept"
            ? accepted.acceptanceRevision !== event.revision
            : accepted.acceptanceRevision >= event.revision)) {
        throw new Error("PACKAGE_LIFECYCLE_HISTORY_INVALID");
      }
      if (event.operation !== "accept") {
        active = eventBinding;
        if (target &&
            eventBinding.manifestSha256 === target.manifestSha256 &&
            eventBinding.packageId === target.packageId &&
            eventBinding.manifestSchemaVersion ===
              target.manifestSchemaVersion &&
            eventBinding.canonicalizationVersion ===
              target.canonicalizationVersion) {
          targetWasActive = true;
        }
      }
      previousEventSha256 = event.eventSha256;
    }
    if ((active?.packageId ?? null) !== state.activePackageId ||
        (active?.manifestSchemaVersion ?? null) !==
          state.activeManifestSchemaVersion ||
        (active?.canonicalizationVersion ?? null) !==
          state.activeCanonicalizationVersion ||
        (active?.manifestSha256 ?? null) !== state.activeManifestSha256) {
      throw new Error("PACKAGE_LIFECYCLE_HISTORY_INVALID");
    }
    return targetWasActive;
  }

  private async write(
    actions: TransactionAction[],
    expected: PackageLifecycleEvent,
    accepted: AcceptedSourcePackage | null
  ): Promise<PackageLifecycleEvent> {
    try {
      await this.table.submitTransaction(actions);
    } catch {
      // Reconcile below; uncertain outcomes are never retried automatically.
    }

    const confirmed = await this.loadState();
    const event = confirmed.state.lastEvent;
    if (!event || JSON.stringify(event) !== JSON.stringify(expected)) {
      throw new Error("PACKAGE_LIFECYCLE_WRITE_UNCONFIRMED_OR_CONFLICT");
    }
    if (accepted) {
      const binding: PackageBinding = {
        packageId: accepted.packageId,
        manifestSchemaVersion: accepted.manifestSchemaVersion,
        canonicalizationVersion: accepted.canonicalizationVersion,
        manifestSha256: accepted.manifestSha256
      };
      const confirmedAccepted = await this.readAccepted(binding);
      if (!confirmedAccepted ||
          JSON.stringify(confirmedAccepted) !== JSON.stringify(accepted)) {
        throw new Error("PACKAGE_ACCEPTANCE_WRITE_UNCONFIRMED");
      }
    }
    return event;
  }

  async inspect(): Promise<PackageLifecycleState> {
    return (await this.loadState()).state;
  }

  async getActiveAcceptedPackage(): Promise<AcceptedSourcePackage | null> {
    const state = (await this.loadState()).state;
    let binding: PackageBinding | null = null;
    if (state.activeManifestSha256 !== null) {
      if (state.activePackageId === null ||
          state.activeManifestSchemaVersion === null ||
          state.activeCanonicalizationVersion === null) {
        throw new Error("INVALID_STORED_PACKAGE_LIFECYCLE_HEAD");
      }
      binding = {
        packageId: state.activePackageId,
        manifestSchemaVersion: state.activeManifestSchemaVersion,
        canonicalizationVersion: state.activeCanonicalizationVersion,
        manifestSha256: state.activeManifestSha256
      };
    }
    const wasActive = await this.wasPreviouslyActive(binding, state);
    if (binding === null) return null;
    if (!wasActive) throw new Error("PACKAGE_LIFECYCLE_HISTORY_INVALID");
    const accepted = await this.readAccepted(binding);
    if (!accepted) throw new Error("ACTIVE_SOURCE_PACKAGE_NOT_ACCEPTED");
    return accepted;
  }

  async accept(
    bindingInput: SourceManifestBinding,
    candidateReferencesInput: readonly CandidateSnapshotReference[],
    actor: PackageLifecycleActor,
    expectedRevision: number,
    occurredAtUtc: string
  ): Promise<AcceptedSourcePackage> {
    if (!actor.active || actor.role !== "pastor" ||
        !validStaffId(actor.verifiedStaffId) ||
        !validRevision(expectedRevision + 1) ||
        !validTimestamp(occurredAtUtc)) {
      throw new Error("INVALID_PACKAGE_ACCEPTANCE");
    }
    const binding = approvedBindingFrom(bindingInput);
    const candidateReferences = parseCandidateSnapshotReferences(
      candidateReferencesInput
    );
    if (
      binding.manifestSchemaVersion !== 1) {
      throw new Error("SOURCE_MANIFEST_NOT_APPROVED");
    }
    const existing = await this.readAccepted(binding);
    if (existing) {
      if (JSON.stringify(existing.candidateReferences) !==
          JSON.stringify(candidateReferences)) {
        throw new Error("PACKAGE_ACCEPTANCE_REFERENCE_CONFLICT");
      }
      return existing;
    }

    const loaded = await this.loadState();
    if (loaded.state.revision !== expectedRevision) {
      throw new Error("PACKAGE_LIFECYCLE_REVISION_CONFLICT");
    }
    const revision = expectedRevision + 1;
    const record = acceptedRecord(
      binding,
      candidateReferences,
      revision,
      actor.verifiedStaffId,
      occurredAtUtc
    );
    const event = createEvent({
      recordType: "package-lifecycle-event",
      schemaVersion: RECORD_SCHEMA_VERSION,
      revision,
      operation: "accept",
      ...binding,
      candidateReferences,
      previousPackageId: loaded.state.activePackageId,
      previousManifestSchemaVersion:
        loaded.state.activeManifestSchemaVersion,
      previousCanonicalizationVersion:
        loaded.state.activeCanonicalizationVersion,
      previousManifestSha256: loaded.state.activeManifestSha256,
      actorStaffId: actor.verifiedStaffId,
      actorRole: "pastor",
      occurredAtUtc,
      previousEventSha256: loaded.state.lastEvent?.eventSha256 ?? null
    });
    const nextHead: Head = Object.freeze({
      recordType: "package-lifecycle-head",
      schemaVersion: RECORD_SCHEMA_VERSION,
      revision,
      activePackageId: loaded.state.activePackageId,
      activeManifestSchemaVersion:
        loaded.state.activeManifestSchemaVersion,
      activeCanonicalizationVersion:
        loaded.state.activeCanonicalizationVersion,
      activeManifestSha256: loaded.state.activeManifestSha256,
      lastEventSha256: event.eventSha256
    });
    const actions: TransactionAction[] = [
      ["create", recordEntity(
        acceptedRowKey(binding.manifestSha256),
        "accepted-source-package",
        record
      )],
      ["create", recordEntity(eventRowKey(revision), "package-lifecycle-event", event)],
      loaded.etag === null
        ? ["create", recordEntity(HEAD_ROW_KEY, "package-lifecycle-head", nextHead)]
        : ["update", recordEntity(HEAD_ROW_KEY, "package-lifecycle-head", nextHead),
          "Replace", { etag: loaded.etag }]
    ];
    await this.write(actions, event, record);
    return record;
  }

  async select(
    bindingInput: SourceManifestBinding,
    actor: PackageLifecycleActor,
    expectedRevision: number,
    occurredAtUtc: string,
    operation: "select" | "rollback" = "select"
  ): Promise<PackageLifecycleState> {
    if (!actor.active || actor.role !== "pastor" ||
        !validStaffId(actor.verifiedStaffId) ||
        !validRevision(expectedRevision + 1) ||
        !validTimestamp(occurredAtUtc) ||
        (operation !== "select" && operation !== "rollback")) {
      throw new Error("INVALID_PACKAGE_SELECTION");
    }
    const binding = bindingFrom({
      packageId: bindingInput.packageId,
      manifestSchemaVersion: bindingInput.manifestSchemaVersion,
      canonicalizationVersion: bindingInput.canonicalizationVersion,
      manifestSha256: bindingInput.sha256
    });
    if (!await this.readAccepted(binding)) {
      throw new Error("PACKAGE_VERSION_NOT_ACCEPTED");
    }

    const loaded = await this.loadState();
    if (loaded.state.revision !== expectedRevision) {
      throw new Error("PACKAGE_LIFECYCLE_REVISION_CONFLICT");
    }
    if (loaded.state.activeManifestSha256 === binding.manifestSha256) {
      throw new Error("PACKAGE_VERSION_ALREADY_ACTIVE");
    }
    if (operation === "rollback" &&
        loaded.state.activeManifestSha256 === null) {
      throw new Error("PACKAGE_ROLLBACK_NOT_AVAILABLE");
    }
    if (operation === "rollback" &&
        !await this.wasPreviouslyActive(binding, loaded.state)) {
      throw new Error("PACKAGE_ROLLBACK_TARGET_NOT_PREVIOUSLY_ACTIVE");
    }

    const revision = expectedRevision + 1;
    const event = createEvent({
      recordType: "package-lifecycle-event",
      schemaVersion: RECORD_SCHEMA_VERSION,
      revision,
      operation,
      ...binding,
      candidateReferences: NO_CANDIDATE_REFERENCES,
      previousPackageId: loaded.state.activePackageId,
      previousManifestSchemaVersion:
        loaded.state.activeManifestSchemaVersion,
      previousCanonicalizationVersion:
        loaded.state.activeCanonicalizationVersion,
      previousManifestSha256: loaded.state.activeManifestSha256,
      actorStaffId: actor.verifiedStaffId,
      actorRole: "pastor",
      occurredAtUtc,
      previousEventSha256: loaded.state.lastEvent?.eventSha256 ?? null
    });
    const nextHead: Head = Object.freeze({
      recordType: "package-lifecycle-head",
      schemaVersion: RECORD_SCHEMA_VERSION,
      revision,
      activePackageId: binding.packageId,
      activeManifestSchemaVersion: binding.manifestSchemaVersion,
      activeCanonicalizationVersion: binding.canonicalizationVersion,
      activeManifestSha256: binding.manifestSha256,
      lastEventSha256: event.eventSha256
    });
    const actions: TransactionAction[] = [
      ["create", recordEntity(eventRowKey(revision), "package-lifecycle-event", event)],
      ["update", recordEntity(HEAD_ROW_KEY, "package-lifecycle-head", nextHead),
        "Replace", { etag: loaded.etag ?? "" }]
    ];
    await this.write(actions, event, null);
    return (await this.loadState()).state;
  }
}
