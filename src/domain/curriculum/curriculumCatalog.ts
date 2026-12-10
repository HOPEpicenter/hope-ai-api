export type CurriculumStage = Readonly<{
  stageId: string;
  order: number;
  name: string;
  firstWeek: number;
  lastWeek: number;
}>;

export type CurriculumModule = Readonly<{
  moduleId: string;
  week: number;
  stageId: string;
  title: string;
  primaryScripture: string;
  centralTruth: string;
  sourceReferences: readonly Readonly<{ sourceId: string; week: number }>[];
}>;

export type CurriculumCatalog = Readonly<{
  schemaVersion: 1;
  curriculumId: string;
  version: string;
  publicationStatus: "draft_not_published";
  sources: readonly Readonly<{ sourceId: string; sha256: string }>[];
  stages: readonly CurriculumStage[];
  modules: readonly CurriculumModule[];
  revisions: readonly Readonly<{
    week: number;
    sourceId: string;
    originalText: string;
    revisedText: string;
    status: "proposed" | "recorded_approved";
    approvalReference: string | null;
  }>[];
}>;

const validatedCatalogs = new WeakSet<CurriculumCatalog>();

function invalid(path: string): never {
  throw new Error(`Invalid curriculum catalog: ${path}`);
}

function record(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid(path);
  }
  const result = value as Record<string, unknown>;
  if (Object.keys(result).length !== keys.length ||
      keys.some(key => !Object.prototype.hasOwnProperty.call(result, key))) {
    return invalid(path);
  }
  return result;
}

function array(value: unknown, path: string, nonempty = false): unknown[] {
  if (!Array.isArray(value) || (nonempty && value.length === 0)) return invalid(path);
  return value;
}

function text(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "" || value !== value.trim()) {
    return invalid(path);
  }
  return value;
}

function assertCatalog(value: unknown): asserts value is CurriculumCatalog {
  const catalog = record(value, "catalog", [
    "schemaVersion", "curriculumId", "version", "publicationStatus",
    "sources", "stages", "modules", "revisions"
  ]);
  if (catalog.schemaVersion !== 1 || catalog.publicationStatus !== "draft_not_published") {
    return invalid("schemaVersion or publicationStatus");
  }
  text(catalog.curriculumId, "curriculumId");
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(text(catalog.version, "version"))) {
    return invalid("version");
  }

  const sourceIds = new Set<string>();
  const sources = array(catalog.sources, "sources", true);
  for (const [index, item] of sources.entries()) {
    const path = `sources[${index}]`;
    const source = record(item, path, ["sourceId", "sha256"]);
    const sourceId = text(source.sourceId, `${path}.sourceId`);
    if (sourceIds.has(sourceId) || !/^[0-9a-f]{64}$/i.test(text(source.sha256, `${path}.sha256`))) {
      return invalid(path);
    }
    sourceIds.add(sourceId);
  }

  const stageIds = new Set<string>();
  const stages = array(catalog.stages, "stages", true);
  const stageRanges: Array<{ stageId: string; lastWeek: number }> = [];
  let nextWeek = 1;
  for (const [index, item] of stages.entries()) {
    const path = `stages[${index}]`;
    const stage = record(item, path, ["stageId", "order", "name", "firstWeek", "lastWeek"]);
    const stageId = text(stage.stageId, `${path}.stageId`);
    text(stage.name, `${path}.name`);
    if (stageIds.has(stageId) || stage.order !== index + 1 || stage.firstWeek !== nextWeek ||
        typeof stage.lastWeek !== "number" || !Number.isSafeInteger(stage.lastWeek) ||
        stage.lastWeek < nextWeek || stage.lastWeek === Number.MAX_SAFE_INTEGER) {
      return invalid(path);
    }
    stageIds.add(stageId);
    stageRanges.push({ stageId, lastWeek: stage.lastWeek });
    nextWeek = stage.lastWeek + 1;
  }

  const modules = array(catalog.modules, "modules", true);
  if (modules.length !== nextWeek - 1) return invalid("modules");
  const moduleIds = new Set<string>();
  const moduleSources: Set<string>[] = [];
  let stageIndex = 0;
  for (const [index, item] of modules.entries()) {
    const path = `modules[${index}]`;
    const module = record(item, path, [
      "moduleId", "week", "stageId", "title", "primaryScripture", "centralTruth", "sourceReferences"
    ]);
    const week = index + 1;
    while (week > stageRanges[stageIndex].lastWeek) stageIndex++;
    const stage = stageRanges[stageIndex];
    const moduleId = text(module.moduleId, `${path}.moduleId`);
    if (moduleIds.has(moduleId) || module.week !== week || module.stageId !== stage.stageId) {
      return invalid(path);
    }
    moduleIds.add(moduleId);
    text(module.title, `${path}.title`);
    text(module.primaryScripture, `${path}.primaryScripture`);
    text(module.centralTruth, `${path}.centralTruth`);
    const references = array(module.sourceReferences, `${path}.sourceReferences`, true);
    const referenced = new Set<string>();
    for (const [referenceIndex, item] of references.entries()) {
      const referencePath = `${path}.sourceReferences[${referenceIndex}]`;
      const reference = record(item, referencePath, ["sourceId", "week"]);
      const sourceId = text(reference.sourceId, `${referencePath}.sourceId`);
      if (!sourceIds.has(sourceId) || referenced.has(sourceId) || reference.week !== week) {
        return invalid(referencePath);
      }
      referenced.add(sourceId);
    }
    moduleSources.push(referenced);
  }

  for (const [index, item] of array(catalog.revisions, "revisions").entries()) {
    const path = `revisions[${index}]`;
    const revision = record(item, path, [
      "week", "sourceId", "originalText", "revisedText", "status", "approvalReference"
    ]);
    const sourceId = text(revision.sourceId, `${path}.sourceId`);
    text(revision.originalText, `${path}.originalText`);
    text(revision.revisedText, `${path}.revisedText`);
    if (typeof revision.week !== "number" || !Number.isSafeInteger(revision.week) ||
        revision.week < 1 || revision.week > modules.length ||
        !moduleSources[revision.week - 1].has(sourceId) ||
        (revision.status !== "proposed" && revision.status !== "recorded_approved")) {
      return invalid(path);
    }
    if (revision.status === "proposed") {
      if (revision.approvalReference !== null) return invalid(`${path}.approvalReference`);
    } else {
      text(revision.approvalReference, `${path}.approvalReference`);
    }
  }
}

function freezeDeep<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

export function parseCurriculumCatalog(value: unknown): CurriculumCatalog {
  const copy: unknown = structuredClone(value);
  assertCatalog(copy);
  const catalog = freezeDeep(copy);
  validatedCatalogs.add(catalog);
  return catalog;
}

export function readCurriculumCatalog(catalog: CurriculumCatalog): CurriculumCatalog {
  if (!validatedCatalogs.has(catalog)) throw new TypeError("Catalog must be validated before reading");
  return catalog;
}

export function readCurriculumModule(catalog: CurriculumCatalog, week: number): CurriculumModule {
  const validated = readCurriculumCatalog(catalog);
  if (!Number.isSafeInteger(week) || week < 1 || week > validated.modules.length) {
    throw new RangeError("Curriculum week is out of range");
  }
  return validated.modules[week - 1];
}
