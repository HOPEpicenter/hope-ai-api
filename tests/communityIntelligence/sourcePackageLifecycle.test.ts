import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { TransactionAction } from "@azure/data-tables";
import type { MinistryAuthorizationContextV1 } from "../../src/contracts/ministryAuthorizationPolicy.v1";
import {
  APPROVED_ACS_ARCHIVES,
  APPROVED_ACS_CANONICALIZATION_VERSION,
  APPROVED_ACS_CANONICAL_MANIFEST_SHA256,
  APPROVED_ACS_PACKAGE_ID
} from "../../src/domain/communityIntelligence/acsApprovedPackage";
import {
  ACS_RELEASE,
  GEOGRAPHIES
} from "../../src/domain/communityIntelligence/geography";
import {
  createGeographicSnapshotCandidate,
  INDICATOR_DEFINITIONS
} from "../../src/domain/communityIntelligence/contracts";
import {
  type CandidateSnapshotReference,
  type SourceManifestBinding
} from "../../src/domain/communityIntelligence/sourceManifestDigest";
import type { GeographicSnapshotCandidate } from "../../src/domain/communityIntelligence/contracts";
import {
  CommunityIntelligencePackageLifecycleRepository,
  type PackageLifecycleTable
} from "../../src/repositories/communityIntelligencePackageLifecycleRepository";
import { createSourcePackageLifecycleService } from "../../src/services/communityIntelligence/sourcePackageLifecycle";

type TestEntity = {
  partitionKey: string;
  rowKey: string;
  schemaVersion: number;
  recordType: string;
  recordJson: string;
  etag: string;
};

type TestAction = [
  operation: "create" | "update",
  entity: Omit<TestEntity, "etag">,
  updateMode?: "Replace",
  options?: { etag?: string }
];

class FakeTable {
  private readonly rows = new Map<string, TestEntity>();
  private version = 0;
  submits = 0;
  mode: "normal" | "lost_ack" | "ack_without_write" = "normal";
  transactionViolations: string[] = [];
  transactionShapes: string[][] = [];

  async getEntity(partitionKey: string, rowKey: string): Promise<TestEntity> {
    const stored = this.rows.get(`${partitionKey}\u0000${rowKey}`);
    if (!stored) throw { statusCode: 404, code: "EntityNotFound" };
    return structuredClone(stored);
  }

  async submitTransaction(actions: TransactionAction[]): Promise<unknown[]> {
    this.submits++;
    const testActions = actions as unknown as TestAction[];
    this.transactionShapes.push(testActions.map(
      ([operation, entity]) => `${operation}:${entity.rowKey}`
    ));
    if (new Set(testActions.map(action => action[1].partitionKey)).size !== 1) {
      this.transactionViolations.push("mixed partition");
      throw new Error("TEST_TRANSACTION_PARTITION_VIOLATION");
    }

    const next = new Map(this.rows);
    for (const [operation, entity, updateMode, options] of testActions) {
      const key = `${entity.partitionKey}\u0000${entity.rowKey}`;
      const current = next.get(key);
      if (operation === "create") {
        if (current) throw { statusCode: 409, code: "EntityAlreadyExists" };
      } else if (updateMode !== "Replace" || !options?.etag ||
          options.etag === "*" || current?.etag !== options.etag) {
        throw { statusCode: 412, code: "UpdateConditionNotSatisfied" };
      }
      next.set(key, {
        ...structuredClone(entity),
        etag: `test-etag-${++this.version}`
      });
    }

    if (this.mode !== "ack_without_write") {
      this.rows.clear();
      for (const [key, value] of next) this.rows.set(key, value);
    }
    if (this.mode === "lost_ack") throw new Error("TEST_LOST_ACK");
    return [];
  }

  storedRows(): readonly TestEntity[] {
    return [...this.rows.values()];
  }

  seed(
    rowKey: string,
    recordType: string,
    value: unknown,
    partitionKey = "community-intelligence-package-lifecycle-v1"
  ): void {
    this.rows.set(`${partitionKey}\u0000${rowKey}`, {
      partitionKey,
      rowKey,
      schemaVersion: 1,
      recordType,
      recordJson: JSON.stringify(value),
      etag: `seed-etag-${++this.version}`
    });
  }
}

const actor: MinistryAuthorizationContextV1 = {
  verifiedStaffId: "staff-test-pastor",
  role: "pastor",
  active: true,
  ledMinistryAreaIds: [],
  assignedVisitorIds: []
};

const binding: SourceManifestBinding = {
  packageId: APPROVED_ACS_PACKAGE_ID,
  manifestSchemaVersion: 1,
  canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
  sha256: APPROVED_ACS_CANONICAL_MANIFEST_SHA256
};

function candidateSnapshots(): readonly GeographicSnapshotCandidate[] {
  const manifest = {
    schemaVersion: 1,
    packageId: APPROVED_ACS_PACKAGE_ID,
    evidenceKind: "acs_archive_candidate",
    ...ACS_RELEASE,
    retrievedDate: "2026-12-17",
    expectedGeoIds: GEOGRAPHIES.map(geography => geography.geoId),
    archives: APPROVED_ACS_ARCHIVES
  };
  return GEOGRAPHIES.map(geography =>
    createGeographicSnapshotCandidate(manifest, {
      geoId: geography.geoId,
      indicators: INDICATOR_DEFINITIONS.map(definition => ({
        id: definition.id,
        status: "unavailable",
        estimate: null,
        countMoe: null,
        share: null,
        reason: "Synthetic lifecycle test fixture"
      }))
    })
  );
}

const snapshots = candidateSnapshots();
const candidateReferences: readonly CandidateSnapshotReference[] =
  Object.freeze(snapshots.map(candidate => Object.freeze({
    geoId: candidate.geography.geoId,
    snapshotKey: candidate.snapshotKey
  })));

function command(
  operation: "accept" | "select" | "rollback",
  expectedRevision: number,
  packageBinding: SourceManifestBinding = binding
) {
  return {
    operation,
    expectedRevision,
    packageId: packageBinding.packageId,
    manifestSchemaVersion: packageBinding.manifestSchemaVersion,
    canonicalizationVersion: packageBinding.canonicalizationVersion,
    manifestSha256: packageBinding.sha256,
    ...(operation === "accept" ? { candidateReferences } : {})
  };
}

function setup(
  mode: FakeTable["mode"] = "normal",
  candidateOverrides: readonly GeographicSnapshotCandidate[] = snapshots
) {
  const table = new FakeTable();
  table.mode = mode;
  const repository = new CommunityIntelligencePackageLifecycleRepository(
    table as unknown as PackageLifecycleTable
  );
  const byKey = new Map(candidateOverrides.map(candidate => [
    candidate.snapshotKey,
    candidate
  ]));
  const candidates = {
    async get(snapshotKey: string) {
      return byKey.get(snapshotKey) ?? null;
    }
  };
  const service = createSourcePackageLifecycleService(repository, {
    designatedSeniorPastorStaffId: "staff-test-pastor"
  }, candidates, () => new Date("2026-12-18T12:00:00.000Z"));
  return { table, repository, service, candidates };
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function seedPriorPackageHistory(
  table: FakeTable,
  previouslyActive: SourceManifestBinding,
  active: SourceManifestBinding,
  neverActive: SourceManifestBinding
): void {
  let previousEventSha256: string | null = null;
  const bindings = [previouslyActive, active, neverActive];
  for (let index = 0; index < bindings.length; index++) {
    const packageBinding = bindings[index];
    const revision = index + 1;
    const occurredAtUtc = `2026-12-18T12:0${index}:00.000Z`;
    const acceptance = {
      recordType: "accepted-source-package",
      schemaVersion: 1,
      packageId: packageBinding.packageId,
      manifestSchemaVersion: packageBinding.manifestSchemaVersion,
      canonicalizationVersion: packageBinding.canonicalizationVersion,
      manifestSha256: packageBinding.sha256,
      candidateReferences,
      acceptanceRevision: revision,
      acceptedByStaffId: actor.verifiedStaffId,
      acceptedAtUtc: occurredAtUtc
    };
    const eventWithoutHash = {
      recordType: "package-lifecycle-event",
      schemaVersion: 1,
      revision,
      operation: "accept",
      packageId: packageBinding.packageId,
      manifestSchemaVersion: packageBinding.manifestSchemaVersion,
      canonicalizationVersion: packageBinding.canonicalizationVersion,
      manifestSha256: packageBinding.sha256,
      candidateReferences,
      previousPackageId: null,
      previousManifestSchemaVersion: null,
      previousCanonicalizationVersion: null,
      previousManifestSha256: null,
      actorStaffId: actor.verifiedStaffId,
      actorRole: "pastor",
      occurredAtUtc,
      previousEventSha256
    };
    const eventSha256 = hash(eventWithoutHash);
    table.seed(`accepted-${packageBinding.sha256}`,
      "accepted-source-package", acceptance);
    table.seed(`event-${String(revision).padStart(12, "0")}`,
      "package-lifecycle-event", { ...eventWithoutHash, eventSha256 });
    previousEventSha256 = eventSha256;
  }

  let current: SourceManifestBinding | null = null;
  for (const [offset, next] of [previouslyActive, active].entries()) {
    const revision = bindings.length + offset + 1;
    const eventWithoutHash = {
      recordType: "package-lifecycle-event",
      schemaVersion: 1,
      revision,
      operation: "select",
      packageId: next.packageId,
      manifestSchemaVersion: next.manifestSchemaVersion,
      canonicalizationVersion: next.canonicalizationVersion,
      manifestSha256: next.sha256,
      candidateReferences: [],
      previousPackageId: current?.packageId ?? null,
      previousManifestSchemaVersion:
        current?.manifestSchemaVersion ?? null,
      previousCanonicalizationVersion:
        current?.canonicalizationVersion ?? null,
      previousManifestSha256: current?.sha256 ?? null,
      actorStaffId: actor.verifiedStaffId,
      actorRole: "pastor",
      occurredAtUtc: `2026-12-18T12:0${revision}:00.000Z`,
      previousEventSha256
    };
    const eventSha256 = hash(eventWithoutHash);
    table.seed(`event-${String(revision).padStart(12, "0")}`,
      "package-lifecycle-event", { ...eventWithoutHash, eventSha256 });
    previousEventSha256 = eventSha256;
    current = next;
  }
  if (current === null) throw new Error("HISTORY_ACTIVE_BINDING_MISSING");
  const selectedRevision = bindings.length + 2;
  const selectedEventSha256 = previousEventSha256;
  table.seed("head", "package-lifecycle-head", {
    recordType: "package-lifecycle-head",
    schemaVersion: 1,
    revision: selectedRevision,
    activePackageId: current.packageId,
    activeManifestSchemaVersion: current.manifestSchemaVersion,
    activeCanonicalizationVersion: current.canonicalizationVersion,
    activeManifestSha256: current.sha256,
    lastEventSha256: selectedEventSha256
  });
}

async function main() {
  await assert.rejects(
    setup().service.execute({
      ...command("accept", 0),
      simulatedReviewReference: "synthetic-review-test"
    }, actor),
    /INVALID_PACKAGE_LIFECYCLE_COMMAND/
  );
  await assert.rejects(
    setup().service.execute({
      ...command("accept", 0),
      evidenceKind: "synthetic_fixture"
    }, actor),
    /INVALID_PACKAGE_LIFECYCLE_COMMAND/
  );
  await assert.rejects(
    setup().service.execute(command("accept", 0, {
      ...binding,
      sha256: "0".repeat(64)
    }), actor),
    /INVALID_PACKAGE_LIFECYCLE_COMMAND/
  );
  await assert.rejects(
    setup().service.execute({
      ...command("accept", 0),
      candidateReferences: candidateReferences.slice(0, 2)
    }, actor),
    /INVALID_PACKAGE_CANDIDATE_REFERENCES/
  );

  for (const unauthorized of [
    { ...actor, active: false },
    { ...actor, role: "ministry_leader" as const },
    { ...actor, verifiedStaffId: "staff-another-pastor" }
  ]) {
    await assert.rejects(
      setup().service.execute(command("accept", 0), unauthorized),
      /DESIGNATED_PASTOR_AUTHORIZATION_REQUIRED/
    );
  }
  await assert.rejects(
    createSourcePackageLifecycleService(
      setup().repository,
      { designatedSeniorPastorStaffId: "" },
      setup().candidates
    ).execute(command("accept", 0), actor),
    /DESIGNATED_PASTOR_AUTHORIZATION_REQUIRED/
  );

  const missingSnapshot = setup("normal", snapshots.slice(1));
  await assert.rejects(
    missingSnapshot.service.execute(command("accept", 0), actor),
    /SOURCE_PACKAGE_CANDIDATE_MISSING/
  );
  assert.equal(missingSnapshot.table.submits, 0);

  const wrongPackageCandidate = createGeographicSnapshotCandidate({
    schemaVersion: 1,
    packageId: "different-source-package",
    evidenceKind: "acs_archive_candidate",
    ...ACS_RELEASE,
    retrievedDate: "2026-12-17",
    expectedGeoIds: GEOGRAPHIES.map(geography => geography.geoId),
    archives: APPROVED_ACS_ARCHIVES
  }, {
    geoId: GEOGRAPHIES[0].geoId,
    indicators: INDICATOR_DEFINITIONS.map(definition => ({
      id: definition.id,
      status: "unavailable",
      estimate: null,
      countMoe: null,
      share: null,
      reason: "Synthetic mismatched package fixture"
    }))
  });
  const inconsistentSnapshot = setup("normal", [
    ...snapshots.slice(1),
    wrongPackageCandidate
  ]);
  const inconsistentReferences = candidateReferences.map(reference =>
    reference.geoId === wrongPackageCandidate.geography.geoId
      ? {
          geoId: reference.geoId,
          snapshotKey: wrongPackageCandidate.snapshotKey
        }
      : reference
  );
  await assert.rejects(
    inconsistentSnapshot.service.execute({
      ...command("accept", 0),
      candidateReferences: inconsistentReferences
    }, actor),
    /SOURCE_PACKAGE_CANDIDATE_NOT_APPROVED/
  );
  assert.equal(inconsistentSnapshot.table.submits, 0);

  const { table, repository, service } = setup();
  const accepted = await service.execute(command("accept", 0), actor);
  assert.equal(accepted.operation, "accept");
  if (accepted.operation !== "accept") assert.fail("accept result expected");
  assert.equal(accepted.acceptance.acceptanceRevision, 1);
  assert.equal(accepted.acceptance.acceptedByStaffId, actor.verifiedStaffId);
  assert.deepEqual(accepted.acceptance.candidateReferences, candidateReferences);
  let state = await repository.inspect();
  assert.equal(state.revision, 1);
  assert.equal(state.activeManifestSha256, null);
  assert.equal(table.submits, 1);
  assert.equal(table.transactionViolations.length, 0);
  assert.deepEqual(table.transactionShapes[0], [
    "create:accepted-" + binding.sha256,
    "create:event-000000000001",
    "create:head"
  ]);
  const acceptanceEvent = table.storedRows().find(
    row => row.rowKey === "event-000000000001"
  );
  assert.ok(acceptanceEvent);
  assert.deepEqual(
    JSON.parse(acceptanceEvent.recordJson).candidateReferences,
    candidateReferences
  );

  const repeatedAcceptance = await service.execute(command("accept", 0), actor);
  assert.equal(repeatedAcceptance.operation, "accept");
  if (repeatedAcceptance.operation !== "accept") {
    assert.fail("idempotent acceptance result expected");
  }
  assert.deepEqual(repeatedAcceptance.acceptance, accepted.acceptance);
  assert.equal(table.submits, 1);

  const selected = await service.execute(command("select", 1), actor);
  assert.equal(selected.operation, "select");
  if (selected.operation !== "select") assert.fail("select result expected");
  assert.equal(selected.state.activeManifestSha256, binding.sha256);
  assert.equal(selected.state.revision, 2);
  assert.equal(table.submits, 2);
  assert.deepEqual(table.transactionShapes[1], [
    "create:event-000000000002",
    "update:head"
  ]);

  await assert.rejects(
    service.execute(command("select", 1), actor),
    /PACKAGE_LIFECYCLE_REVISION_CONFLICT/
  );
  assert.equal(table.submits, 2);

  await assert.rejects(
    service.execute(command("select", 2, {
      packageId: "unaccepted-package",
      manifestSchemaVersion: 1,
      canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
      sha256: "1".repeat(64)
    }), actor),
    /PACKAGE_VERSION_NOT_ACCEPTED/
  );

  const oldBinding: SourceManifestBinding = {
    packageId: "acs5-2023-prior",
    manifestSchemaVersion: 1,
    canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
    sha256: "2".repeat(64)
  };
  const historyTable = new FakeTable();
  const newerBinding: SourceManifestBinding = {
    ...oldBinding,
    packageId: "acs5-2024-newer",
    sha256: "3".repeat(64)
  };
  const neverActiveBinding: SourceManifestBinding = {
    ...oldBinding,
    packageId: "acs5-2024-never-active",
    sha256: "4".repeat(64)
  };
  seedPriorPackageHistory(
    historyTable,
    oldBinding,
    newerBinding,
    neverActiveBinding
  );
  const historyRepository = new CommunityIntelligencePackageLifecycleRepository(
    historyTable as unknown as PackageLifecycleTable
  );
  const historyService = createSourcePackageLifecycleService(
    historyRepository,
    { designatedSeniorPastorStaffId: actor.verifiedStaffId },
    setup().candidates
  );
  state = (await historyService.execute(command("rollback", 5, oldBinding), actor)
    .then(result => {
      if (result.operation !== "rollback") {
        throw new Error("rollback result expected");
      }
      return result.state;
    }));
  assert.equal(state.activeManifestSha256, oldBinding.sha256);
  assert.equal(state.lastEvent?.operation, "rollback");
  assert.equal(state.revision, 6);
  assert.equal(historyTable.submits, 1);
  assert.equal(historyTable.transactionViolations.length, 0);

  const neverActiveTable = new FakeTable();
  seedPriorPackageHistory(
    neverActiveTable,
    oldBinding,
    newerBinding,
    neverActiveBinding
  );
  const neverActiveRepository =
    new CommunityIntelligencePackageLifecycleRepository(
      neverActiveTable as unknown as PackageLifecycleTable
    );
  const neverActiveService = createSourcePackageLifecycleService(
    neverActiveRepository,
    { designatedSeniorPastorStaffId: actor.verifiedStaffId },
    setup().candidates
  );
  await assert.rejects(
    neverActiveService.execute(
      command("rollback", 5, neverActiveBinding),
      actor
    ),
    /PACKAGE_ROLLBACK_TARGET_NOT_PREVIOUSLY_ACTIVE/
  );
  assert.equal(neverActiveTable.submits, 0);
  const selectedNeverActive = await neverActiveService.execute(
    command("select", 5, neverActiveBinding),
    actor
  );
  assert.equal(selectedNeverActive.operation, "select");
  if (selectedNeverActive.operation !== "select") {
    assert.fail("normal selection result expected");
  }
  assert.equal(selectedNeverActive.state.activeManifestSha256,
    neverActiveBinding.sha256);

  const lostAck = setup("lost_ack");
  const reconciled = await lostAck.service.execute(command("accept", 0), actor);
  assert.equal(reconciled.operation, "accept");
  assert.equal(lostAck.table.submits, 1);

  const noWrite = setup("ack_without_write");
  await assert.rejects(
    noWrite.service.execute(command("accept", 0), actor),
    /PACKAGE_LIFECYCLE_WRITE_UNCONFIRMED_OR_CONFLICT/
  );
  assert.equal(noWrite.table.submits, 1);

  const immutability = table.storedRows();
  assert.equal(
    immutability.filter(row => row.recordType === "accepted-source-package").length,
    1
  );
  assert.equal(
    immutability.filter(row => row.recordType === "package-lifecycle-event").length,
    2
  );

  console.log("PASS source package lifecycle");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
