import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseCurriculumCatalog,
  readCurriculumCatalog,
  readCurriculumModule
} from "../../src/domain/curriculum/curriculumCatalog";
import "./creationPathwayCatalogAdapter.test";
import "./privateCurriculumReadService.test";

function fixture() {
  const boundaries = [[1, 7], [8, 14], [15, 21], [22, 28], [29, 35], [36, 42], [43, 52]];
  const stages = boundaries.map(([firstWeek, lastWeek], index) => ({
    stageId: `section-${String.fromCharCode(97 + index)}`,
    order: index + 1,
    name: `Sample section ${index + 1}`,
    firstWeek,
    lastWeek
  }));
  return {
    schemaVersion: 1,
    curriculumId: "example-program-v1",
    version: "1.0.0",
    publicationStatus: "draft_not_published",
    sources: [
      { sourceId: "fixture-source-a", sha256: "0".repeat(64) },
      { sourceId: "fixture-source-b", sha256: "1".repeat(64) }
    ],
    stages,
    modules: Array.from({ length: 52 }, (_, index) => {
      const week = index + 1;
      const number = String(week).padStart(2, "0");
      const stage = stages.find(item => week >= item.firstWeek && week <= item.lastWeek);
      if (!stage) throw new Error("Invalid fictional fixture");
      return {
        moduleId: `example-v1-item-${number}`,
        week,
        stageId: stage.stageId,
        title: `Sample lesson ${number}`,
        primaryScripture: `SAMPLE-NOT-A-VERSE-${number}`,
        centralTruth: `Illustrative statement ${number}`,
        sourceReferences: [
          { sourceId: "fixture-source-a", week },
          { sourceId: "fixture-source-b", week }
        ]
      };
    }),
    revisions: [{
      week: 5,
      sourceId: "fixture-source-a",
      originalText: "Example original text",
      revisedText: "Example revised text",
      status: "recorded_approved",
      approvalReference: "example-approval"
    }]
  };
}

test("validates and reads a fictional seven-stage, 52-module draft", () => {
  const input = fixture();
  const catalog = parseCurriculumCatalog(input);
  assert.equal(readCurriculumCatalog(catalog), catalog);
  assert.equal(catalog.publicationStatus, "draft_not_published");
  assert.deepEqual(catalog.stages.map(stage => [stage.firstWeek, stage.lastWeek]),
    [[1, 7], [8, 14], [15, 21], [22, 28], [29, 35], [36, 42], [43, 52]]);
  assert.equal(catalog.modules.length, 52);
  assert.equal(new Set(catalog.modules.map(module => module.moduleId)).size, 52);
  for (const [index, module] of catalog.modules.entries()) {
    const week = index + 1;
    assert.equal(module.week, week);
    assert.equal(readCurriculumModule(catalog, week), module);
    assert.ok(catalog.stages.some(stage =>
      stage.stageId === module.stageId && week >= stage.firstWeek && week <= stage.lastWeek
    ));
    assert.ok(module.sourceReferences.every(reference =>
      reference.week === week && catalog.sources.some(source => source.sourceId === reference.sourceId)
    ));
  }
});

test("returns deeply immutable isolated data and rejects unvalidated reads", () => {
  const input = fixture();
  const catalog = parseCurriculumCatalog(input);
  input.modules[0].title = "Changed after validation";
  assert.equal(catalog.modules[0].title, "Sample lesson 01");
  assert.ok(Object.isFrozen(catalog));
  assert.ok(Object.isFrozen(catalog.modules));
  assert.ok(Object.isFrozen(catalog.modules[0].sourceReferences[0]));
  assert.ok(Object.isFrozen(catalog.revisions[0]));
  assert.equal(Reflect.set(catalog.modules[0], "title", "Changed"), false);
  assert.throws(() => readCurriculumCatalog(structuredClone(catalog)), TypeError);
  assert.throws(() => readCurriculumModule(structuredClone(catalog), 1), TypeError);
  for (const week of [0, 53, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => readCurriculumModule(catalog, week), RangeError);
  }
});

test("accepts a proposed revision without an approval claim", () => {
  const input = fixture();
  input.revisions[0].status = "proposed";
  const revision = { ...input.revisions[0], approvalReference: null };
  assert.equal(parseCurriculumCatalog({ ...input, revisions: [revision] }).revisions[0].status, "proposed");
});

test("supports a different catalog size without hardcoded stage boundaries", () => {
  const input = fixture();
  input.stages = [{ ...input.stages[0], lastWeek: 1 }];
  input.modules = [input.modules[0]];
  input.revisions = [];
  assert.equal(readCurriculumModule(parseCurriculumCatalog(input), 1).week, 1);
});

test("validates the shape of provenance and approval claims without authenticating them", () => {
  const input = fixture();
  input.sources[0].sha256 = "a".repeat(64);
  input.revisions[0].approvalReference = "unverified-example";
  const catalog = parseCurriculumCatalog(input);
  assert.equal(catalog.sources[0].sha256, "a".repeat(64));
  assert.equal(catalog.revisions[0].approvalReference, "unverified-example");
});

const invalidCases: Array<[string, (value: ReturnType<typeof fixture>) => void]> = [
  ["published status", value => { value.publicationStatus = "published"; }],
  ["unsupported schema", value => { value.schemaVersion = 2; }],
  ["malformed version", value => { value.version = "1.0"; }],
  ["empty curriculum identifier", value => { value.curriculumId = " "; }],
  ["missing module", value => { value.modules.pop(); }],
  ["extra module", value => { value.modules.push(value.modules[0]); }],
  ["duplicate module identifier", value => { value.modules[1].moduleId = value.modules[0].moduleId; }],
  ["out-of-order week", value => { [value.modules[0], value.modules[1]] = [value.modules[1], value.modules[0]]; }],
  ["missing stage", value => { value.stages = []; }],
  ["stage gap", value => { value.stages[1].firstWeek++; }],
  ["stage overlap", value => { value.stages[1].firstWeek--; }],
  ["stage out of order", value => { value.stages[0].order = 2; }],
  ["duplicate stage identifier", value => { value.stages[1].stageId = value.stages[0].stageId; }],
  ["wrong module stage", value => { value.modules[0].stageId = value.stages[1].stageId; }],
  ["empty lesson title", value => { value.modules[0].title = " "; }],
  ["missing reference text", value => { value.modules[0].primaryScripture = ""; }],
  ["missing central truth", value => { value.modules[0].centralTruth = ""; }],
  ["missing field", value => { Reflect.deleteProperty(value.modules[0], "title"); }],
  ["extra field", value => { Object.assign(value.modules[0], { extra: true }); }],
  ["invalid source hash", value => { value.sources[0].sha256 = "not-a-hash"; }],
  ["duplicate source identifier", value => { value.sources[1].sourceId = value.sources[0].sourceId; }],
  ["unknown source reference", value => { value.modules[0].sourceReferences[0].sourceId = "unknown"; }],
  ["duplicate source reference", value => { value.modules[0].sourceReferences[1].sourceId = value.modules[0].sourceReferences[0].sourceId; }],
  ["wrong source reference week", value => { value.modules[0].sourceReferences[0].week = 2; }],
  ["missing source references", value => { value.modules[0].sourceReferences = []; }],
  ["revision outside catalog", value => { value.revisions[0].week = 53; }],
  ["revision with unreferenced source", value => { value.revisions[0].sourceId = "unknown"; }],
  ["revision source not referenced by its module", value => { value.modules[4].sourceReferences.shift(); }],
  ["invalid revision status", value => { value.revisions[0].status = "verified"; }],
  ["missing approval reference", value => { value.revisions[0].approvalReference = ""; }],
  ["approval on proposed revision", value => { value.revisions[0].status = "proposed"; }]
];

for (const [name, mutate] of invalidCases) {
  test(`rejects ${name}`, () => {
    const input = fixture();
    mutate(input);
    assert.throws(() => parseCurriculumCatalog(input), /Invalid curriculum catalog/);
  });
}
