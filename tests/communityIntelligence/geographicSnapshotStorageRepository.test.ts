import * as assert from "node:assert/strict";
import { createGeographicSnapshotCandidate, INDICATOR_DEFINITIONS, TABLE_IDS } from "../../src/domain/communityIntelligence/contracts";
import { ACS_RELEASE, GEOGRAPHIES, type GeographyId } from "../../src/domain/communityIntelligence/geography";
import { GeographicSnapshotStorageRepository, MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES,
  type GeographicSnapshotTable } from "../../src/repositories/geographicSnapshotStorageRepository";

function fixture(geoId: GeographyId = GEOGRAPHIES[0].geoId, population = 100, populationRawMoe = "2",
    evidenceKind: "synthetic_fixture" | "acs_archive_candidate" = "synthetic_fixture") {
  const manifest = {
    schemaVersion: 1, packageId: "synthetic-storage-fixture-01S", evidenceKind,
    ...ACS_RELEASE, retrievedDate: "2026-12-17",
    expectedGeoIds: GEOGRAPHIES.map(geo => geo.geoId),
    archives: TABLE_IDS.map((tableId, index) => ({
      tableId, archiveName: "synthetic-archive-" + tableId + "-2024.zip",
      archiveSha256: String(index + 1).repeat(64), byteLength: 12000,
      members: (["data", "column_metadata", "table_notes"] as const).map((kind, i) => ({
        kind, filename: "ACSDT5Y2024." + tableId + "-" + ["Data.csv", "Column-Metadata.csv", "Table-Notes.txt"][i],
        sha256: (index * 3 + i + 16).toString(16).padStart(64, "0"), byteLength: 12345
      }))
    }))
  };
  const indicators = INDICATOR_DEFINITIONS.map(definition => {
    const denominator = definition.unit === "people" ? population : 80;
    const estimate = definition.id === "population" ? population : 10;
    if (definition.id === "age_65_plus") return {
      id: definition.id, status: "unavailable", estimate: null, countMoe: null, share: null, reason: "Synthetic withheld"
    };
    const raw = definition.id === "population" ? populationRawMoe : "2";
    return {
      id: definition.id, status: "available", estimate, reason: null,
      countMoe: definition.aggregation === "direct"
        ? { kind: "published_numeric", value: 2, raw }
        : { kind: "derived_approximate", value: 2.5, raw: null },
      share: definition.denominatorLine === null ? null : {
        denominator, denominatorMoe: { kind: "published_numeric", value: 2, raw: "2" },
        percent: 100 * estimate / denominator, moePercentagePoints: 20, method: "subset_approximate"
      }
    };
  });
  return createGeographicSnapshotCandidate(manifest, { geoId, indicators });
}

type Row = { partitionKey: string; rowKey: string; recordJson: string; [key: string]: unknown };
const absent = { statusCode: 404, code: "ResourceNotFound" };
const duplicate = { statusCode: 409, details: { errorCode: "EntityAlreadyExists" } };

class FakeTable {
  readonly rows = new Map<string, Row>();
  creates = 0;
  reads = 0;
  createMode: "normal" | "lost_ack" | "failed" | "ack_without_row" = "normal";
  readError: unknown = null;
  private key(partitionKey: string, rowKey: string) { return JSON.stringify([partitionKey, rowKey]); }
  async createEntity(row: Row) {
    this.creates++;
    const key = this.key(row.partitionKey, row.rowKey);
    if (this.rows.has(key)) throw duplicate;
    if (this.createMode === "failed") throw new Error("Uncertain write");
    if (this.createMode !== "ack_without_row") this.rows.set(key, structuredClone(row));
    if (this.createMode === "lost_ack") throw new Error("Lost acknowledgement");
    return {};
  }
  async getEntity(partitionKey: string, rowKey: string) {
    this.reads++;
    if (this.readError) throw this.readError;
    const row = this.rows.get(this.key(partitionKey, rowKey));
    if (!row) throw absent;
    return structuredClone(row);
  }
  repository() { return new GeographicSnapshotStorageRepository(this as unknown as GeographicSnapshotTable); }
  onlyRow() { assert.equal(this.rows.size, 1); return [...this.rows.values()][0]; }
}

let cases = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn(); cases++; console.log("PASS " + name);
}

async function main() {
  await check("canonical candidate round-trip, uncertainty and immutable status preserved", async () => {
    const table = new FakeTable(), repo = table.repository(), candidate = fixture();
    assert.equal(await repo.createIfAbsent(candidate), "created");
    assert.equal(table.creates, 1);
    assert.equal(table.reads, 1);
    const stored = await repo.get(candidate.snapshotKey);
    assert.deepEqual(stored, candidate);
    assert.ok(Object.isFrozen(stored));
    assert.ok(Object.isFrozen(stored!.indicators[1].share!.interval));
    assert.equal(stored!.status, "synthetic_preview");
    assert.equal(stored!.publicationStatus, "not_published");
    assert.equal(stored!.indicators.find(i => i.definition.id === "age_65_plus")!.estimate, null);
    assert.equal(table.creates, 1);
    console.log("HOPE_01S_SYNTHETIC_SNAPSHOT_BYTES=" + Buffer.byteLength(table.onlyRow().recordJson, "utf8"));
  });
  await check("unverified archive-candidate metadata remains unaccepted and unpublished", async () => {
    const table = new FakeTable(), repo = table.repository();
    // Fictional manifest with an archive claim: no source bytes or trust asserted.
    const candidate = fixture(GEOGRAPHIES[0].geoId, 100, "2", "acs_archive_candidate");
    assert.equal(await repo.createIfAbsent(candidate), "created");
    const stored = await repo.get(candidate.snapshotKey);
    assert.equal(stored!.status, "candidate");
    assert.equal(stored!.manifest.status, "candidate");
    assert.equal(stored!.publicationStatus, "not_published");
    assert.deepEqual(stored, candidate);
  });
  await check("duplicate and concurrent identical candidates require matching readback", async () => {
    const table = new FakeTable(), repo = table.repository(), candidate = fixture();
    const outcomes = await Promise.all([repo.createIfAbsent(candidate), repo.createIfAbsent(candidate)]);
    assert.deepEqual(outcomes.sort(), ["created", "exists"]);
    assert.equal(await repo.createIfAbsent(candidate), "exists");
    assert.equal(table.rows.size, 1);
    assert.equal(table.reads, 3);
  });
  await check("content identity and exact geography remain distinct", async () => {
    const table = new FakeTable(), repo = table.repository();
    const city = fixture(), revisedCity = fixture(city.geography.geoId, 120);
    const zcta = fixture(GEOGRAPHIES[2].geoId);
    assert.equal(city.sourceVersionKey, revisedCity.sourceVersionKey);
    assert.notEqual(city.snapshotKey, revisedCity.snapshotKey);
    assert.notEqual(city.snapshotKey, zcta.snapshotKey);
    for (const c of [city, revisedCity, zcta]) assert.equal(await repo.createIfAbsent(c), "created");
    assert.equal(table.rows.size, 3);
    for (const c of [city, revisedCity, zcta]) assert.deepEqual(await repo.get(c.snapshotKey), c);
  });
  await check("invalid input identity, approval, definition or interval never writes", async () => {
    const table = new FakeTable(), repo = table.repository();
    const candidate = fixture();
    for (const altered of [
      { ...candidate, snapshotKey: "sha256:" + "a".repeat(64) },
      { ...candidate, sourceVersionKey: "wrong" },
      { ...candidate, publicationStatus: "published" },
      { ...candidate, status: "accepted" },
      { ...candidate, approvedBy: "synthetic" },
      { ...candidate, indicators: [...candidate.indicators].reverse() },
      { ...candidate, geography: { ...candidate.geography, label: "wrong" } },
      { ...candidate, indicators: candidate.indicators.map(i => i.share
        ? { ...i, share: { ...i.share, interval: { ...i.share.interval, lowerPercent: 0 } } } : i) }
    ]) {
      await assert.rejects(repo.createIfAbsent(altered as typeof candidate), /INVALID_GEOGRAPHIC_SNAPSHOT/);
    }
    assert.equal(table.creates, 0); assert.equal(table.reads, 0);
  });
  await check("missing record does not write; malformed key and unavailable table fail closed", async () => {
    const table = new FakeTable(), repo = table.repository(), candidate = fixture();
    assert.equal(await repo.get(candidate.snapshotKey), null);
    await assert.rejects(repo.get("07601"), /INVALID_GEOGRAPHIC_SNAPSHOT_KEY/);
    table.readError = { statusCode: 404, code: "TableNotFound" };
    await assert.rejects(repo.get(candidate.snapshotKey), /GEOGRAPHIC_SNAPSHOT_READ_UNAVAILABLE/);
    table.readError = { statusCode: 503 };
    await assert.rejects(repo.get(candidate.snapshotKey), /GEOGRAPHIC_SNAPSHOT_READ_UNAVAILABLE/);
    assert.equal(table.creates, 0);
  });
  await check("lost write acknowledgement is confirmed only through readback", async () => {
    const table = new FakeTable(), repo = table.repository(), candidate = fixture();
    table.createMode = "lost_ack";
    assert.equal(await repo.createIfAbsent(candidate), "confirmed_present");
    assert.equal(table.creates, 1); assert.equal(table.reads, 1);
    assert.deepEqual(await repo.get(candidate.snapshotKey), candidate);
  });
  await check("missing readback fails even after acknowledgement; no automatic retry", async () => {
    for (const mode of ["failed", "ack_without_row"] as const) {
      const table = new FakeTable(), repo = table.repository();
      table.createMode = mode;
      await assert.rejects(repo.createIfAbsent(fixture()), /GEOGRAPHIC_SNAPSHOT_CREATE_UNCONFIRMED/);
      assert.equal(table.creates, 1); assert.equal(table.reads, 1);
    }
    const table = new FakeTable(), repo = table.repository();
    table.readError = { statusCode: 503 };
    await assert.rejects(repo.createIfAbsent(fixture()), /GEOGRAPHIC_SNAPSHOT_READ_UNAVAILABLE/);
    assert.equal(table.creates, 1);
  });
  await check("malformed, altered, promoted or noncanonical stored rows rejected without repair", async () => {
    const candidate = fixture();
    for (const change of [
      (row: Row) => { row.schemaVersion = 2; },
      (row: Row) => { row.recordType = "accepted"; },
      (row: Row) => { row.partitionKey = "wrong"; },
      (row: Row) => { row.rowKey = "wrong"; },
      (row: Row) => { row.snapshotKey = "sha256:" + "a".repeat(64); },
      (row: Row) => { row.recordJson = "{"; },
      (row: Row) => { row.recordJson += " "; },
      (row: Row) => { row.recordJson = JSON.stringify({ ...candidate, publicationStatus: "published" }); },
      (row: Row) => { row.recordJson = JSON.stringify(fixture(candidate.geography.geoId, 120)); },
      (row: Row) => { row.recordJson = " ".repeat(MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES + 1); }
    ]) {
      const table = new FakeTable(), repo = table.repository();
      await repo.createIfAbsent(candidate);
      change(table.onlyRow());
      await assert.rejects(repo.get(candidate.snapshotKey), /INVALID_STORED_GEOGRAPHIC_SNAPSHOT/);
      await assert.rejects(repo.createIfAbsent(candidate), /INVALID_STORED_GEOGRAPHIC_SNAPSHOT/);
      assert.equal(table.rows.size, 1);
      assert.equal(table.creates, 2);
    }
  });
  await check("bounded UTF-8 payload; exact limit accepted, oversize rejected before I/O", async () => {
    const table = new FakeTable(), repo = table.repository();
    const padding = MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES - Buffer.byteLength(JSON.stringify(fixture()), "utf8");
    assert.ok(padding > 0);
    const boundary = fixture(GEOGRAPHIES[0].geoId, 100, "0".repeat(padding) + "2");
    assert.equal(Buffer.byteLength(JSON.stringify(boundary), "utf8"), MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES);
    assert.equal(await repo.createIfAbsent(boundary), "created");
    const oversize = fixture(GEOGRAPHIES[0].geoId, 100, "0".repeat(padding + 1) + "2");
    await assert.rejects(repo.createIfAbsent(oversize), /GEOGRAPHIC_SNAPSHOT_TOO_LARGE/);
    assert.equal(table.creates, 1); assert.equal(table.reads, 1);
  });
  console.log("HOPE_01S_SNAPSHOT_REPOSITORY_CASES=" + cases);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
