import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { TableClient } from "@azure/data-tables";
import { createGeographicSnapshotCandidate, INDICATOR_DEFINITIONS, TABLE_IDS } from "../../src/domain/communityIntelligence/contracts";
import { ACS_RELEASE, GEOGRAPHIES, type GeographyId } from "../../src/domain/communityIntelligence/geography";
import { projectGeographicCandidateForReview, projectGeographicReadAvailability } from "../../src/domain/communityIntelligence/geographicReadModel";
import { GeographicSnapshotStorageRepository, MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES,
  type GeographicSnapshotTable } from "../../src/repositories/geographicSnapshotStorageRepository";

// Explicit dedicated local port and published Azurite development account only.
// Never read AzureWebJobsStorage, STORAGE_CONNECTION_STRING or cloud credentials.
if (process.env.HOPE_COMMUNITY_INTELLIGENCE_AZURITE_TABLE_PORT !== "11202") {
  throw new Error("DEDICATED_LOCAL_AZURITE_REQUIRED");
}
// Keep the local test request on loopback even if a proxy is configured.
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";
const connection = [
  "DefaultEndpointsProtocol=http", "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11202/devstoreaccount1"
].join(";");
const tableName = "CommunityIntelligence" + randomUUID().replace(/-/g, "");
const makeClient = () => TableClient.fromConnectionString(connection, tableName, { allowInsecureConnection: true });

function fixture(geoId: GeographyId = GEOGRAPHIES[0].geoId, population = 100, rawMoe = "2") {
  const manifest = {
    schemaVersion: 1, packageId: "fictional-01S5-azurite", evidenceKind: "synthetic_fixture",
    ...ACS_RELEASE, retrievedDate: "2026-12-17", expectedGeoIds: GEOGRAPHIES.map(g => g.geoId),
    archives: TABLE_IDS.map((tableId, index) => ({
      tableId, archiveName: "fictional-" + tableId + ".zip",
      archiveSha256: String(index + 1).repeat(64), byteLength: 12345,
      members: (["data", "column_metadata", "table_notes"] as const).map((kind, i) => ({
        kind, filename: "ACSDT5Y2024." + tableId + "-" + ["Data.csv", "Column-Metadata.csv", "Table-Notes.txt"][i],
        sha256: (16 + index * 3 + i).toString(16).padStart(64, "0"), byteLength: 4567
      }))
    }))
  };
  return createGeographicSnapshotCandidate(manifest, { geoId, indicators: INDICATOR_DEFINITIONS.map(d => {
    if (d.id === "age_65_plus") return { id: d.id, status: "unavailable", estimate: null, countMoe: null,
      share: null, reason: "Fictional withheld value" };
    const denominator = d.unit === "people" ? population : d.tableId === "B11005" ? 40 : 80;
    const estimate = d.id === "population" ? population : d.id === "age_0_17" ? 0 : 10;
    return { id: d.id, status: "available", estimate, reason: null,
      countMoe: d.aggregation === "sum" ? { kind: "derived_approximate", value: 2.5, raw: null }
        : { kind: "published_numeric", value: 2, raw: d.id === "population" ? rawMoe : "2" },
      share: d.denominatorLine === null ? null : {
        denominator, denominatorMoe: { kind: "published_numeric", value: 2, raw: "2" },
        percent: 100 * estimate / denominator, moePercentagePoints: 20, method: "subset_approximate"
      }
    };
  }) });
}

let cases = 0;
async function check(name: string, fn: () => Promise<void>) {
  console.log("CASE " + name);
  await fn(); cases++; console.log("PASS " + name);
}
async function rowCount(client: TableClient) {
  let count = 0;
  for await (const _ of client.listEntities()) count++;
  return count;
}

async function main() {
  const client = makeClient(), secondClient = makeClient();
  const first = new GeographicSnapshotStorageRepository(client);
  const second = new GeographicSnapshotStorageRepository(secondClient);
  const city = fixture(), county = fixture(GEOGRAPHIES[1].geoId), zcta = fixture(GEOGRAPHIES[2].geoId);
  let created = false;
  try {
    // Table lifecycle belongs to this test, never to the repository.
    await check("missing table fails closed without creating a table", async () => {
      await assert.rejects(first.get(city.snapshotKey), /GEOGRAPHIC_SNAPSHOT_READ_UNAVAILABLE/);
    });
    await client.createTable(); created = true;
    await check("missing entity read is null and performs no write in isolated table", async () => {
      assert.equal(await first.get(city.snapshotKey), null);
      assert.equal(await rowCount(client), 0);
    });
    await check("independent SDK clients concurrently create one immutable candidate", async () => {
      const outcomes = await Promise.all([first.createIfAbsent(city), second.createIfAbsent(city)]);
      assert.deepEqual(outcomes.sort(), ["created", "exists"]);
      assert.equal(await rowCount(client), 1);
      assert.deepEqual(await second.get(city.snapshotKey), city);
      assert.equal(await second.createIfAbsent(city), "exists");
      assert.equal(await rowCount(client), 1);
    });
    await check("distinct geography and content versions persist separately and project read-only", async () => {
      const revised = fixture(city.geography.geoId, 110);
      assert.equal(city.sourceVersionKey, revised.sourceVersionKey);
      assert.notEqual(city.snapshotKey, revised.snapshotKey);
      for (const candidate of [county, zcta, revised]) assert.equal(await first.createIfAbsent(candidate), "created");
      assert.equal(await rowCount(client), 4);
      for (const candidate of [city, county, zcta, revised]) {
        const stored = await second.get(candidate.snapshotKey);
        assert.deepEqual(stored, candidate);
        const model = projectGeographicCandidateForReview(stored);
        assert.equal(model.snapshotKey, candidate.snapshotKey);
        assert.deepEqual(model.geography, candidate.geography);
        assert.equal(model.availability, "candidate_review_only");
        assert.equal(model.publicationStatus, "not_published");
        assert.equal(projectGeographicReadAvailability(candidate.geography.geoId).snapshot, null);
        assert.equal(model.indicators.find(i => i.definition.id === "age_0_17")!.estimate, 0);
        assert.equal(model.indicators.find(i => i.definition.id === "age_65_plus")!.estimate, null);
      }
      assert.equal(await rowCount(client), 4);
    });
    await check("simulated lost acknowledgement after real emulator create uses validated readback", async () => {
      const candidate = fixture(city.geography.geoId, 120);
      let attempts = 0;
      const uncertain = {
        createEntity: async (row: { partitionKey: string; rowKey: string; [key: string]: unknown }) => {
          attempts++;
          await client.createEntity(row);
          throw new Error("SIMULATED_LOST_ACKNOWLEDGEMENT");
        },
        getEntity: client.getEntity.bind(client)
      } as unknown as GeographicSnapshotTable;
      const repo = new GeographicSnapshotStorageRepository(uncertain);
      assert.equal(await repo.createIfAbsent(candidate), "confirmed_present");
      assert.equal(attempts, 1);
      assert.deepEqual(await second.get(candidate.snapshotKey), candidate);
      assert.equal(await rowCount(client), 5);
    });
    await check("16 KiB application boundary persists; oversized candidate rejected before write", async () => {
      const padding = MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES - Buffer.byteLength(JSON.stringify(city), "utf8");
      assert.ok(padding > 0);
      const exact = fixture(city.geography.geoId, 100, "0".repeat(padding) + "2");
      assert.equal(Buffer.byteLength(JSON.stringify(exact), "utf8"), MAX_GEOGRAPHIC_SNAPSHOT_JSON_BYTES);
      assert.equal(await first.createIfAbsent(exact), "created");
      assert.deepEqual(await second.get(exact.snapshotKey), exact);
      const tooLarge = fixture(city.geography.geoId, 100, "0".repeat(padding + 1) + "2");
      await assert.rejects(first.createIfAbsent(tooLarge), /GEOGRAPHIC_SNAPSHOT_TOO_LARGE/);
      assert.equal(await second.get(tooLarge.snapshotKey), null);
      assert.equal(await rowCount(client), 6);
    });
    await check("tampered test row rejected without repair or overwrite", async () => {
      // Deliberate corruption of this randomly named emulator-only test row.
      const partitionKey = "geographic-snapshot-" + city.snapshotKey.slice(7);
      const rowKey = "candidate";
      const corrupt = JSON.stringify({ ...city, publicationStatus: "published" });
      await client.updateEntity({ partitionKey, rowKey, recordJson: corrupt }, "Merge");
      await assert.rejects(second.get(city.snapshotKey), /INVALID_STORED_GEOGRAPHIC_SNAPSHOT/);
      await assert.rejects(first.createIfAbsent(city), /INVALID_STORED_GEOGRAPHIC_SNAPSHOT/);
      assert.equal((await client.getEntity(partitionKey, rowKey)).recordJson, corrupt);
      assert.equal(await rowCount(client), 6);
      assert.deepEqual(await second.get(zcta.snapshotKey), zcta);
    });
  } finally {
    if (created) {
      await client.deleteTable();
      console.log("HOPE_01S_LOCAL_TEST_TABLE_CLEANUP=PASS");
    }
  }
  console.log("HOPE_01S_AZURITE_CASES=" + cases);
  console.log("HOPE_01S_ISOLATED_AZURITE=PASS");
}

main().catch(error => {
  // Only diagnostic tokens: do not log request headers, credentials or payloads.
  const e = error as { name?: unknown; code?: unknown; statusCode?: unknown; message?: unknown; details?: { errorCode?: unknown } };
  const token = (value: unknown) => typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,99}$/.test(value) ? value : undefined;
  console.error("HOPE_01S_AZURITE_DIAGNOSTIC=" + JSON.stringify({
    name: token(e?.name), code: token(e?.code), status: typeof e?.statusCode === "number" ? e.statusCode : undefined,
    serviceCode: token(e?.details?.errorCode), message: token(e?.message)
  }));
  process.exitCode = 1;
});
