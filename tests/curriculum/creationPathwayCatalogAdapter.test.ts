import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { adaptCreationPathwayCatalog } from "../../src/domain/curriculum/creationPathwayCatalogAdapter";
import { readCurriculumCatalog, readCurriculumModule } from "../../src/domain/curriculum/curriculumCatalog";

function fixture() {
  const boundaries = [[1, 4], [5, 10], [11, 18], [19, 25], [26, 34], [35, 44], [45, 52]];
  const stages = boundaries.map(([firstWeek, lastWeek], index) => ({
    stageId: `section-${index + 1}`,
    order: index + 1,
    name: `Fictional section ${index + 1}`,
    theme: `Fictional theme ${index + 1}`,
    firstWeek,
    lastWeek
  }));
  return {
    schemaVersion: 1,
    curriculumId: "hope-creation-pathway",
    candidateVersion: "1.0.0",
    publicationStatus: "draft_not_published",
    sourceArchive: {
      filename: "fictional.zip",
      sha256: "a".repeat(64),
      masterDocuments: [
        { filename: "sample-a.docx", sha256: "b".repeat(64) },
        { filename: "sample-b.docx", sha256: "c".repeat(64) }
      ]
    },
    policyApproval: "fictional-policy",
    stages,
    modules: Array.from({ length: 52 }, (_, index) => {
      const week = index + 1;
      const stage = stages.find(item => week >= item.firstWeek && week <= item.lastWeek);
      if (!stage) throw new Error("Invalid fictional fixture");
      return {
        moduleId: `sample-${week}`,
        week,
        stageId: stage.stageId,
        title: `Fictional title ${week}`,
        primaryScripture: `Fictional reference ${week}`,
        centralTruth: `Fictional summary ${week}`,
        sourceReferences: [
          { file: "sample-a.docx", week },
          { file: "sample-b.docx", week }
        ],
        editorialStatus: week === 42 ? "correction_approved" : "metadata_verified"
      };
    }),
    editorialReview: [{
      week: 42,
      sourceFile: "sample-a.docx",
      originalSentence: "Fictional original.",
      approvedReplacement: "Fictional revision.",
      status: "owner_approved",
      approvalReference: "fictional-approval",
      note: "Fictional note."
    }]
  };
}

function bytesOf(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), "utf8");
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function adapt(value: unknown) {
  const bytes = bytesOf(value);
  return adaptCreationPathwayCatalog(bytes, digest(bytes));
}

test("adapts and preserves all fictional content and provenance", () => {
  const input = fixture();
  const result = adapt(input);
  assert.deepEqual(result.source, input);
  assert.equal(result.sourceSha256, digest(bytesOf(input)));
  assert.equal(readCurriculumCatalog(result.catalog), result.catalog);
  assert.equal(result.catalog.publicationStatus, "draft_not_published");
  assert.deepEqual(result.catalog.stages.map(stage => [stage.firstWeek, stage.lastWeek]),
    input.stages.map(stage => [stage.firstWeek, stage.lastWeek]));
  assert.equal(result.catalog.modules.length, 52);
  for (const [index, original] of input.modules.entries()) {
    const module = readCurriculumModule(result.catalog, index + 1);
    assert.equal(module.week, original.week);
    assert.equal(module.moduleId, original.moduleId);
    assert.equal(module.stageId, original.stageId);
    assert.equal(module.title, original.title);
    assert.equal(module.primaryScripture, original.primaryScripture);
    assert.equal(module.centralTruth, original.centralTruth);
    assert.deepEqual(module.sourceReferences,
      original.sourceReferences.map(reference => ({ sourceId: reference.file, week: reference.week })));
  }
  assert.deepEqual(result.catalog.sources, input.sourceArchive.masterDocuments.map(document =>
    ({ sourceId: document.filename, sha256: document.sha256 })));
  assert.deepEqual(result.catalog.revisions[0], {
    week: 42,
    sourceId: input.editorialReview[0].sourceFile,
    originalText: input.editorialReview[0].originalSentence,
    revisedText: input.editorialReview[0].approvedReplacement,
    status: "recorded_approved",
    approvalReference: input.editorialReview[0].approvalReference
  });
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.source));
  assert.ok(Object.isFrozen(result.source.modules[0].sourceReferences[0]));
  assert.ok(Object.isFrozen(result.source.editorialReview[0]));
  assert.ok(Object.isFrozen(result.catalog));
  input.modules[0].title = "Changed after conversion";
  assert.notEqual(result.source.modules[0].title, input.modules[0].title);
});

test("rejects altered provenance against the independently trusted checksum", () => {
  const input = fixture();
  const expected = digest(bytesOf(input));
  const approvalAltered = structuredClone(input);
  approvalAltered.editorialReview[0].approvalReference = "altered-approval";
  assert.throws(() => adaptCreationPathwayCatalog(bytesOf(approvalAltered), expected), /source checksum/);
  const sourceAltered = structuredClone(input);
  sourceAltered.sourceArchive.masterDocuments[0].sha256 = "d".repeat(64);
  assert.throws(() => adaptCreationPathwayCatalog(bytesOf(sourceAltered), expected), /source checksum/);
});

test("rejects invalid checksums, malformed JSON and invalid UTF-8", () => {
  const bytes = bytesOf(fixture());
  assert.throws(() => adaptCreationPathwayCatalog(bytes, "invalid"), /trustedSha256/);
  const malformed = Buffer.from("{", "utf8");
  assert.throws(() => adaptCreationPathwayCatalog(malformed, digest(malformed)), /JSON/);
  const invalidUtf8 = Buffer.from([0xff]);
  assert.throws(() => adaptCreationPathwayCatalog(invalidUtf8, digest(invalidUtf8)), /UTF-8/);
});

const invalidCases: Array<[string, (value: ReturnType<typeof fixture>) => void]> = [
  ["missing week", value => { value.modules.pop(); }],
  ["duplicate week", value => { value.modules[1].week = value.modules[0].week; }],
  ["duplicate module", value => { value.modules[1].moduleId = value.modules[0].moduleId; }],
  ["stage gap", value => { value.stages[1].firstWeek++; }],
  ["unknown source reference", value => { value.modules[0].sourceReferences[0].file = "unknown.docx"; }],
  ["duplicate source reference", value => { value.modules[0].sourceReferences[1].file = "sample-a.docx"; }],
  ["incorrect reference week", value => { value.modules[0].sourceReferences[0].week = 2; }],
  ["invalid source hash", value => { value.sourceArchive.masterDocuments[0].sha256 = "invalid"; }],
  ["invalid archive hash", value => { value.sourceArchive.sha256 = "invalid"; }],
  ["missing Week 42 approval", value => { value.editorialReview = []; }],
  ["unapproved revision", value => { value.editorialReview[0].status = "proposed"; }],
  ["missing approval reference", value => { value.editorialReview[0].approvalReference = ""; }],
  ["invalid revision source", value => { value.editorialReview[0].sourceFile = "unknown.docx"; }],
  ["revision without correction status", value => { value.modules[41].editorialStatus = "metadata_verified"; }],
  ["correction without approval", value => { value.modules[0].editorialStatus = "correction_approved"; }],
  ["published catalog", value => { value.publicationStatus = "published"; }],
  ["unknown source field", value => { Object.assign(value.sourceArchive, { extra: true }); }]
];

for (const [name, mutate] of invalidCases) {
  test(`rejects ${name}`, () => {
    const input = fixture();
    mutate(input);
    assert.throws(() => adapt(input), /Invalid (Creation Pathway|curriculum) catalog/);
  });
}
