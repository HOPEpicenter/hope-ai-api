import * as assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { TableClient, type TransactionAction } from "@azure/data-tables";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTVerifyGetKey } from "jose";
import type { CanonicalStaffIdentity } from "../../src/domain/staff/projectStaffDirectory";
import type { MinistryAuthorizationContextV1 } from "../../src/contracts/ministryAuthorizationPolicy.v1";
import {
  APPROVED_ACS_ARCHIVES,
  APPROVED_ACS_CANONICALIZATION_VERSION,
  APPROVED_ACS_CANONICAL_MANIFEST_SHA256,
  APPROVED_ACS_PACKAGE_ID
} from "../../src/domain/communityIntelligence/acsApprovedPackage";
import {
  createGeographicSnapshotCandidate,
  INDICATOR_DEFINITIONS,
  TABLE_IDS
} from "../../src/domain/communityIntelligence/contracts";
import { ACS_RELEASE, GEOGRAPHIES } from "../../src/domain/communityIntelligence/geography";
import type {
  AcceptedSourcePackage,
  PackageLifecycleEvent
} from "../../src/repositories/communityIntelligencePackageLifecycleRepository";
import { CommunityIntelligencePackageLifecycleRepository } from "../../src/repositories/communityIntelligencePackageLifecycleRepository";
import { GeographicSnapshotStorageRepository } from "../../src/repositories/geographicSnapshotStorageRepository";
import {
  GeographicProfileReadError,
  readGeographicProfile
} from "../../src/services/communityIntelligence/readGeographicProfile";
import { createSourcePackageLifecycleService } from "../../src/services/communityIntelligence/sourcePackageLifecycle";
import {
  createGeographicCommunityIntelligenceHttpHandler,
  type GeographicCommunityIntelligenceHttpContext
} from "../../src/functions/_shared/geographicCommunityIntelligenceHttp";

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
const tableName = "CommunityRead" + randomUUID().replace(/-/g, "");
const lifecycleTable = TableClient.fromConnectionString(
  connection,
  tableName,
  { allowInsecureConnection: true }
);
const PARTITION_KEY = "community-intelligence-package-lifecycle-v1";
const tenant = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const objectId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const clientId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const audience = "api://synthetic-community-intelligence-read";
const actor: MinistryAuthorizationContextV1 = Object.freeze({
  verifiedStaffId: "fictional-read-pastor",
  role: "pastor",
  active: true,
  ledMinistryAreaIds: [],
  assignedVisitorIds: []
});
const binding = Object.freeze({
  packageId: APPROVED_ACS_PACKAGE_ID,
  manifestSchemaVersion: 1,
  canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
  sha256: APPROVED_ACS_CANONICAL_MANIFEST_SHA256
});

function candidateSnapshots() {
  const manifest = {
    schemaVersion: 1,
    packageId: APPROVED_ACS_PACKAGE_ID,
    evidenceKind: "acs_archive_candidate",
    ...ACS_RELEASE,
    retrievedDate: "2026-12-17",
    expectedGeoIds: GEOGRAPHIES.map(geography => geography.geoId),
    archives: TABLE_IDS.map(tableId => APPROVED_ACS_ARCHIVES.find(archive => archive.tableId === tableId)!)
  };
  return GEOGRAPHIES.map(geography => createGeographicSnapshotCandidate(manifest, {
    geoId: geography.geoId,
    indicators: INDICATOR_DEFINITIONS.map(definition => ({
      id: definition.id,
      status: "unavailable",
      estimate: null,
      countMoe: null,
      share: null,
      reason: "Synthetic isolated active-read fixture"
    }))
  }));
}

function lifecycleCommand(operation: "accept" | "select", expectedRevision: number, references: AcceptedSourcePackage["candidateReferences"]) {
  return {
    operation,
    expectedRevision,
    packageId: binding.packageId,
    manifestSchemaVersion: binding.manifestSchemaVersion,
    canonicalizationVersion: binding.canonicalizationVersion,
    manifestSha256: binding.sha256,
    ...(operation === "accept" ? { candidateReferences: references } : {})
  };
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

async function seedUnapprovedHistoricalAcceptance(
  table: TableClient,
  current: AcceptedSourcePackage,
  previousEvent: PackageLifecycleEvent
): Promise<Readonly<{ packageId: string; manifestSchemaVersion: number; canonicalizationVersion: string; sha256: string }>> {
  const oldBinding = Object.freeze({
    packageId: "historic-unapproved-fixture",
    manifestSchemaVersion: 1,
    canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
    sha256: "a".repeat(64)
  });
  const occurredAtUtc = "2026-12-18T19:02:00.000Z";
  const record: AcceptedSourcePackage = Object.freeze({
    recordType: "accepted-source-package",
    schemaVersion: 1,
    packageId: oldBinding.packageId,
    manifestSchemaVersion: oldBinding.manifestSchemaVersion,
    canonicalizationVersion: oldBinding.canonicalizationVersion,
    manifestSha256: oldBinding.sha256,
    candidateReferences: current.candidateReferences,
    acceptanceRevision: 3,
    acceptedByStaffId: actor.verifiedStaffId,
    acceptedAtUtc: occurredAtUtc
  });
  const withoutHash: Omit<PackageLifecycleEvent, "eventSha256"> = {
    recordType: "package-lifecycle-event",
    schemaVersion: 1,
    revision: 3,
    operation: "accept",
    packageId: oldBinding.packageId,
    manifestSchemaVersion: oldBinding.manifestSchemaVersion,
    canonicalizationVersion: oldBinding.canonicalizationVersion,
    manifestSha256: oldBinding.sha256,
    candidateReferences: current.candidateReferences,
    previousPackageId: current.packageId,
    previousManifestSchemaVersion: current.manifestSchemaVersion,
    previousCanonicalizationVersion: current.canonicalizationVersion,
    previousManifestSha256: current.manifestSha256,
    actorStaffId: actor.verifiedStaffId,
    actorRole: "pastor",
    occurredAtUtc,
    previousEventSha256: previousEvent.eventSha256
  };
  const event: PackageLifecycleEvent = Object.freeze({
    ...withoutHash,
    eventSha256: hash(withoutHash)
  });
  const headEntity = await table.getEntity(PARTITION_KEY, "head");
  const head = JSON.parse(String(headEntity.recordJson)) as Record<string, unknown>;
  const nextHead = {
    ...head,
    revision: 3,
    lastEventSha256: event.eventSha256
  };
  const actions: TransactionAction[] = [
    ["create", {
      partitionKey: PARTITION_KEY,
      rowKey: `accepted-${oldBinding.sha256}`,
      schemaVersion: 1,
      recordType: "accepted-source-package",
      recordJson: JSON.stringify(record)
    }],
    ["create", {
      partitionKey: PARTITION_KEY,
      rowKey: "event-000000000003",
      schemaVersion: 1,
      recordType: "package-lifecycle-event",
      recordJson: JSON.stringify(event)
    }],
    ["update", {
      partitionKey: PARTITION_KEY,
      rowKey: "head",
      schemaVersion: 1,
      recordType: "package-lifecycle-head",
      recordJson: JSON.stringify(nextHead)
    }, "Replace", { etag: headEntity.etag }]
  ];
  await table.submitTransaction(actions);
  return oldBinding;
}

async function main() {
  if (process.env.HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT !== "11202") {
    throw new Error("ISOLATED_AZURITE_ENVIRONMENT_REQUIRED");
  }
  const snapshots = candidateSnapshots();
  const candidateRepository = new GeographicSnapshotStorageRepository(lifecycleTable);
  const lifecycleRepository = new CommunityIntelligencePackageLifecycleRepository(lifecycleTable);
  const lifecycle = createSourcePackageLifecycleService(
    lifecycleRepository,
    { designatedSeniorPastorStaffId: actor.verifiedStaffId },
    candidateRepository,
    () => new Date("2026-12-18T19:00:00.000Z")
  );
  const references = Object.freeze(snapshots.map(snapshot => Object.freeze({
    geoId: snapshot.geography.geoId,
    snapshotKey: snapshot.snapshotKey
  })));
  const staff: CanonicalStaffIdentity = {
    staffId: actor.verifiedStaffId,
    displayName: "Fictional Pastor",
    roleLabel: "Pastor",
    status: "active",
    createdAt: null,
    updatedAt: null,
    lastEventId: null,
    entraTenantId: tenant,
    entraObjectId: objectId,
    email: null,
    phone: null,
    ministryAreaId: null
  };
  const keys = await generateKeyPair("RS256");
  const jwk = await exportJWK(keys.publicKey);
  jwk.kid = "fictional-active-read-key";
  jwk.alg = "RS256";
  const keySet = createLocalJWKSet({ keys: [jwk] });
  const resolveSigningKey: JWTVerifyGetKey = (header, token) => keySet(header, token);
  const now = Math.floor(Date.now() / 1000);
  const accessToken = await new SignJWT({
    ver: "2.0",
    tid: tenant,
    oid: objectId,
    azp: clientId,
    scp: "staff.access"
  })
    .setProtectedHeader({ alg: "RS256", kid: "fictional-active-read-key" })
    .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
    .setAudience(audience)
    .setIssuedAt(now)
    .setExpirationTime(now + 3600)
    .sign(keys.privateKey);

  let packageReads = 0;
  let snapshotReads = 0;
  const readDependencies = {
    verification: {
      tenantId: tenant,
      audience,
      allowedClientApplicationIds: [clientId],
      requiredPermissions: { scopes: ["staff.access"] }
    },
    authorization: {
      readStaffDirectory: async () => [staff],
      resolveSigningKey
    },
    readActiveAcceptedPackage: async () => {
      packageReads++;
      return lifecycleRepository.getActiveAcceptedPackage();
    },
    readSnapshot: async (snapshotKey: string) => {
      snapshotReads++;
      return candidateRepository.get(snapshotKey);
    }
  };
  const read = (geoId: unknown) =>
    readGeographicProfile({ accessToken, geoId }, readDependencies);
  const expectUnavailable = async (geoId: unknown) =>
    assert.rejects(
      read(geoId),
      (error: unknown) => error instanceof GeographicProfileReadError &&
        error.code === "UNAVAILABLE"
    );
  const readAcrossHeadTransition = async (transition: () => Promise<unknown>) => {
    let signalCaptured!: () => void;
    let releaseHead!: () => void;
    const captured = new Promise<void>(resolve => { signalCaptured = resolve; });
    const released = new Promise<void>(resolve => { releaseHead = resolve; });
    const rows: string[] = [];
    let capturedHead: string | undefined;
    let paused = false;
    const table = new Proxy(lifecycleTable, {
      get(target, property) {
        if (property === "getEntity") {
          return async (...args: Parameters<TableClient["getEntity"]>) => {
            const entity = await target.getEntity(...args);
            rows.push(args[1]);
            if (args[1] === "head" && !paused) {
              paused = true;
              capturedHead = String(entity.recordJson);
              signalCaptured();
              await released;
            }
            return entity;
          };
        }
        return Reflect.get(target, property, target);
      }
    });
    const repository = new CommunityIntelligencePackageLifecycleRepository(table);
    const outcome = readGeographicProfile(
      { accessToken, geoId: GEOGRAPHIES[0].geoId },
      { ...readDependencies, readActiveAcceptedPackage: () => repository.getActiveAcceptedPackage() }
    ).then(
      value => ({ kind: "value" as const, value }),
      error => ({ kind: "error" as const, error })
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        captured,
        outcome.then(() => { throw new Error("READ_FINISHED_BEFORE_HEAD_CAPTURE"); }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("HEAD_CAPTURE_TIMED_OUT")), 30000);
        })
      ]);
      await transition();
    } finally {
      if (timer) clearTimeout(timer);
      releaseHead();
      await outcome;
    }
    return { outcome: await outcome, capturedHead, rows };
  };
  let tableCreated = false;
  try {
    await lifecycleTable.createTable();
    tableCreated = true;

    const empty = await read(GEOGRAPHIES[0].geoId);
    assert.equal(empty.selectionStatus, "unavailable");
    if (empty.selectionStatus === "unavailable") {
      assert.equal(empty.snapshot, null);
      assert.equal(empty.reason, "NO_ACCEPTED_SNAPSHOT");
    }
    assert.equal(snapshotReads, 0);

    for (const snapshot of snapshots) {
      assert.equal(await candidateRepository.createIfAbsent(snapshot), "created");
    }
    const acceptedResult = await lifecycle.execute(
      lifecycleCommand("accept", 0, references),
      actor
    );
    assert.equal(acceptedResult.operation, "accept");
    const unselected = await read(GEOGRAPHIES[0].geoId);
    assert.equal(unselected.selectionStatus, "unavailable");
    if (unselected.selectionStatus === "unavailable") {
      assert.equal(unselected.snapshot, null);
    }
    assert.equal(snapshotReads, 0);

    await lifecycle.execute(
      lifecycleCommand("select", 1, references),
      actor
    );
    for (const snapshot of snapshots) {
      const profile = await read(snapshot.geography.geoId);
      assert.equal(profile.selectionStatus, "available");
      if (profile.selectionStatus !== "available") {
        assert.fail("Selected approved snapshot expected");
      }
      assert.equal(profile.geography.geoId, snapshot.geography.geoId);
      assert.equal(profile.snapshot.snapshotKey, snapshot.snapshotKey);
      assert.equal(profile.snapshot.sourcePackage.manifestSha256, binding.sha256);
      assert.equal(profile.snapshot.availability, "accepted_active");
      assert.equal("publicationStatus" in profile.snapshot, false);
    }

    const accepted = await lifecycleRepository.getActiveAcceptedPackage();
    assert.ok(accepted);
    const acceptedRow = await lifecycleTable.getEntity(PARTITION_KEY, `accepted-${binding.sha256}`);
    const snapshotRows = await Promise.all(snapshots.map(snapshot =>
      lifecycleTable.getEntity("geographic-snapshot-" + snapshot.snapshotKey.slice(7), "candidate")
    ));

    const invalidBindings: Array<{ name: string; value: AcceptedSourcePackage; snapshotReads: number }> = [
      { name: "package ID", value: { ...accepted, packageId: "incorrect-package" }, snapshotReads: 0 },
      { name: "manifest schema version", value: { ...accepted, manifestSchemaVersion: 2 }, snapshotReads: 0 },
      { name: "canonicalization version", value: { ...accepted, canonicalizationVersion: "incorrect-version" }, snapshotReads: 0 },
      {
        name: "missing snapshot reference",
        value: { ...accepted, candidateReferences: [] },
        snapshotReads: 0
      },
      {
        name: "incorrect snapshot reference",
        value: { ...accepted, candidateReferences: [
          { ...references[0], snapshotKey: "sha256:" + "f".repeat(64) },
          ...references.slice(1)
        ] },
        snapshotReads: 1
      },
      {
        name: "mismatched geography and snapshot",
        value: { ...accepted, candidateReferences: [
          { ...references[0], snapshotKey: references[1].snapshotKey },
          ...references.slice(1)
        ] },
        snapshotReads: 1
      },
      {
        name: "unsupported geographic binding",
        value: { ...accepted, candidateReferences: [
          { ...references[0], geoId: "unsupported" as typeof references[number]["geoId"] },
          ...references.slice(1)
        ] },
        snapshotReads: 0
      },
      {
        name: "duplicate geographic binding",
        value: { ...accepted, candidateReferences: [references[0], references[0], references[2]] },
        snapshotReads: 0
      },
      {
        name: "missing geographic binding",
        value: { ...accepted, candidateReferences: references.slice(0, 2) },
        snapshotReads: 0
      }
    ];
    for (const invalid of invalidBindings) {
      const before: number = snapshotReads;
      await assert.rejects(
        readGeographicProfile(
          { accessToken, geoId: GEOGRAPHIES[0].geoId },
          { ...readDependencies, readActiveAcceptedPackage: async () => invalid.value }
        ),
        (error: unknown) => error instanceof GeographicProfileReadError &&
          error.code === "UNAVAILABLE",
        invalid.name
      );
      assert.equal(snapshotReads - before, invalid.snapshotReads, invalid.name);
    }
    console.log("PASS invalid package, snapshot reference and geographic bindings fail closed");

    const httpHandler = createGeographicCommunityIntelligenceHttpHandler({
      feature: "true",
      dependencies: readDependencies
    });
    const server = createServer((request, response) => {
      const match = /^\/community-intelligence\/geographic-profile\/([^/]+)$/.exec(request.url ?? "");
      if (!match) {
        response.writeHead(404).end();
        return;
      }
      const context: GeographicCommunityIntelligenceHttpContext = {};
      void httpHandler(context, {
        method: request.method,
        headers: request.headers,
        rawHeaders: request.rawHeaders,
        params: { geoId: match[1] }
      }).then(() => {
        if (!context.res) {
          response.writeHead(500).end();
          return;
        }
        response.writeHead(context.res.status, context.res.headers);
        response.end(JSON.stringify(context.res.body));
      }, () => response.writeHead(500).end());
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = `http://127.0.0.1:${address.port}/community-intelligence/geographic-profile/${GEOGRAPHIES[0].geoId}`;
      const beforePackages = packageReads;
      const beforeSnapshots = snapshotReads;
      const unauthorized = await fetch(url, { signal: AbortSignal.timeout(10000) });
      assert.equal(unauthorized.status, 401);
      assert.equal(packageReads, beforePackages);
      assert.equal(snapshotReads, beforeSnapshots);

      const otherStaffToken = await new SignJWT({
        ver: "2.0", tid: tenant, oid: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        azp: clientId, scp: "staff.access"
      })
        .setProtectedHeader({ alg: "RS256", kid: "fictional-active-read-key" })
        .setIssuer(`https://login.microsoftonline.com/${tenant}/v2.0`)
        .setAudience(audience)
        .setIssuedAt(now)
        .setExpirationTime(now + 3600)
        .sign(keys.privateKey);
      const forbidden = await fetch(url, {
        headers: { authorization: `Bearer ${otherStaffToken}` },
        signal: AbortSignal.timeout(10000)
      });
      assert.equal(forbidden.status, 403);
      assert.equal(packageReads, beforePackages);
      assert.equal(snapshotReads, beforeSnapshots);

      const authorized = await fetch(url, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10000)
      });
      assert.equal(authorized.status, 200);
      const body = await authorized.json() as {
        ok: boolean;
        profile: { geography: { geoId: string }; snapshot: { snapshotKey: string; sourcePackage: { manifestSha256: string } } };
      };
      assert.equal(body.ok, true);
      assert.equal(body.profile.geography.geoId, GEOGRAPHIES[0].geoId);
      assert.equal(body.profile.snapshot.snapshotKey, snapshots[0].snapshotKey);
      assert.equal(body.profile.snapshot.sourcePackage.manifestSha256, binding.sha256);
      assert.equal(packageReads - beforePackages, 1);
      assert.equal(snapshotReads - beforeSnapshots, 1);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve())
      );
    }
    console.log("PASS isolated loopback HTTP authorization and exact geography");

    const lastEvent = JSON.parse(String((await lifecycleTable.getEntity(
      PARTITION_KEY,
      "event-000000000002"
    )).recordJson)) as PackageLifecycleEvent;
    const oldBinding = await seedUnapprovedHistoricalAcceptance(
      lifecycleTable,
      accepted,
      lastEvent
    );
    const selectionRace = await readAcrossHeadTransition(() => lifecycleRepository.select(
      {
        packageId: oldBinding.packageId,
        manifestSchemaVersion: oldBinding.manifestSchemaVersion,
        canonicalizationVersion: oldBinding.canonicalizationVersion,
        sha256: oldBinding.sha256
      },
      {
        active: true,
        role: "pastor",
        verifiedStaffId: actor.verifiedStaffId
      },
      3,
      "2026-12-18T19:03:00.000Z",
      "select"
    ));
    assert.ok(selectionRace.capturedHead);
    assert.equal(JSON.parse(selectionRace.capturedHead).revision, 3);
    assert.ok(selectionRace.rows.includes("event-000000000003"));
    assert.equal(selectionRace.rows.includes("event-000000000004"), false);
    assert.equal(selectionRace.outcome.kind, "value");
    if (selectionRace.outcome.kind !== "value" ||
        selectionRace.outcome.value.selectionStatus !== "available") {
      assert.fail("Captured approved selection must remain coherent");
    }
    const selectedProfile = selectionRace.outcome.value;
    assert.equal(selectedProfile.geography.geoId, GEOGRAPHIES[0].geoId);
    assert.equal(selectedProfile.snapshot.geography.geoId, GEOGRAPHIES[0].geoId);
    assert.equal(selectedProfile.snapshot.snapshotKey, references[0].snapshotKey);
    assert.equal(selectedProfile.snapshot.sourcePackage.packageId, binding.packageId);
    assert.equal(selectedProfile.snapshot.sourcePackage.manifestSchemaVersion, binding.manifestSchemaVersion);
    assert.equal(selectedProfile.snapshot.sourcePackage.canonicalizationVersion, binding.canonicalizationVersion);
    assert.equal(selectedProfile.snapshot.sourcePackage.manifestSha256, binding.sha256);
    assert.equal(selectedProfile.snapshot.sourcePackage.acceptanceRevision, accepted.acceptanceRevision);
    console.log("PASS captured approved head remains coherent during selection");
    const readsBeforeUnapprovedVersion = snapshotReads;
    await expectUnavailable(GEOGRAPHIES[0].geoId);
    assert.equal(snapshotReads, readsBeforeUnapprovedVersion);

    const rollbackRace = await readAcrossHeadTransition(() => lifecycleRepository.select(
      binding,
      {
        active: true,
        role: "pastor",
        verifiedStaffId: actor.verifiedStaffId
      },
      4,
      "2026-12-18T19:04:00.000Z",
      "rollback"
    ));
    assert.ok(rollbackRace.capturedHead);
    assert.equal(JSON.parse(rollbackRace.capturedHead).revision, 4);
    assert.ok(rollbackRace.rows.includes("event-000000000004"));
    assert.equal(rollbackRace.rows.includes("event-000000000005"), false);
    assert.equal(rollbackRace.outcome.kind, "error");
    if (rollbackRace.outcome.kind !== "error") {
      assert.fail("Captured unapproved selection must fail closed");
    }
    assert.ok(rollbackRace.outcome.error instanceof GeographicProfileReadError);
    assert.equal(rollbackRace.outcome.error.code, "UNAVAILABLE");
    assert.equal(snapshotReads, readsBeforeUnapprovedVersion);
    console.log("PASS captured unapproved head fails closed during rollback");
    const rolledBack = await read(GEOGRAPHIES[0].geoId);
    assert.equal(rolledBack.selectionStatus, "available");
    if (rolledBack.selectionStatus === "available") {
      assert.equal(rolledBack.snapshot.snapshotKey, snapshots[0].snapshotKey);
      assert.equal(rolledBack.snapshot.sourcePackage.packageId, binding.packageId);
      assert.equal(rolledBack.snapshot.sourcePackage.manifestSha256, binding.sha256);
    }

    assert.equal(
      (await lifecycleTable.getEntity(PARTITION_KEY, `accepted-${binding.sha256}`)).recordJson,
      acceptedRow.recordJson
    );
    for (let index = 0; index < snapshots.length; index++) {
      const current = await lifecycleTable.getEntity(
        "geographic-snapshot-" + snapshots[index].snapshotKey.slice(7), "candidate"
      );
      assert.equal(current.recordJson, snapshotRows[index].recordJson);
    }
    console.log("PASS transition history and immutable accepted records");

    const snapshotPartition = "geographic-snapshot-" + snapshots[0].snapshotKey.slice(7);
    await lifecycleTable.deleteEntity(snapshotPartition, "candidate");
    await expectUnavailable(GEOGRAPHIES[0].geoId);
    assert.equal(await candidateRepository.createIfAbsent(snapshots[0]), "created");

    const storedSnapshot = await lifecycleTable.getEntity(
      snapshotPartition,
      "candidate"
    );
    const storedSnapshotJson = String(storedSnapshot.recordJson);
    await lifecycleTable.updateEntity({
      partitionKey: snapshotPartition,
      rowKey: "candidate",
      recordJson: JSON.stringify({ tampered: true })
    }, "Merge");
    await expectUnavailable(GEOGRAPHIES[0].geoId);
    await lifecycleTable.updateEntity({
      partitionKey: snapshotPartition,
      rowKey: "candidate",
      recordJson: storedSnapshotJson
    }, "Merge");

    const firstEvent = await lifecycleTable.getEntity(
      PARTITION_KEY,
      "event-000000000001"
    );
    await lifecycleTable.updateEntity({
      partitionKey: PARTITION_KEY,
      rowKey: "event-000000000001",
      recordJson: JSON.stringify({ tampered: true })
    }, "Merge");
    await expectUnavailable(GEOGRAPHIES[0].geoId);
    await lifecycleTable.updateEntity({
      partitionKey: PARTITION_KEY,
      rowKey: "event-000000000001",
      recordJson: firstEvent.recordJson
    }, "Merge");
  } finally {
    if (tableCreated) await lifecycleTable.deleteTable();
  }

  console.log("PASS isolated active accepted geographic profile reads");
  console.log("HOPE_01Y2B_AZURITE_ACTIVE_READ=PASS");
  console.log("HOPE_01Y2B_AZURITE_TABLE_CLEANUP=PASS");
  console.log(`HOPE_01Y2B_ACTIVE_READS=${packageReads}`);
  console.log(`HOPE_01Y2B_SNAPSHOT_READS=${snapshotReads}`);
}

main().catch(error => {
  const e = error as { name?: unknown; code?: unknown; statusCode?: unknown; message?: unknown; details?: { errorCode?: unknown } };
  const token = (value: unknown) => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(value) ? value : undefined;
  console.error("HOPE_01Y2B_AZURITE_DIAGNOSTIC=" + JSON.stringify({
    name: token(e?.name),
    code: token(e?.code),
    status: typeof e?.statusCode === "number" ? e.statusCode : undefined,
    serviceCode: token(e?.details?.errorCode),
    message: token(e?.message)
  }));
  process.exitCode = 1;
});
