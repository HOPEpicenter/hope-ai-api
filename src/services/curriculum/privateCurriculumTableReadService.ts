import { createHopeTableClient } from "../../shared/storage/createHopeTableClient";
import {
  createPrivateCurriculumReadService,
  PrivateCurriculumError,
  type PrivateCurriculumReadConfiguration
} from "./privateCurriculumReadService";

export type PrivateCurriculumTableReadConfiguration =
  Omit<PrivateCurriculumReadConfiguration, "reader"> & Readonly<{
    table: Readonly<{
      endpoint: string;
      managedIdentityClientId: string;
      tableName: string;
      partitionKey: string;
      rowKey: string;
    }>;
  }>;

export type PrivateCurriculumTableReadDependencies = Readonly<{
  createTableClient?: typeof createHopeTableClient;
}>;

function validKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 1024 &&
    value.trim() === value && !/[\/\\#?\u0000-\u001f\u007f-\u009f]/.test(value);
}

export function createPrivateCurriculumTableReadService(
  configuration: PrivateCurriculumTableReadConfiguration,
  dependencies: PrivateCurriculumTableReadDependencies = {}
) {
  const table = configuration?.table;
  if (!table || typeof table.tableName !== "string" ||
      !/^[a-z][a-z0-9]{2,62}$/i.test(table.tableName) ||
      !validKey(table.partitionKey) || !validKey(table.rowKey)) {
    throw new PrivateCurriculumError("CONFIGURATION_INVALID");
  }

  let client;
  try {
    client = (dependencies.createTableClient ?? createHopeTableClient)(table.tableName, {
      mode: "managed-identity",
      endpoint: table.endpoint,
      managedIdentityClientId: table.managedIdentityClientId
    });
  } catch {
    throw new PrivateCurriculumError("CONFIGURATION_INVALID");
  }
  const partitionKey = table.partitionKey;
  const rowKey = table.rowKey;

  return createPrivateCurriculumReadService({
    trustedSha256: configuration.trustedSha256,
    administratorAuthorization: configuration.administratorAuthorization,
    authorizationDependencies: configuration.authorizationDependencies,
    reader: {
      async read(): Promise<Uint8Array> {
        const entity = await client.getEntity<{ catalogBytes?: unknown }>(partitionKey, rowKey);
        const bytes = entity.catalogBytes;
        if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > 65536) {
          throw new Error("Invalid private catalog binary");
        }
        return Uint8Array.from(bytes);
      }
    }
  });
}
