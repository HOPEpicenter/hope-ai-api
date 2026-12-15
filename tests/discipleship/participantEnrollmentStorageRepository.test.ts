import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { TableClient } from "@azure/data-tables";
import { ParticipantEnrollmentStorageRepository } from "../../src/repositories/participantEnrollmentStorageRepository";
import type { ParticipantEnrollment } from "../../src/domain/discipleship/participantEnrollment";

// The published Azurite development account only; never use environment credentials.
if (process.env.HOPE_ASSIGNMENT_AZURITE_TABLE_PORT !== "11002") {
  throw new Error("Explicit local Azurite port required");
}
const connection = [
  "DefaultEndpointsProtocol=http", "AccountName=devstoreaccount1",
  "AccountKey=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==",
  "TableEndpoint=http://127.0.0.1:11002/devstoreaccount1"
].join(";");
const tableName = `Discipleship${randomUUID().replace(/-/g, "")}`;
function reportError(phase: string, error: unknown): void {
  const e = error && typeof error === "object" ? error as {
    name?: unknown; code?: unknown; statusCode?: unknown; message?: unknown;
    details?: { errorCode?: unknown }; stack?: unknown;
  } : {};
  const token = (v: unknown) => typeof v === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(v) ? v : undefined;
  const message = typeof e.message === "string" && /^[A-Z][A-Z0-9_]{1,79}$/.test(e.message) ? e.message : undefined;
  const location = typeof e.stack === "string" ? e.stack.match(/participantEnrollmentStorageRepository\.test\.ts:\d+:\d+/)?.[0] : undefined;
  console.error("AZURITE_DIAGNOSTIC=" + JSON.stringify({ phase, name: token(e.name), code: token(e.code),
    status: typeof e.statusCode === "number" ? e.statusCode : undefined,
    serviceCode: token(e.details?.errorCode), message, location }));
}
const makeClient = (): TableClient => {
  const inner = TableClient.fromConnectionString(connection, tableName, { allowInsecureConnection: true });
  return new Proxy(inner, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      if (property === "createEntity" || property === "getEntity" || property === "createTable") {
        return async (...args: unknown[]) => {
          try { return await Reflect.apply(value, target, args); }
          catch (error) { reportError(String(property), error); throw error; }
        };
      }
      return value.bind(target);
    }
  });
};
const client = makeClient();
const record: ParticipantEnrollment = {
  visitorId: "synthetic-person:1", curriculumId: "synthetic/path#1?unicode-\u00e9",
  curriculumVersion: "1.0.0", requestId: "synthetic-request-1",
  initialStageId: "stage-1", stageId: "stage-1", week: 1, status: "active",
  enrolledByStaffId: "synthetic-pastor", enrolledAt: "2026-01-02T03:04:05.000Z",
  participationAgreed: true, cohortId: null, mentorStaffId: null
};
const key = (r: ParticipantEnrollment) => `enrollment-${createHash("sha256").update(JSON.stringify([r.visitorId, r.curriculumId]), "utf8").digest("hex")}`;

async function main() {
  let created = false;
  try {
    console.log("PHASE=CREATE_TABLE");
    await client.createTable();
    created = true;
    const repo = new ParticipantEnrollmentStorageRepository(client);
    const second = new ParticipantEnrollmentStorageRepository(makeClient());
    console.log("PHASE=INITIAL_MISSING_READ");
    assert.equal(await repo.get(record.visitorId, record.curriculumId), null);
    console.log("PHASE=CONCURRENT_CREATE");
    const outcomes = await Promise.all([
      repo.createIfAbsent(record), second.createIfAbsent(record)
    ]);
    assert.deepEqual(outcomes.sort(), ["created", "exists"]);
    assert.deepEqual(await second.get(record.visitorId, record.curriculumId), record);
    const head = await client.getEntity(key(record), "enrollment");
    assert.equal(head.revision, 0);
    assert.equal(head.schemaVersion, 1);
    console.log("[PASS] Atomic create, revision zero, independent client readback");

    assert.equal(await second.createIfAbsent({ ...record, curriculumVersion: "2.0.0", requestId: "different" }), "exists");
    assert.deepEqual(await repo.get(record.visitorId, record.curriculumId), record);
    const other = { ...record, curriculumId: record.curriculumId + "-other" };
    assert.equal(await repo.createIfAbsent(other), "created");
    assert.deepEqual(await repo.get(other.visitorId, other.curriculumId), other);
    const competing = { ...record, visitorId: "synthetic-race" };
    const race = await Promise.all([repo.createIfAbsent(competing), second.createIfAbsent({ ...competing, requestId: "different" })]);
    assert.deepEqual(race.sort(), ["created", "exists"]);
    assert.ok([competing.requestId, "different"].includes((await repo.get(competing.visitorId, competing.curriculumId))!.requestId));
    console.log("[PASS] Version-independent uniqueness, distinct identities, competing requests");

    // Simulate a future transaction's committed head ONLY inside the emulator.
    const progressed = { ...record, stageId: "stage-2", week: 8 };
    await client.updateEntity({ partitionKey: key(record), rowKey: "enrollment", revision: 1, enrollmentJson: JSON.stringify(progressed) }, "Merge");
    assert.equal(await second.createIfAbsent(record), "exists");
    assert.deepEqual(await second.get(record.visitorId, record.curriculumId), progressed);
    await assert.rejects(repo.createIfAbsent({ ...record, visitorId: "synthetic-invalid", week: 2 }), /INVALID_INITIAL_ENROLLMENT/);
    await assert.rejects(repo.createIfAbsent({ ...record, visitorId: "synthetic-invalid", participationAgreed: false } as unknown as ParticipantEnrollment), /INVALID_ENROLLMENT_RECORD/);
    assert.equal(await repo.get("synthetic-invalid", record.curriculumId), null);
    console.log("[PASS] Existing progress preserved; invalid initial state and agreement rejected");

    const ambiguous = { ...record, visitorId: "synthetic-ambiguous" };
    const lostAck = new ParticipantEnrollmentStorageRepository({
      createEntity: async entity => { await client.createEntity(entity); throw new Error("synthetic lost acknowledgement"); },
      getEntity: client.getEntity.bind(client)
    });
    await assert.rejects(lostAck.createIfAbsent(ambiguous), /ENROLLMENT_CREATE_UNCERTAIN/);
    assert.deepEqual(await lostAck.get(ambiguous.visitorId, ambiguous.curriculumId), ambiguous);
    const unavailable = new ParticipantEnrollmentStorageRepository({
      createEntity: async () => { throw { statusCode: 503, code: "ServerBusy" }; },
      getEntity: async () => { throw { statusCode: 503, code: "ServerBusy" }; }
    });
    await assert.rejects(unavailable.createIfAbsent(record), /ENROLLMENT_CREATE_UNCERTAIN/);
    await assert.rejects(unavailable.get(record.visitorId, record.curriculumId), /ENROLLMENT_READ_UNAVAILABLE/);
    console.log("[PASS] Ambiguous acknowledgement and unavailable reads remain distinct from success");

    // Cover both SDK error shapes and reject unrelated failures with the same HTTP status.
    const failure = (error: unknown) => new ParticipantEnrollmentStorageRepository({
      createEntity: async () => { throw error; },
      getEntity: async () => { throw error; }
    });
    for (const error of [
      { statusCode: 404, details: { errorCode: "ResourceNotFound" } },
      { statusCode: 404, code: "EntityNotFound" }
    ]) {
      assert.equal(await failure(error).get(record.visitorId, record.curriculumId), null);
    }
    for (const error of [
      { statusCode: 409, details: { errorCode: "EntityAlreadyExists" } },
      { statusCode: 409, code: "EntityAlreadyExists" }
    ]) {
      assert.equal(await failure(error).createIfAbsent(record), "exists");
    }
    for (const error of [
      { statusCode: 404, details: { errorCode: "TableNotFound" } },
      { statusCode: 404 },
      { statusCode: 404, code: "ResourceNotFound", details: { errorCode: "TableNotFound" } }
    ]) {
      await assert.rejects(failure(error).get(record.visitorId, record.curriculumId), /ENROLLMENT_READ_UNAVAILABLE/);
    }
    for (const error of [
      { statusCode: 409, details: { errorCode: "TableAlreadyExists" } },
      { statusCode: 409 },
      { statusCode: 409, code: "EntityAlreadyExists", details: { errorCode: "TableAlreadyExists" } }
    ]) {
      await assert.rejects(failure(error).createIfAbsent(record), /ENROLLMENT_CREATE_UNCERTAIN/);
    }
    console.log("[PASS] Nested and top-level SDK errors classified without accepting unrelated failures");

    await client.updateEntity({ partitionKey: key(other), rowKey: "enrollment", visitorId: "wrong-person" }, "Merge");
    await assert.rejects(second.get(other.visitorId, other.curriculumId), /INVALID_STORED_ENROLLMENT/);
    await client.updateEntity({ partitionKey: key(record), rowKey: "enrollment", revision: 0 }, "Merge");
    await assert.rejects(second.get(record.visitorId, record.curriculumId), /INVALID_STORED_ENROLLMENT/);
    await client.updateEntity({ partitionKey: key(ambiguous), rowKey: "enrollment", enrollmentJson: "not-json" }, "Merge");
    await assert.rejects(second.get(ambiguous.visitorId, ambiguous.curriculumId), /INVALID_STORED_ENROLLMENT/);
    console.log("[PASS] Corrupt identity, revision and payload fail closed");
    console.log("DURABLE_ENROLLMENT_AZURITE=PASS");
  } finally {
    if (created) await client.deleteTable();
  }
}
main().catch(error => { reportError("acceptance", error); console.error("DURABLE_ENROLLMENT_AZURITE=FAIL"); process.exitCode = 1; });
