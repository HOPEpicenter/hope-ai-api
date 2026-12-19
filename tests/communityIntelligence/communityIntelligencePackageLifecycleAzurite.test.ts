import * as assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { TableClient, type TransactionAction } from "@azure/data-tables";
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
import type {
  CandidateSnapshotReference,
  SourceManifestBinding
} from "../../src/domain/communityIntelligence/sourceManifestDigest";
import {
  CommunityIntelligencePackageLifecycleRepository,
  type PackageLifecycleTable
} from "../../src/repositories/communityIntelligencePackageLifecycleRepository";
import { GeographicSnapshotStorageRepository } from "../../src/repositories/geographicSnapshotStorageRepository";
import { createSourcePackageLifecycleService } from "../../src/services/communityIntelligence/sourcePackageLifecycle";

if (process.env.HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT !== "11202") {
  throw new Error("DEDICATED_LOCAL_AZURITE_REQUIRED");
}
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";

const connection = [
  "DefaultEndpointsProtocol=http",
  "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11202/devstoreaccount1"
].join(";");
const suffix = randomUUID().replace(/-/g, "");
const lifecycleName = "CommunityLifecycle" + suffix;
const policyName = "CommunityPolicy" + suffix;
const assertionName = "CommunityAssert" + suffix;
const client = (name: string) => TableClient.fromConnectionString(
  connection,
  name,
  { allowInsecureConnection: true }
);
const PARTITION_KEY = "community-intelligence-package-lifecycle-v1";
const actor: MinistryAuthorizationContextV1 = Object.freeze({
  verifiedStaffId: "staff-test-pastor",
  role: "pastor",
  active: true,
  ledMinistryAreaIds: [],
  assignedVisitorIds: []
});
const binding: SourceManifestBinding = Object.freeze({
  packageId: APPROVED_ACS_PACKAGE_ID,
  manifestSchemaVersion: 1,
  canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
  sha256: APPROVED_ACS_CANONICAL_MANIFEST_SHA256
});

function createApprovedCandidateSnapshots() {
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
        reason: "Synthetic Azurite lifecycle fixture"
      }))
    })
  );
}

const snapshots = createApprovedCandidateSnapshots();
const candidateReferences: readonly CandidateSnapshotReference[] =
  Object.freeze(snapshots.map(snapshot => Object.freeze({
    geoId: snapshot.geography.geoId,
    snapshotKey: snapshot.snapshotKey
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

function service(
  table: PackageLifecycleTable,
  candidateTable: TableClient
) {
  return createSourcePackageLifecycleService(
    new CommunityIntelligencePackageLifecycleRepository(table),
    { designatedSeniorPastorStaffId: actor.verifiedStaffId },
    new GeographicSnapshotStorageRepository(candidateTable),
    () => new Date("2026-12-18T19:00:00.000Z")
  );
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function requiredEtag(value: string | undefined): string {
  if (typeof value !== "string" || value.length === 0 || value === "*") {
    throw new Error("TEST_ETAG_MISSING");
  }
  return value;
}

type HistoricalBinding = Readonly<{
  packageId: string;
  manifestSchemaVersion: number;
  canonicalizationVersion: string;
  sha256: string;
}>;

async function seedHistory(
  table: TableClient,
  previouslyActive: HistoricalBinding,
  active: HistoricalBinding,
  neverActive: HistoricalBinding
): Promise<void> {
  let previousEventSha256: string | null = null;
  const bindings = [previouslyActive, active, neverActive];
  for (let index = 0; index < bindings.length; index++) {
    const packageBinding = bindings[index];
    const revision = index + 1;
    const occurredAtUtc = `2026-12-18T18:0${index}:00.000Z`;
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
    const withoutHash = {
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
    const eventSha256 = hash(withoutHash);
    await table.createEntity({
      partitionKey: PARTITION_KEY,
      rowKey: `accepted-${packageBinding.sha256}`,
      schemaVersion: 1,
      recordType: "accepted-source-package",
      recordJson: JSON.stringify(acceptance)
    });
    await table.createEntity({
      partitionKey: PARTITION_KEY,
      rowKey: `event-${String(revision).padStart(12, "0")}`,
      schemaVersion: 1,
      recordType: "package-lifecycle-event",
      recordJson: JSON.stringify({ ...withoutHash, eventSha256 })
    });
    previousEventSha256 = eventSha256;
  }

  let current: HistoricalBinding | null = null;
  for (const [offset, next] of [previouslyActive, active].entries()) {
    const revision = bindings.length + offset + 1;
    const withoutHash = {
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
      occurredAtUtc: `2026-12-18T18:0${revision}:00.000Z`,
      previousEventSha256
    };
    const eventSha256 = hash(withoutHash);
    await table.createEntity({
      partitionKey: PARTITION_KEY,
      rowKey: `event-${String(revision).padStart(12, "0")}`,
      schemaVersion: 1,
      recordType: "package-lifecycle-event",
      recordJson: JSON.stringify({ ...withoutHash, eventSha256 })
    });
    previousEventSha256 = eventSha256;
    current = next;
  }
  if (current === null) throw new Error("HISTORY_ACTIVE_BINDING_MISSING");
  const revision = bindings.length + 2;
  await table.createEntity({
    partitionKey: PARTITION_KEY,
    rowKey: "head",
    schemaVersion: 1,
    recordType: "package-lifecycle-head",
    recordJson: JSON.stringify({
      recordType: "package-lifecycle-head",
      schemaVersion: 1,
      revision,
      activePackageId: current.packageId,
      activeManifestSchemaVersion: current.manifestSchemaVersion,
      activeCanonicalizationVersion: current.canonicalizationVersion,
      activeManifestSha256: current.sha256,
      lastEventSha256: previousEventSha256
    })
  });
}

async function rowCount(table: TableClient): Promise<number> {
  let count = 0;
  for await (const _ of table.listEntities()) count++;
  return count;
}

let cases = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  console.log("CASE " + name);
  await run();
  cases++;
  console.log("PASS " + name);
}

async function main(): Promise<void> {
  const lifecycleTable = client(lifecycleName);
  const policyTable = client(policyName);
  const assertionTable = client(assertionName);
  let lifecycleCreated = false;
  let policyCreated = false;
  let assertionCreated = false;
  try {
    await lifecycleTable.createTable();
    lifecycleCreated = true;
    await policyTable.createTable();
    policyCreated = true;
    await assertionTable.createTable();
    assertionCreated = true;

    const candidateRepository =
      new GeographicSnapshotStorageRepository(lifecycleTable);
    const persistedSnapshots = new Map<string, typeof snapshots[number]>();
    await check("all three canonical geographic snapshots persist before acceptance", async () => {
      for (const snapshot of snapshots) {
        assert.equal(await candidateRepository.createIfAbsent(snapshot), "created");
        persistedSnapshots.set(snapshot.snapshotKey, snapshot);
      }
      assert.equal(await rowCount(lifecycleTable), 3);
      for (const reference of candidateReferences) {
        assert.deepEqual(
          await candidateRepository.get(reference.snapshotKey),
          persistedSnapshots.get(reference.snapshotKey)
        );
      }
    });

    let acceptanceSubmits = 0;
    const uncertainPort = {
      getEntity: lifecycleTable.getEntity.bind(lifecycleTable),
      submitTransaction: async (actions: TransactionAction[]) => {
        acceptanceSubmits++;
        await lifecycleTable.submitTransaction(actions);
        throw new Error("SIMULATED_LOST_TRANSACTION_ACKNOWLEDGEMENT");
      }
    } as unknown as PackageLifecycleTable;
    const lifecycle = service(uncertainPort, lifecycleTable);
    const immutableAcceptance: { json: string; etag: string }[] = [];
    await check("atomic digest-bound acceptance reconciles lost acknowledgement once", async () => {
      const accepted = await lifecycle.execute(command("accept", 0), actor);
      assert.equal(accepted.operation, "accept");
      if (accepted.operation !== "accept") assert.fail("accept result expected");
      assert.equal(acceptanceSubmits, 1);
      assert.deepEqual(accepted.acceptance.candidateReferences, candidateReferences);
      assert.equal(accepted.acceptance.manifestSha256, binding.sha256);
      const row = await lifecycleTable.getEntity(
        PARTITION_KEY,
        `accepted-${binding.sha256}`
      );
      if (typeof row.recordJson !== "string") {
        throw new Error("TEST_ACCEPTANCE_RECORD_MISSING");
      }
      immutableAcceptance.push({
        json: row.recordJson,
        etag: requiredEtag(row.etag)
      });
      const event = JSON.parse(String((await lifecycleTable.getEntity(
        PARTITION_KEY,
        "event-000000000001"
      )).recordJson));
      assert.deepEqual(event.candidateReferences, candidateReferences);
      assert.equal(await rowCount(lifecycleTable), 6);
    });

    await check("duplicate acceptance preserves the exact immutable record", async () => {
      const repeated = await lifecycle.execute(command("accept", 0), actor);
      assert.equal(repeated.operation, "accept");
      if (repeated.operation !== "accept") assert.fail("accept result expected");
      assert.deepEqual(repeated.acceptance.candidateReferences, candidateReferences);
      const row = await lifecycleTable.getEntity(
        PARTITION_KEY,
        `accepted-${binding.sha256}`
      );
      assert.deepEqual(
        { json: row.recordJson, etag: row.etag },
        immutableAcceptance[0]
      );
      assert.equal(await rowCount(lifecycleTable), 6);
    });

    await check("synthetic approval reference is rejected without a write", async () => {
      await assert.rejects(
        lifecycle.execute({
          ...command("accept", 1),
          simulatedReviewReference: "synthetic-review-only"
        }, actor),
        /INVALID_PACKAGE_LIFECYCLE_COMMAND/
      );
      assert.equal(acceptanceSubmits, 1);
      assert.equal(await rowCount(lifecycleTable), 6);
    });

    const previouslyActive: HistoricalBinding = {
      packageId: "acs5-2023-prior",
      manifestSchemaVersion: 1,
      canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
      sha256: "2".repeat(64)
    };
    const active: HistoricalBinding = {
      ...previouslyActive,
      packageId: "acs5-2024-active",
      sha256: "3".repeat(64)
    };
    const neverActive: HistoricalBinding = {
      ...previouslyActive,
      packageId: "acs5-2024-never-active",
      sha256: "4".repeat(64)
    };
    await seedHistory(policyTable, previouslyActive, active, neverActive);
    const policyService = service(
      policyTable,
      lifecycleTable
    );
    const acceptedRowsBefore = await Promise.all(
      [previouslyActive, active, neverActive].map(async packageBinding => {
        const row = await policyTable.getEntity(
          PARTITION_KEY,
          `accepted-${packageBinding.sha256}`
        );
        if (typeof row.recordJson !== "string") {
          throw new Error("TEST_ACCEPTANCE_RECORD_MISSING");
        }
        return {
          rowKey: `accepted-${packageBinding.sha256}`,
          recordJson: row.recordJson,
          etag: requiredEtag(row.etag)
        };
      })
    );
    let staleEtag = "";
    await check("never-active rollback is rejected; normal selection and historical rollback succeed", async () => {
      await assert.rejects(
        policyService.execute(
          command("rollback", 5, neverActive),
          actor
        ),
        /PACKAGE_ROLLBACK_TARGET_NOT_PREVIOUSLY_ACTIVE/
      );
      assert.equal(await rowCount(policyTable), 9);

      const oldHead = await policyTable.getEntity(PARTITION_KEY, "head");
      staleEtag = requiredEtag(oldHead.etag);
      const selection = await policyService.execute(
        command("select", 5, neverActive),
        actor
      );
      assert.equal(selection.operation, "select");
      if (selection.operation !== "select") assert.fail("select result expected");
      assert.equal(selection.state.revision, 6);
      const rollback = await policyService.execute(
        command("rollback", 6, previouslyActive),
        actor
      );
      assert.equal(rollback.operation, "rollback");
      if (rollback.operation !== "rollback") assert.fail("rollback result expected");
      assert.equal(rollback.state.revision, 7);
      assert.equal(rollback.state.activeManifestSha256, previouslyActive.sha256);

      for (const expected of acceptedRowsBefore) {
        const actual = await policyTable.getEntity(PARTITION_KEY, expected.rowKey);
        assert.equal(actual.recordJson, expected.recordJson);
        assert.equal(actual.etag, expected.etag);
      }
      assert.equal(await rowCount(policyTable), 11);
    });

    await check("stale ETag aborts the complete transaction", async () => {
      const head = await policyTable.getEntity(PARTITION_KEY, "head");
      assert.notEqual(head.etag, staleEtag);
      const rowsBefore = await rowCount(policyTable);
      await assert.rejects(policyTable.submitTransaction([
        ["update", {
          partitionKey: PARTITION_KEY,
          rowKey: "head",
          schemaVersion: 1,
          recordType: "package-lifecycle-head",
          recordJson: "{}"
        }, "Replace", { etag: staleEtag }],
        ["create", {
          partitionKey: PARTITION_KEY,
          rowKey: "event-000000000008",
          schemaVersion: 1,
          recordType: "package-lifecycle-event",
          recordJson: "{}"
        }]
      ]), (error: unknown) => {
        const statusCode = isRecord(error) ? error.statusCode : undefined;
        assert.equal(statusCode, 412);
        return true;
      });
      assert.equal(await rowCount(policyTable), rowsBefore);
      assert.equal(
        (await policyTable.getEntity(PARTITION_KEY, "head")).recordJson,
        head.recordJson
      );
    });

    await check("uncertain-write reconciliation cannot swallow assertion failures", async () => {
      const assertionFailures: unknown[] = [];
      let attempts = 0;
      const assertionPort = {
        getEntity: assertionTable.getEntity.bind(assertionTable),
        submitTransaction: async (actions: TransactionAction[]) => {
          attempts++;
          try {
            assert.equal(actions.length, 3);
            assert.fail("injected assertion must not disappear during reconciliation");
          } catch (error) {
            assertionFailures.push(error);
            throw error;
          }
        }
      } as unknown as PackageLifecycleTable;
      const assertionService = service(assertionPort, lifecycleTable);
      await assert.rejects(
        assertionService.execute(command("accept", 0), actor),
        /PACKAGE_LIFECYCLE_WRITE_UNCONFIRMED_OR_CONFLICT/
      );
      assert.equal(attempts, 1);
      assert.equal(assertionFailures.length, 1);
      assert.ok(assertionFailures[0] instanceof assert.AssertionError);
      assert.throws(
        () => assert.deepEqual(assertionFailures, []),
        assert.AssertionError
      );
      assert.equal(await rowCount(assertionTable), 0);
    });
  } finally {
    try {
      if (assertionCreated) await assertionTable.deleteTable();
    } finally {
      try {
        if (policyCreated) await policyTable.deleteTable();
      } finally {
        if (lifecycleCreated) await lifecycleTable.deleteTable();
      }
    }
  }
  console.log("HOPE_01X2B_AZURITE_LIFECYCLE_CASES=" + cases);
  console.log("HOPE_01X2B_AZURITE_TABLE_CLEANUP=PASS");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

main().catch(error => {
  const value = isRecord(error) ? error : {};
  const safe = (input: unknown) =>
    typeof input === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(input)
      ? input
      : undefined;
  console.error("HOPE_01X2B_AZURITE_DIAGNOSTIC=" + JSON.stringify({
    name: safe(value.name),
    code: safe(value.code),
    status: typeof value.statusCode === "number" ? value.statusCode : undefined,
    serviceCode: isRecord(value.details) ? safe(value.details.errorCode) : undefined
  }));
  process.exitCode = 1;
});
