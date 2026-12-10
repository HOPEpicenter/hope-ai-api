import {
  adaptCreationPathwayCatalog,
  type AdaptedCreationPathwayCatalog,
  type CreationPathwaySourceCatalog
} from "../../domain/curriculum/creationPathwayCatalogAdapter";
import {
  readCurriculumCatalog,
  readCurriculumModule,
  type CurriculumModule
} from "../../domain/curriculum/curriculumCatalog";
import {
  authorizeAuthenticatedStaffAction,
  type AuthorizeAuthenticatedStaffActionDependencies
} from "../authorization/authorizeAuthenticatedStaffAction";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

export interface PrivateCurriculumCatalogReader {
  read(): Promise<Uint8Array>;
}

export type PrivateCurriculumReadConfiguration = Readonly<{
  reader: PrivateCurriculumCatalogReader;
  trustedSha256: string;
  administratorAuthorization: Readonly<{
    enforcementEnabled?: boolean;
    verificationConfiguration?: EntraStaffTokenVerificationConfiguration;
    administratorStaffIds?: readonly string[];
  }>;
  authorizationDependencies?: AuthorizeAuthenticatedStaffActionDependencies;
}>;

export type PrivateCurriculumErrorCode =
  | "CONFIGURATION_INVALID"
  | "ACCESS_DENIED"
  | "INVALID_WEEK"
  | "RETRIEVAL_FAILED"
  | "CATALOG_INVALID";

export class PrivateCurriculumError extends Error {
  constructor(readonly code: PrivateCurriculumErrorCode) {
    super(code);
    this.name = "PrivateCurriculumError";
  }
}

export type PrivateCurriculumWeek = Readonly<{
  curriculumId: string;
  version: string;
  publicationStatus: "draft_not_published";
  module: CurriculumModule;
  sourceModule: CreationPathwaySourceCatalog["modules"][number];
  editorialReview: CreationPathwaySourceCatalog["editorialReview"];
}>;

export function createPrivateCurriculumReadService(configuration: PrivateCurriculumReadConfiguration) {
  const admin = configuration?.administratorAuthorization;
  const verification = admin?.verificationConfiguration;
  const clients = verification?.allowedClientApplicationIds;
  const administrators = admin?.administratorStaffIds;
  if (
    !configuration?.reader || typeof configuration.reader.read !== "function" ||
    typeof configuration.trustedSha256 !== "string" ||
    !/^[0-9a-f]{64}$/i.test(configuration.trustedSha256) ||
    admin?.enforcementEnabled !== true || !verification ||
    !Array.isArray(verification.requiredPermissions?.scopes) ||
    !verification.requiredPermissions.scopes.includes("staff.access") ||
    !Array.isArray(clients) || clients.length === 0 ||
    !clients.every(client => typeof client === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(client)) ||
    typeof verification.tenantId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(verification.tenantId) ||
    typeof verification.audience !== "string" || !verification.audience ||
    verification.audience !== verification.audience.trim() ||
    clients.some(client =>
      verification.audience.toLowerCase() === client.toLowerCase() ||
      verification.audience.toLowerCase() === `api://${client.toLowerCase()}`) ||
    !Array.isArray(administrators) || administrators.length === 0 ||
    !administrators.every(id => typeof id === "string" && id.length > 0 && id === id.trim())
  ) {
    throw new PrivateCurriculumError("CONFIGURATION_INVALID");
  }

  const reader = configuration.reader;
  const trustedSha256 = configuration.trustedSha256;
  const authorizationDependencies = configuration.authorizationDependencies;
  const verificationConfiguration: EntraStaffTokenVerificationConfiguration = {
    ...verification,
    requiredPermissions: { scopes: ["staff.access"], roles: [] },
    allowedClientApplicationIds: [...clients]
  };
  const authorizationConfiguration = { administratorStaffIds: [...administrators] };

  async function authorize(accessToken: string): Promise<void> {
    let decision;
    try {
      decision = await authorizeAuthenticatedStaffAction(
        accessToken,
        verificationConfiguration,
        "system.admin",
        authorizationConfiguration,
        undefined,
        authorizationDependencies
      );
    } catch {
      throw new PrivateCurriculumError("ACCESS_DENIED");
    }
    if (!decision.allowed) throw new PrivateCurriculumError("ACCESS_DENIED");
  }

  async function load(): Promise<AdaptedCreationPathwayCatalog> {
    let bytes: Uint8Array;
    try {
      bytes = await reader.read();
    } catch {
      throw new PrivateCurriculumError("RETRIEVAL_FAILED");
    }
    try {
      return adaptCreationPathwayCatalog(bytes, trustedSha256);
    } catch {
      throw new PrivateCurriculumError("CATALOG_INVALID");
    }
  }

  return Object.freeze({
    async readCatalog(accessToken: string): Promise<AdaptedCreationPathwayCatalog> {
      await authorize(accessToken);
      const adapted = await load();
      readCurriculumCatalog(adapted.catalog);
      return adapted;
    },
    async readWeek(accessToken: string, week: number): Promise<PrivateCurriculumWeek> {
      await authorize(accessToken);
      if (!Number.isSafeInteger(week) || week < 1 || week > 52) {
        throw new PrivateCurriculumError("INVALID_WEEK");
      }
      const adapted = await load();
      return Object.freeze({
        curriculumId: adapted.catalog.curriculumId,
        version: adapted.catalog.version,
        publicationStatus: adapted.catalog.publicationStatus,
        module: readCurriculumModule(adapted.catalog, week),
        sourceModule: adapted.source.modules[week - 1],
        editorialReview: Object.freeze(adapted.source.editorialReview.filter(review => review.week === week))
      });
    }
  });
}
