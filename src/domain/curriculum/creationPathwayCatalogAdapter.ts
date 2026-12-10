import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";
import { CurriculumCatalog, parseCurriculumCatalog } from "./curriculumCatalog";

type SourceDocument = Readonly<{ filename: string; sha256: string }>;
type SourceReference = Readonly<{ file: string; week: number }>;
type SourceStage = Readonly<{
  stageId: string;
  order: number;
  name: string;
  theme: string;
  firstWeek: number;
  lastWeek: number;
}>;
type SourceModule = Readonly<{
  moduleId: string;
  week: number;
  stageId: string;
  title: string;
  primaryScripture: string;
  centralTruth: string;
  sourceReferences: readonly SourceReference[];
  editorialStatus: "metadata_verified" | "correction_approved";
}>;
type EditorialReview = Readonly<{
  week: number;
  sourceFile: string;
  originalSentence: string;
  approvedReplacement: string;
  status: "owner_approved";
  approvalReference: string;
  note: string;
}>;

export type CreationPathwaySourceCatalog = Readonly<{
  schemaVersion: 1;
  curriculumId: "hope-creation-pathway";
  candidateVersion: string;
  publicationStatus: "draft_not_published";
  sourceArchive: Readonly<{
    filename: string;
    sha256: string;
    masterDocuments: readonly SourceDocument[];
  }>;
  policyApproval: string;
  stages: readonly SourceStage[];
  modules: readonly SourceModule[];
  editorialReview: readonly EditorialReview[];
}>;

export type AdaptedCreationPathwayCatalog = Readonly<{
  catalog: CurriculumCatalog;
  source: CreationPathwaySourceCatalog;
  sourceSha256: string;
}>;

function invalid(path: string): never {
  throw new Error(`Invalid Creation Pathway catalog: ${path}`);
}

function record(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid(path);
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== keys.length ||
      keys.some(key => !Object.prototype.hasOwnProperty.call(result, key))) {
    return invalid(path);
  }
  return result;
}

function array(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) return invalid(path);
  return value;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "" || value !== value.trim()) return invalid(path);
  return value;
}

function integer(value: unknown, path: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return invalid(path);
  return value;
}

function sha256(value: unknown, path: string): string {
  const result = text(value, path);
  if (!/^[0-9a-f]{64}$/i.test(result)) return invalid(path);
  return result;
}

function freezeDeep<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

export function adaptCreationPathwayCatalog(
  bytes: Uint8Array,
  trustedSha256: string
): AdaptedCreationPathwayCatalog {
  const expectedHash = sha256(trustedSha256, "trustedSha256");
  if (!(bytes instanceof Uint8Array)) return invalid("bytes");
  const copy = Buffer.from(bytes);
  const actualHash = createHash("sha256").update(copy).digest("hex");
  if (actualHash !== expectedHash.toLowerCase()) return invalid("source checksum");

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(copy);
  } catch (error) {
    if (error instanceof TypeError) return invalid("UTF-8");
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch (error) {
    if (error instanceof SyntaxError) return invalid("JSON");
    throw error;
  }
  const root = record(parsed, "catalog", [
    "schemaVersion", "curriculumId", "candidateVersion", "publicationStatus",
    "sourceArchive", "policyApproval", "stages", "modules", "editorialReview"
  ]);
  if (root.schemaVersion !== 1 || root.curriculumId !== "hope-creation-pathway" ||
      root.publicationStatus !== "draft_not_published") {
    return invalid("schemaVersion, curriculumId or publicationStatus");
  }
  const archive = record(root.sourceArchive, "sourceArchive", ["filename", "sha256", "masterDocuments"]);
  const masterDocuments = array(archive.masterDocuments, "sourceArchive.masterDocuments").map((value, index) => {
    const path = `sourceArchive.masterDocuments[${index}]`;
    const item = record(value, path, ["filename", "sha256"]);
    return { filename: text(item.filename, `${path}.filename`), sha256: sha256(item.sha256, `${path}.sha256`) };
  });
  const stages = array(root.stages, "stages").map((value, index) => {
    const path = `stages[${index}]`;
    const item = record(value, path, ["stageId", "order", "name", "theme", "firstWeek", "lastWeek"]);
    return {
      stageId: text(item.stageId, `${path}.stageId`),
      order: integer(item.order, `${path}.order`),
      name: text(item.name, `${path}.name`),
      theme: text(item.theme, `${path}.theme`),
      firstWeek: integer(item.firstWeek, `${path}.firstWeek`),
      lastWeek: integer(item.lastWeek, `${path}.lastWeek`)
    };
  });
  const modules = array(root.modules, "modules").map((value, index): SourceModule => {
    const path = `modules[${index}]`;
    const item = record(value, path, [
      "moduleId", "week", "stageId", "title", "primaryScripture", "centralTruth",
      "sourceReferences", "editorialStatus"
    ]);
    if (item.editorialStatus !== "metadata_verified" && item.editorialStatus !== "correction_approved") {
      return invalid(`${path}.editorialStatus`);
    }
    return {
      moduleId: text(item.moduleId, `${path}.moduleId`),
      week: integer(item.week, `${path}.week`),
      stageId: text(item.stageId, `${path}.stageId`),
      title: text(item.title, `${path}.title`),
      primaryScripture: text(item.primaryScripture, `${path}.primaryScripture`),
      centralTruth: text(item.centralTruth, `${path}.centralTruth`),
      sourceReferences: array(item.sourceReferences, `${path}.sourceReferences`).map((value, referenceIndex) => {
        const referencePath = `${path}.sourceReferences[${referenceIndex}]`;
        const reference = record(value, referencePath, ["file", "week"]);
        return { file: text(reference.file, `${referencePath}.file`), week: integer(reference.week, `${referencePath}.week`) };
      }),
      editorialStatus: item.editorialStatus
    };
  });
  const editorialReview = array(root.editorialReview, "editorialReview").map((value, index): EditorialReview => {
    const path = `editorialReview[${index}]`;
    const item = record(value, path, [
      "week", "sourceFile", "originalSentence", "approvedReplacement", "status", "approvalReference", "note"
    ]);
    if (item.status !== "owner_approved") return invalid(`${path}.status`);
    return {
      week: integer(item.week, `${path}.week`),
      sourceFile: text(item.sourceFile, `${path}.sourceFile`),
      originalSentence: text(item.originalSentence, `${path}.originalSentence`),
      approvedReplacement: text(item.approvedReplacement, `${path}.approvedReplacement`),
      status: item.status,
      approvalReference: text(item.approvalReference, `${path}.approvalReference`),
      note: text(item.note, `${path}.note`)
    };
  });

  if (stages.length !== 7 || modules.length !== 52) return invalid("stage or module count");
  const reviewedWeeks = new Set<number>();
  const revisionKeys = new Set<string>();
  for (const review of editorialReview) {
    const key = JSON.stringify([review.week, review.sourceFile]);
    if (revisionKeys.has(key) || modules[review.week - 1]?.editorialStatus !== "correction_approved") {
      return invalid("editorialReview");
    }
    revisionKeys.add(key);
    reviewedWeeks.add(review.week);
  }
  if (!reviewedWeeks.has(42) ||
      modules.some(module => (module.editorialStatus === "correction_approved") !== reviewedWeeks.has(module.week))) {
    return invalid("editorial provenance");
  }

  const source: CreationPathwaySourceCatalog = freezeDeep({
    schemaVersion: 1,
    curriculumId: "hope-creation-pathway",
    candidateVersion: text(root.candidateVersion, "candidateVersion"),
    publicationStatus: "draft_not_published",
    sourceArchive: {
      filename: text(archive.filename, "sourceArchive.filename"),
      sha256: sha256(archive.sha256, "sourceArchive.sha256"),
      masterDocuments
    },
    policyApproval: text(root.policyApproval, "policyApproval"),
    stages,
    modules,
    editorialReview
  });
  const catalog = parseCurriculumCatalog({
    schemaVersion: source.schemaVersion,
    curriculumId: source.curriculumId,
    version: source.candidateVersion,
    publicationStatus: source.publicationStatus,
    sources: source.sourceArchive.masterDocuments.map(item => ({ sourceId: item.filename, sha256: item.sha256 })),
    stages: source.stages.map(({ stageId, order, name, firstWeek, lastWeek }) =>
      ({ stageId, order, name, firstWeek, lastWeek })),
    modules: source.modules.map(({ editorialStatus, sourceReferences, ...module }) => ({
      ...module,
      sourceReferences: sourceReferences.map(reference => ({ sourceId: reference.file, week: reference.week }))
    })),
    revisions: source.editorialReview.map(review => ({
      week: review.week,
      sourceId: review.sourceFile,
      originalText: review.originalSentence,
      revisedText: review.approvedReplacement,
      status: "recorded_approved",
      approvalReference: review.approvalReference
    }))
  });
  return Object.freeze({ catalog, source, sourceSha256: actualHash });
}
