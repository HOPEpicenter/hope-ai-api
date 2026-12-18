import * as assert from "node:assert/strict";
import { inspect } from "node:util";
import type { GeographicSnapshotCandidate } from "../../src/domain/communityIntelligence/contracts";
import { GEOGRAPHIES } from "../../src/domain/communityIntelligence/geography";
import { prepareSyntheticSourcePackage } from "../../src/domain/communityIntelligence/syntheticSourcePackageReview";
import { projectGeographicReadAvailability } from "../../src/domain/communityIntelligence/geographicReadModel";
import { SyntheticPackageSelectionRepository, type SyntheticPackageSelectionTable, type SyntheticPackageSelectionCommand } from "../../src/repositories/syntheticPackageSelectionRepository";
import { fixture } from "./syntheticPackageSelectionFixtures";

type Row = { partitionKey: string; rowKey: string; recordJson: string; etag?: string; [key: string]: unknown };
type Action = [string, Row, string?, { etag?: string }?];
class FakeTable {
  rows = new Map<string, Row>();
  submits = 0;
  mode: "normal" | "lost_ack" | "failed" | "ack_without_write" = "normal";
  readError: unknown = null;
  beforeMissingRead: (() => void | Promise<void>) | null = null;
  lastTransactionError: unknown = null;
  injectedTransactionError: unknown = null;
  transactionViolations: string[] = [];
  private version = 0;
  async getEntity(partitionKey: string, rowKey: string) {
    if (this.readError) throw this.readError;
    if (!this.rows.has(rowKey) && this.beforeMissingRead) {
      const beforeMissingRead = this.beforeMissingRead;
      this.beforeMissingRead = null;
      await beforeMissingRead();
    }
    const row = this.rows.get(rowKey);
    if (!row || row.partitionKey !== partitionKey) throw { statusCode: 404, code: "ResourceNotFound" };
    return structuredClone(row);
  }
  async submitTransaction(actions: Action[]) {
    this.submits++;
    if (actions.length !== 2) this.violation("transaction action count");
    if (new Set(actions.map(a => a[1].partitionKey)).size !== 1) this.violation("transaction partition");
    if (actions[1][0] !== "create") this.violation("transaction receipt action");
    const next = new Map(this.rows);
    for (const [op, row, updateMode, options] of actions) {
      const current = next.get(row.rowKey);
      if (op === "create") {
        if (current) { this.lastTransactionError = { statusCode: 409 }; throw this.lastTransactionError; }
      } else {
        if (op !== "update") this.violation("transaction operation");
        if (updateMode !== "Replace") this.violation("transaction update mode");
        if (!options?.etag) this.violation("transaction missing ETag");
        if (options?.etag === "*") this.violation("transaction wildcard ETag");
        if (!current || current.etag !== options?.etag) {
          this.lastTransactionError = { statusCode: 412 };
          throw this.lastTransactionError;
        }
      }
      next.set(row.rowKey, { ...structuredClone(row), etag: `fictional-etag-${++this.version}` });
    }
    if (this.injectedTransactionError !== null) throw this.injectedTransactionError;
    if (this.mode === "failed") {
      this.lastTransactionError = new Error("Uncertain transaction failure");
      throw this.lastTransactionError;
    }
    if (this.mode !== "ack_without_write") this.rows = next;
    if (this.mode === "lost_ack") {
      this.lastTransactionError = new Error("Lost transaction acknowledgement");
      throw this.lastTransactionError;
    }
    return [];
  }
  private violation(message: string): never {
    this.transactionViolations.push(message);
    harnessViolations.push(message);
    const error = new Error("TEST_HARNESS_ASSERTION_VIOLATION: " + message);
    error.name = "AssertionError";
    (error as Error & { code?: string }).code = "ERR_ASSERTION";
    throw error;
  }
}
const first = GEOGRAPHIES.map(g => fixture(g.geoId));
const second = [fixture(GEOGRAPHIES[0].geoId, 120), ...first.slice(1)];
const third = [fixture(GEOGRAPHIES[0].geoId, 140), ...first.slice(1)];
function command(snapshots: GeographicSnapshotCandidate[], expectedRevision: number, ref = `synthetic-review-${expectedRevision + 1}`, rollbackTargetRevision: number | null = null): SyntheticPackageSelectionCommand {
  const bundle = prepareSyntheticSourcePackage(snapshots);
  return { operation: rollbackTargetRevision === null ? "select" : "rollback", expectedRevision,
    targetPackageKey: bundle.packageKey, snapshotKeys: bundle.references.map(r => r.snapshotKey), simulatedReviewReference: ref, rollbackTargetRevision };
}
function setup() {
  const table = new FakeTable();
  const snapshots = new Map([...first, ...second, ...third].map(s => [s.snapshotKey, s]));
  const repo = () => new SyntheticPackageSelectionRepository(table as unknown as SyntheticPackageSelectionTable,
    { get: async key => snapshots.get(key) ?? null });
  return { table, snapshots, repo };
}
function instrumentedReader(table: FakeTable, snapshots: Map<string, GeographicSnapshotCandidate>) {
  let attempts = 0;
  const port = {
    getEntity: async (partitionKey: string, rowKey: string) => {
      if (rowKey === head) attempts++;
      return table.getEntity(partitionKey, rowKey);
    },
    submitTransaction: table.submitTransaction.bind(table)
  } as unknown as SyntheticPackageSelectionTable;
  return {
    repo: new SyntheticPackageSelectionRepository(port, { get: async key => snapshots.get(key) ?? null }),
    attempts: () => attempts
  };
}
const head = "simulation-head";
const row = (revision: number) => `simulation-receipt-${revision}`;
let cases = 0;
const harnessViolations: string[] = [];
async function check(name: string, fn: () => Promise<void>) {
  const before = harnessViolations.length;
  await fn();
  assert.equal(harnessViolations.length, before, "Test-harness assertion violation recorded");
  cases++;
  console.log("PASS " + name);
}
async function main() {
  await check("empty journal remains empty; missing table fails closed", async () => {
    const {table, repo} = setup(); const r = repo();
    assert.equal((await r.inspect()).revision, 0); assert.equal((await r.inspect()).simulatedSelection, null);
    assert.equal(table.rows.size, 0); assert.equal(table.submits, 0);
    table.readError = {statusCode: 404, code: "TableNotFound"};
    await assert.rejects(r.inspect(), /READ_UNAVAILABLE/); assert.equal(table.submits, 0);
  });
  await check("one atomic package selection, three exact geographies, persistent across instances", async () => {
    const {table, repo} = setup(); const c = command(first, 0);
    const result = await repo().simulate(c);
    assert.equal(result.revision, 1); assert.deepEqual(result.command.snapshotKeys, c.snapshotKeys);
    assert.equal(result.actualAcceptance, "not_authorized"); assert.equal(result.publicationStatus, "not_published");
    assert.ok(Object.isFrozen(result)); assert.ok(Object.isFrozen(result.command.snapshotKeys));
    assert.deepEqual((await repo().inspect()).simulatedSelection, result); assert.equal(table.rows.size, 2);
    for (const g of GEOGRAPHIES) assert.equal(projectGeographicReadAvailability(g.geoId).snapshot, null);
  });
  await check("exact replay is read-only, changed request at old revision rejected", async () => {
    const {table, repo} = setup(); const c = command(first, 0); const r = repo();
    const receipt = await r.simulate(c); await r.simulate(command(second, 1));
    assert.deepEqual(await repo().simulate(c), receipt); assert.equal(table.submits, 2);
    await assert.rejects(r.simulate(command(third, 0)), /REVISION_CONFLICT/);
    assert.equal((await r.inspect()).revision, 2); assert.equal(table.submits, 2);
  });
  await check("competing initial and conditional transitions never mix packages", async () => {
    const {table, repo} = setup();
    const initial = await Promise.allSettled([repo().simulate(command(first, 0)), repo().simulate(command(second, 0))]);
    assert.equal(initial.filter(o => o.status === "fulfilled").length, 1);
    const selected = (await repo().inspect()).simulatedSelection!;
    const alternate = selected.command.targetPackageKey === command(first, 0).targetPackageKey ? second : first;
    const next = await Promise.allSettled([repo().simulate(command(alternate, 1)), repo().simulate(command(third, 1))]);
    assert.equal(next.filter(o => o.status === "fulfilled").length, 1); assert.equal(table.rows.size, 3);
    const final = await repo().inspect(); assert.equal(final.revision, 2);
    assert.ok([command(alternate, 1), command(third, 1)].some(c => c.targetPackageKey === final.simulatedSelection?.command.targetPackageKey));
  });
  await check("rollback appends immutable linked evidence; prior receipt never overwritten", async () => {
    const {table, repo} = setup(); const r = repo();
    const a = await r.simulate(command(first, 0)); const original = structuredClone(table.rows.get(row(1)));
    const b = await r.simulate(command(second, 1)); const before = structuredClone(table.rows.get(row(2)));
    const rollback = await repo().simulate(command(first, 2, "synthetic-review-rollback", 1));
    assert.equal(rollback.revision, 3); assert.equal(rollback.previousReceiptKey, b.receiptKey);
    assert.equal(rollback.command.targetPackageKey, a.command.targetPackageKey);
    assert.notEqual(rollback.receiptKey, a.receiptKey); assert.deepEqual(table.rows.get(row(1)), original);
    assert.deepEqual(table.rows.get(row(2)), before); assert.equal(table.rows.size, 4);
    assert.deepEqual((await repo().inspect()).simulatedSelection, rollback);
  });
  await check("rollback requires an exact previously selected package and new review reference", async () => {
    const {table, repo} = setup(); const r = repo();
    await r.simulate(command(first, 0)); await r.simulate(command(second, 1));
    await assert.rejects(r.simulate(command(first, 2)), /EXPLICIT_ROLLBACK_REQUIRED/);
    await assert.rejects(r.simulate(command(third, 2, "synthetic-review-third", 1)), /ROLLBACK_TARGET_MISMATCH/);
    await assert.rejects(r.simulate(command(first, 2, "synthetic-review-1", 1)), /REVIEW_REFERENCE_REUSED/);
    await assert.rejects(r.simulate(command(second, 2)), /ALREADY_SELECTED/);
    await assert.rejects(r.simulate(command(first, 2, "synthetic-review-future", 3)), /INVALID_SYNTHETIC_PACKAGE_COMMAND/);
    assert.equal(table.submits, 2);
  });
  await check("forged review, incomplete, mixed, reordered and real-claim snapshots fail before writes", async () => {
    const {table, snapshots, repo} = setup(); const r = repo(); const c = command(first, 0);
    await assert.rejects(r.simulate({...c, approved: true}), /INVALID_SYNTHETIC_PACKAGE_COMMAND/);
    await assert.rejects(r.simulate({...c, targetPackageKey: "sha256:" + "f".repeat(64)}), /PACKAGE_MISMATCH/);
    await assert.rejects(r.simulate({...c, snapshotKeys: c.snapshotKeys.slice().reverse()}), /PACKAGE_MISMATCH/);
    const other = fixture(GEOGRAPHIES[2].geoId, 100, "fictional-other"); snapshots.set(other.snapshotKey, other);
    await assert.rejects(r.simulate({...c, snapshotKeys: [...c.snapshotKeys.slice(0,2), other.snapshotKey]}), /MIXED_SYNTHETIC_SOURCE_PACKAGE_PROVENANCE/);
    const realClaim = fixture(GEOGRAPHIES[0].geoId, 100, "fictional-01U-package", "acs_archive_candidate"); snapshots.set(realClaim.snapshotKey, realClaim);
    await assert.rejects(r.simulate({...c, snapshotKeys: [realClaim.snapshotKey, ...c.snapshotKeys.slice(1)]}), /NON_SYNTHETIC_SOURCE_PACKAGE/);
    snapshots.delete(c.snapshotKeys[0]); await assert.rejects(r.simulate(c), /INVALID_GEOGRAPHIC_SNAPSHOT/);
    assert.equal(table.submits, 0);
  });
  await check("lost transaction acknowledgement confirmed only through exact readback", async () => {
    const {table, repo} = setup(); table.mode = "lost_ack";
    assert.equal((await repo().simulate(command(first, 0))).revision, 1); assert.equal(table.submits, 1);
    assert.equal((await repo().inspect()).revision, 1);
    assert.equal((await repo().simulate(command(second, 1))).revision, 2); assert.equal(table.submits, 2);
  });
  await check("failed or falsely acknowledged transaction without receipt never retried", async () => {
    for (const mode of ["failed", "ack_without_write"] as const) {
      const {table, repo} = setup(); table.mode = mode;
      await assert.rejects(repo().simulate(command(first, 0)), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "SYNTHETIC_SELECTION_WRITE_UNCONFIRMED_OR_CONFLICT");
        assert.ok("cause" in error);
        assert.ok(error.cause);
        assert.deepEqual(table.transactionViolations, []);
        return true;
      });
      assert.equal(table.submits, 1); assert.equal(table.rows.size, 0);
      table.mode = "normal"; await repo().simulate(command(first, 0)); table.mode = mode;
      await assert.rejects(repo().simulate(command(second, 1)), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "SYNTHETIC_SELECTION_WRITE_UNCONFIRMED_OR_CONFLICT");
        assert.ok("cause" in error);
        assert.ok(error.cause);
        assert.deepEqual(table.transactionViolations, []);
        return true;
      });
      assert.equal(table.submits, 3); assert.equal((await repo().inspect()).revision, 1);
    }
  });
  await check("unconfirmed transaction exposes only sanitized diagnostic metadata", async () => {
    const {table, repo} = setup();
    const secret = "fabricated-sensitive-value";
    const original = Object.assign(new Error(secret), {
      name: "RestError", statusCode: 409, code: "EntityAlreadyExists",
      request: { headers: { authorization: secret } }, response: { body: secret }
    });
    table.injectedTransactionError = original;
    await assert.rejects(repo().simulate(command(first, 0)), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "SYNTHETIC_SELECTION_WRITE_UNCONFIRMED_OR_CONFLICT");
      assert.ok("cause" in error);
      assert.deepEqual(error.cause, { name: "RestError", statusCode: 409, code: "EntityAlreadyExists" });
      assert.notStrictEqual(error.cause, original);
      assert.equal(inspect(error, { depth: null }).includes(secret), false);
      assert.equal(JSON.stringify({ message: error.message, stack: error.stack, cause: error.cause }).includes(secret), false);
      return true;
    });
    assert.equal(table.submits, 1);
    assert.equal(table.rows.size, 0);
  });
  await check("unrecognized diagnostic fields and malformed status are excluded", async () => {
    const {table, repo} = setup();
    table.injectedTransactionError = { name: "FabricatedSensitiveName", code: "FabricatedSensitiveCode",
      statusCode: 9999, request: { authorization: "fabricated-sensitive-value" } };
    await assert.rejects(repo().simulate(command(first, 0)), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "SYNTHETIC_SELECTION_WRITE_UNCONFIRMED_OR_CONFLICT");
      assert.ok("cause" in error);
      assert.deepEqual(error.cause, {});
      assert.equal(inspect(error, { depth: null }).includes("fabricated-sensitive-value"), false);
      return true;
    });
    assert.equal(table.submits, 1);
    assert.equal(table.rows.size, 0);
  });
  await check("legitimate concurrent advancement retries one journal read and converges", async () => {
    const {table, snapshots, repo} = setup();
    await repo().simulate(command(first, 0));
    const observer = instrumentedReader(table, snapshots);
    table.beforeMissingRead = async () => {
      await repo().simulate(command(second, 1));
    };
    const state = await observer.repo.inspect();
    assert.equal(state.revision, 2);
    assert.equal(state.simulatedSelection?.command.targetPackageKey, command(second, 1).targetPackageKey);
    assert.equal(observer.attempts(), 2);
    assert.equal(table.submits, 2);
    assert.equal(table.transactionViolations.length, 0);
  });
  await check("persistent rewound head stops after two journal attempts without writes", async () => {
    const {table, snapshots, repo} = setup();
    await repo().simulate(command(first, 0));
    const oldHead = structuredClone(table.rows.get(head)!);
    await repo().simulate(command(second, 1));
    table.rows.set(head, oldHead);
    const observer = instrumentedReader(table, snapshots);
    await assert.rejects(observer.repo.inspect(), { message: "SYNTHETIC_SELECTION_HEAD_ADVANCED_OR_REWOUND" });
    assert.equal(observer.attempts(), 2);
    assert.equal(table.submits, 2);
  });
  await check("unrelated journal corruption is not retried or repaired", async () => {
    const {table, snapshots, repo} = setup();
    await repo().simulate(command(first, 0));
    table.rows.get(row(1))!.recordJson = "{";
    const observer = instrumentedReader(table, snapshots);
    await assert.rejects(observer.repo.inspect(), { message: "INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT" });
    assert.equal(observer.attempts(), 1);
    assert.equal(table.submits, 1);
  });
  await check("persistent concurrent-read corruption fails closed after one retry", async () => {
    const {table, repo} = setup();
    await repo().simulate(command(first, 0));
    table.beforeMissingRead = async () => {
      await repo().simulate(command(second, 1));
      table.rows.get(row(2))!.recordJson = "{";
    };
    await assert.rejects(repo().inspect(), /INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT/);
    assert.equal(table.transactionViolations.length, 0);
  });
  await check("genuine stale ETag and duplicate receipt return precise transaction statuses", async () => {
    const {table, repo} = setup();
    await repo().simulate(command(first, 0));
    const stale = table.rows.get(head)!;
    await assert.rejects(table.submitTransaction([
      ["update", { ...stale, recordJson: "stale-probe" }, "Replace", { etag: "fictional-etag-stale" }],
      ["create", { partitionKey: "synthetic-geographic-package-selection-v1", rowKey: "unused-receipt", recordJson: "unused", schemaVersion: 1, recordType: "synthetic-package-receipt" }]
    ]), (error: unknown) => {
      assert.deepEqual(error, { statusCode: 412 });
      return true;
    });
    const duplicate = table.rows.get(row(1))!;
    const headRow = table.rows.get(head)!;
    await assert.rejects(table.submitTransaction([
      ["update", { ...headRow, recordJson: "duplicate-head-probe" }, "Replace", { etag: headRow.etag }],
      ["create", { ...duplicate }]
    ]), (error: unknown) => {
      assert.deepEqual(error, { statusCode: 409 });
      return true;
    });
    assert.deepEqual(table.transactionViolations, []);
  });
  await check("corrupt missing or rewound head and altered receipts fail closed with exact codes", async () => {
    for (const mutation of ["receipt", "missingReceipt", "missingHead", "rewoundHead", "etag", "missingSnapshot", "malformedReceiptJson", "malformedHeadJson", "malformedStoredCommand"] as const) {
      const {table, snapshots, repo} = setup(); await repo().simulate(command(first, 0));
      const originalHead = structuredClone(table.rows.get(head)!); await repo().simulate(command(second, 1));
      if (mutation === "receipt") { const data = table.rows.get(row(1))!; data.recordJson = data.recordJson.replace("not_published", "published"); }
      if (mutation === "missingReceipt") table.rows.delete(row(1));
      if (mutation === "missingHead") table.rows.delete(head);
      if (mutation === "rewoundHead") table.rows.set(head, originalHead);
      if (mutation === "etag") table.rows.get(head)!.etag = "*";
      if (mutation === "missingSnapshot") snapshots.delete(first[0].snapshotKey);
      if (mutation === "malformedReceiptJson") table.rows.get(row(1))!.recordJson = "{";
      if (mutation === "malformedHeadJson") table.rows.get(head)!.recordJson = "{";
      if (mutation === "malformedStoredCommand") {
        const receipt = table.rows.get(row(1))!;
        const value = JSON.parse(receipt.recordJson);
        value.command = { ...value.command, approved: true };
        receipt.recordJson = JSON.stringify(value);
      }
      const expected = {
        receipt: /INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT/,
        missingReceipt: /SYNTHETIC_SELECTION_RECEIPT_MISSING/,
        missingHead: /SYNTHETIC_SELECTION_HEAD_MISSING/,
        rewoundHead: /SYNTHETIC_SELECTION_HEAD_ADVANCED_OR_REWOUND/,
        etag: /INVALID_STORED_SYNTHETIC_SELECTION_HEAD/,
        missingSnapshot: /INVALID_GEOGRAPHIC_SNAPSHOT/,
        malformedReceiptJson: /INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT/,
        malformedHeadJson: /INVALID_STORED_SYNTHETIC_SELECTION_HEAD/,
        malformedStoredCommand: /INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT/
      }[mutation];
      await assert.rejects(repo().inspect(), expected);
      await assert.rejects(repo().simulate(command(third, 2)), expected);
      assert.equal(table.submits, 2);
    }
  });
  await check("malformed stored JSON retains only its sanitized syntax diagnostic", async () => {
    const {table, repo} = setup();
    await repo().simulate(command(first, 0));
    table.rows.get(row(1))!.recordJson = "{";
    await assert.rejects(repo().inspect(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT");
      assert.ok("cause" in error);
      assert.deepEqual(error.cause, { name: "SyntaxError" });
      return true;
    });
    assert.equal(table.submits, 1);
  });
  await check("invalid stored command retains its cause and differs from invalid caller command", async () => {
    const {table, repo} = setup();
    const valid = command(first, 0);
    const invalid = { ...valid, approved: true };
    await assert.rejects(repo().simulate(invalid), { message: "INVALID_SYNTHETIC_PACKAGE_COMMAND" });
    await repo().simulate(valid);
    const stored = table.rows.get(row(1))!;
    const receipt = JSON.parse(stored.recordJson);
    receipt.command = invalid;
    stored.recordJson = JSON.stringify(receipt);
    await assert.rejects(repo().inspect(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "INVALID_STORED_SYNTHETIC_SELECTION_RECEIPT");
      assert.ok("cause" in error);
      assert.deepEqual(error.cause, { name: "Error", code: "INVALID_SYNTHETIC_PACKAGE_COMMAND" });
      return true;
    });
    assert.equal(table.submits, 1);
  });
  console.log("HOPE_01U_DURABLE_PACKAGE_SELECTION_CASES=" + cases);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
