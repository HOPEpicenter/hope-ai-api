import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TableClient, type TransactionAction } from "@azure/data-tables";
import type { GeographicSnapshotCandidate } from "../../src/domain/communityIntelligence/contracts";
import { GEOGRAPHIES } from "../../src/domain/communityIntelligence/geography";
import { prepareSyntheticSourcePackage } from "../../src/domain/communityIntelligence/syntheticSourcePackageReview";
import { projectGeographicReadAvailability } from "../../src/domain/communityIntelligence/geographicReadModel";
import { GeographicSnapshotStorageRepository } from "../../src/repositories/geographicSnapshotStorageRepository";
import { SyntheticPackageSelectionRepository, type SyntheticPackageSelectionCommand,
  type SyntheticPackageSelectionTable } from "../../src/repositories/syntheticPackageSelectionRepository";
import { fixture } from "./syntheticPackageSelectionFixtures";

// Same owned loopback emulator and published development account as 01S.
// No cloud credentials, live table names, environment storage lookup or network destinations.
if (process.env.HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT !== "11202") {
  throw new Error("DEDICATED_LOCAL_AZURITE_REQUIRED");
}
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";
const connection = [
  "DefaultEndpointsProtocol=http", "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11202/devstoreaccount1"
].join(";");
const suffix = randomUUID().replace(/-/g, "");
const snapshotsName = "SyntheticGeographicSnapshots" + suffix;
const journalName = "SyntheticPackageJournal" + suffix;
const client = (name: string) => TableClient.fromConnectionString(connection, name, { allowInsecureConnection: true });
const partitionKey = "synthetic-geographic-package-selection-v1";
const headKey = "simulation-head";
const receiptRow = (revision: number) => `simulation-receipt-${revision}`;

function command(snapshots: GeographicSnapshotCandidate[], expectedRevision: number,
    reference: string, rollbackTargetRevision: number | null = null): SyntheticPackageSelectionCommand {
  const bundle = prepareSyntheticSourcePackage(snapshots);
  return { operation: rollbackTargetRevision === null ? "select" : "rollback", expectedRevision,
    targetPackageKey: bundle.packageKey, snapshotKeys: bundle.references.map(r => r.snapshotKey),
    simulatedReviewReference: "synthetic-review-" + reference, rollbackTargetRevision };
}

let cases = 0;
async function check(name: string, fn: () => Promise<void>) {
  console.log("CASE " + name);
  await fn(); cases++; console.log("PASS " + name);
}
async function rowCount(c: TableClient) {
  let count = 0;
  for await (const _ of c.listEntities()) count++;
  return count;
}

// Deterministically interleave a competing transaction just before the older
// SDK client submits its prepared actions. No sleeps or timing-dependent race.
function interleaved(c: TableClient, beforeSubmit: (actions: TransactionAction[]) => Promise<void>) {
  let attempts = 0;
  const violations: unknown[] = [];
  const port = {
    getEntity: c.getEntity.bind(c),
    submitTransaction: async (actions: TransactionAction[]) => {
      attempts++;
      try { await beforeSubmit(actions); }
      catch (error) { violations.push(error); throw error; }
      return c.submitTransaction(actions);
    }
  } as unknown as SyntheticPackageSelectionTable;
  return { port, attempts: () => attempts, violations };
}

async function main() {
  const storage = client(snapshotsName), storage2 = client(snapshotsName);
  const journal = client(journalName), journal2 = client(journalName);
  const snapshots = new GeographicSnapshotStorageRepository(storage);
  const snapshots2 = new GeographicSnapshotStorageRepository(storage2);
  const first = new SyntheticPackageSelectionRepository(journal, snapshots);
  const second = new SyntheticPackageSelectionRepository(journal2, snapshots2);
  const a = GEOGRAPHIES.map(g => fixture(g.geoId));
  const b = [fixture(GEOGRAPHIES[0].geoId, 120), ...a.slice(1)];
  const c = [fixture(GEOGRAPHIES[0].geoId, 140), ...a.slice(1)];
  const all = [...new Map([...a, ...b, ...c].map(s => [s.snapshotKey, s])).values()];
  const a1 = command(a, 0, "a1"), b2 = command(b, 1, "b2");
  const readHead = () => journal.getEntity(partitionKey, headKey);
  const readReceipt = (revision: number) => journal.getEntity(partitionKey, receiptRow(revision));
  let journalCreated = false, storageCreated = false;
  let staleEtag = "";
  try {
    await check("missing journal fails closed; initialized empty journal performs no writes", async () => {
      await assert.rejects(first.inspect(), /SYNTHETIC_SELECTION_READ_UNAVAILABLE/);
      await storage.createTable(); storageCreated = true;
      await journal.createTable(); journalCreated = true;
      assert.equal((await first.inspect()).revision, 0);
      assert.equal((await second.inspect()).simulatedSelection, null);
      assert.equal(await rowCount(journal), 0);
      for (const snapshot of all) assert.equal(await snapshots.createIfAbsent(snapshot), "created");
      assert.equal(await rowCount(storage), 5);
    });
    await check("interleaved hook assertion cannot silently satisfy a conflict test", async () => {
      const failing = interleaved(journal, async () => { assert.fail("synthetic hook assertion"); });
      const contender = new SyntheticPackageSelectionRepository(failing.port, snapshots);
      await assert.rejects(contender.simulate(command(c, 0, "hook-failure")), /WRITE_UNCONFIRMED_OR_CONFLICT/);
      assert.equal(failing.attempts(), 1);
      assert.equal(failing.violations.length, 1);
      assert.ok(failing.violations[0] instanceof assert.AssertionError);
      assert.throws(() => assert.deepEqual(failing.violations, []), assert.AssertionError);
      assert.equal(await rowCount(journal), 0);
    });
    await check("competing initial transactions commit exactly one complete package", async () => {
      const losing = interleaved(journal, async actions => {
        assert.equal(actions[0][0], "create"); assert.equal(actions[1][0], "create");
        await second.simulate(a1);
      });
      const contender = new SyntheticPackageSelectionRepository(losing.port, snapshots);
      await assert.rejects(contender.simulate(command(c, 0, "c1")), /WRITE_UNCONFIRMED_OR_CONFLICT/);
      assert.equal(losing.attempts(), 1);
      assert.deepEqual(losing.violations, []);
      const selected = (await first.inspect()).simulatedSelection!;
      assert.deepEqual(selected.command, a1); assert.equal(selected.revision, 1);
      assert.equal(await rowCount(journal), 2);
      staleEtag = (await readHead()).etag;
      assert.ok(staleEtag); assert.notEqual(staleEtag, "*");
    });
    await check("conditional competing transitions preserve the winner and immutable revision one", async () => {
      const previous = await readReceipt(1);
      const losing = interleaved(journal, async actions => {
        assert.equal(actions[0][0], "update"); assert.equal(actions[0][2], "Replace");
        assert.deepEqual(actions[0][3], { etag: staleEtag });
        await second.simulate(b2);
      });
      await assert.rejects(new SyntheticPackageSelectionRepository(losing.port, snapshots)
        .simulate(command(c, 1, "c2")), /WRITE_UNCONFIRMED_OR_CONFLICT/);
      assert.equal(losing.attempts(), 1);
      assert.deepEqual(losing.violations, []);
      const selected = (await first.inspect()).simulatedSelection!;
      assert.equal(selected.revision, 2); assert.deepEqual(selected.command, b2);
      assert.equal((await readReceipt(1)).recordJson, previous.recordJson);
      assert.equal((await readReceipt(1)).etag, previous.etag);
      assert.notEqual((await readHead()).etag, staleEtag);
      assert.equal(await rowCount(journal), 3);
    });
    await check("genuine stale ETag rejects transaction even when new receipt row is unused", async () => {
      // Failure probe against the randomly generated emulator-only journal.
      const before = await readHead();
      const poisonRow = "synthetic-stale-etag-probe";
      await assert.rejects(journal.submitTransaction([
        ["update", { partitionKey, rowKey: headKey, recordJson: "synthetic-invalid-probe" }, "Merge", { etag: staleEtag }],
        ["create", { partitionKey, rowKey: poisonRow, recordJson: "synthetic-probe" }]
      ]), (error: unknown) => {
        assert.equal((error as { statusCode?: unknown }).statusCode, 412);
        return true;
      });
      assert.equal((await readHead()).recordJson, before.recordJson);
      assert.equal((await readHead()).etag, before.etag);
      assert.equal(await rowCount(journal), 3);
    });
    await check("duplicate receipt aborts entire transaction including otherwise valid head update", async () => {
      const before = await readHead(), prior = await readReceipt(2);
      await assert.rejects(journal.submitTransaction([
        ["update", { partitionKey, rowKey: headKey, recordJson: "synthetic-invalid-probe" }, "Merge", { etag: before.etag }],
        ["create", { partitionKey, rowKey: receiptRow(2), recordJson: "synthetic-duplicate-probe" }]
      ]), (error: unknown) => {
        assert.equal((error as { statusCode?: unknown }).statusCode, 409);
        return true;
      });
      assert.equal((await readHead()).recordJson, before.recordJson);
      assert.equal((await readHead()).etag, before.etag);
      assert.equal((await readReceipt(2)).recordJson, prior.recordJson);
      assert.equal((await readReceipt(2)).etag, prior.etag);
      assert.equal(await rowCount(journal), 3);
      assert.equal((await second.inspect()).revision, 2);
    });
    await check("explicit rollback appends a receipt and preserves both original receipts", async () => {
      const prior1 = await readReceipt(1), prior2 = await readReceipt(2);
      const r2 = (await first.inspect()).simulatedSelection!;
      const rollback = await second.simulate(command(a, 2, "rollback-a", 1));
      assert.equal(rollback.revision, 3);
      assert.equal(rollback.previousReceiptKey, r2.receiptKey);
      assert.equal(rollback.command.targetPackageKey, a1.targetPackageKey);
      assert.deepEqual(rollback.command.snapshotKeys, a1.snapshotKeys);
      assert.equal(rollback.actualAcceptance, "not_authorized");
      assert.equal(rollback.publicationStatus, "not_published");
      assert.equal((await readReceipt(1)).recordJson, prior1.recordJson);
      assert.equal((await readReceipt(1)).etag, prior1.etag);
      assert.equal((await readReceipt(2)).recordJson, prior2.recordJson);
      assert.equal((await readReceipt(2)).etag, prior2.etag);
      assert.deepEqual((await first.inspect()).simulatedSelection, rollback);
      assert.equal(await rowCount(journal), 4);
    });
    await check("historical replay and invalid rollback never submit a transaction", async () => {
      const instrumented = interleaved(journal, async () => { throw new Error("UNEXPECTED_TRANSACTION"); });
      const repo = new SyntheticPackageSelectionRepository(instrumented.port, snapshots);
      const replay = await repo.simulate(a1);
      assert.equal(replay.revision, 1);
      await assert.rejects(repo.simulate(command(c, 3, "unselected-rollback", 1)), /ROLLBACK_TARGET_MISMATCH/);
      await assert.rejects(repo.simulate(command(b, 3, "b2", 2)), /REVIEW_REFERENCE_REUSED/);
      assert.equal(instrumented.attempts(), 0);
      assert.deepEqual(instrumented.violations, []);
      assert.equal((await first.inspect()).revision, 3);
      assert.equal(await rowCount(journal), 4);
    });
    await check("lost acknowledgement after real transaction confirmed by independent readback", async () => {
      let attempts = 0;
      const port = {
        getEntity: journal.getEntity.bind(journal),
        submitTransaction: async (actions: TransactionAction[]) => {
          attempts++;
          await journal.submitTransaction(actions);
          throw new Error("SIMULATED_LOST_TRANSACTION_ACKNOWLEDGEMENT");
        }
      } as unknown as SyntheticPackageSelectionTable;
      const next = command(c, 3, "c4");
      const result = await new SyntheticPackageSelectionRepository(port, snapshots2).simulate(next);
      assert.equal(attempts, 1); assert.equal(result.revision, 4);
      assert.deepEqual(result.command, next);
      assert.deepEqual((await second.inspect()).simulatedSelection, result);
      assert.equal(await rowCount(journal), 5);
    });
    await check("no snapshot mutation or publication; tampered journal fails closed without repair", async () => {
      assert.equal(await rowCount(storage), all.length);
      for (const snapshot of all) assert.deepEqual(await snapshots2.get(snapshot.snapshotKey), snapshot);
      for (const g of GEOGRAPHIES) assert.equal(projectGeographicReadAvailability(g.geoId).snapshot, null);
      const before = await readHead();
      const prior = await readReceipt(1);
      const corrupt = String(prior.recordJson).replace("not_published", "published");
      assert.notEqual(corrupt, prior.recordJson);
      // Deliberate corruption of a randomly named emulator-only test table.
      await journal.updateEntity({ partitionKey, rowKey: receiptRow(1), recordJson: corrupt }, "Merge");
      const instrumented = interleaved(journal, async () => { throw new Error("UNEXPECTED_TRANSACTION"); });
      const repo = new SyntheticPackageSelectionRepository(instrumented.port, snapshots);
      await assert.rejects(repo.inspect(), /INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT/);
      await assert.rejects(repo.simulate(command(a, 4, "rollback-corrupt", 1)), /INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT/);
      assert.equal(instrumented.attempts(), 0);
      assert.deepEqual(instrumented.violations, []);
      assert.equal((await readReceipt(1)).recordJson, corrupt);
      assert.equal((await readHead()).recordJson, before.recordJson);
      assert.equal(await rowCount(journal), 5);
    });
  } finally {
    // Table lifecycle and corruption probes belong only to this local test.
    try { if (journalCreated) await journal.deleteTable(); }
    finally { if (storageCreated) await storage.deleteTable(); }
    if (journalCreated && storageCreated) console.log("HOPE_01U_LOCAL_TEST_TABLE_CLEANUP=PASS");
  }
  console.log("HOPE_01U_AZURITE_TRANSACTION_CASES=" + cases);
  console.log("HOPE_01U_ISOLATED_AZURITE=PASS");
}

main().catch(error => {
  // Diagnostic tokens only; no request headers, credentials or payloads.
  const e = error as { name?: unknown; code?: unknown; statusCode?: unknown; message?: unknown; details?: { errorCode?: unknown } };
  const token = (value: unknown) => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(value) ? value : undefined;
  console.error("HOPE_01U_AZURITE_DIAGNOSTIC=" + JSON.stringify({
    name: token(e?.name), code: token(e?.code), status: typeof e?.statusCode === "number" ? e.statusCode : undefined,
    serviceCode: token(e?.details?.errorCode), message: token(e?.message)
  }));
  process.exitCode = 1;
});
