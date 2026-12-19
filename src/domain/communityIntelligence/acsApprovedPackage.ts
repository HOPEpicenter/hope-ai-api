/** 01I approved archive identities and 01R member digests derived from those
 * exact bytes. No raw source data, provider credentials or active snapshot. */
const pins = [
  {
    "tableId": "B01001",
    "archiveName": "productDownload_2026-12-17T221113.zip",
    "archiveSha256": "467294c7d0cd6b518fe106b694fd6dc49f0ff0d531c0c15f6c0823ca9ea8c79b",
    "byteLength": 21679,
    "members": [
      {
        "kind": "data",
        "filename": "ACSDT5Y2024.B01001-Data.csv",
        "sha256": "f41b0946565e3f5aa9aff7c427e0f8bb14784a9f8184cdcd2ad985f319bd72a0",
        "byteLength": 7864
      },
      {
        "kind": "column_metadata",
        "filename": "ACSDT5Y2024.B01001-Column-Metadata.csv",
        "sha256": "b2a361f3b8250fb1937a387132c152456ad7f2a1e1caff053f21e332fc354729",
        "byteLength": 5854
      },
      {
        "kind": "table_notes",
        "filename": "ACSDT5Y2024.B01001-Table-Notes.txt",
        "sha256": "b40c9ca6963cc3178273051a2b42563b6c72d035ac0884e3444eb65c091342d1",
        "byteLength": 11359
      }
    ]
  },
  {
    "tableId": "B11005",
    "archiveName": "ACSDT5Y2024.B11005_2026-12-17T221540.zip",
    "archiveSha256": "e91417571d3749f5bcf978e9b9e7eedb55782b51a4cc6fa0367f7008ed0d1d77",
    "byteLength": 4519,
    "members": [
      {
        "kind": "data",
        "filename": "ACSDT5Y2024.B11005-Data.csv",
        "sha256": "8155397e1c7477cb659509a756137a2750b47deb71a5a0bc6f46b9e5d899f4c8",
        "byteLength": 5437
      },
      {
        "kind": "column_metadata",
        "filename": "ACSDT5Y2024.B11005-Column-Metadata.csv",
        "sha256": "6d3312f22019d6161f671214154e7319d5bca4580f98f34f8bbeed88177eae61",
        "byteLength": 4574
      },
      {
        "kind": "table_notes",
        "filename": "ACSDT5Y2024.B11005-Table-Notes.txt",
        "sha256": "0b5b575dd469fe428b59f4bfe0e5153135e38931d4cb9e4290cfbff208f9bdc2",
        "byteLength": 11469
      }
    ]
  },
  {
    "tableId": "B11001",
    "archiveName": "ACSDT5Y2024.B11001_2026-12-17T221716.zip",
    "archiveSha256": "5b5dd39f4401b22db6f89e6c5ea2ebbeb674e47fd3d496ac5fb6cd72d72cf83b",
    "byteLength": 4092,
    "members": [
      {
        "kind": "data",
        "filename": "ACSDT5Y2024.B11001-Data.csv",
        "sha256": "48b72620eeffa9985eb8b9313f4cc556ba899d80a75a88bb6499ca554de0e502",
        "byteLength": 1955
      },
      {
        "kind": "column_metadata",
        "filename": "ACSDT5Y2024.B11001-Column-Metadata.csv",
        "sha256": "6ec94cf330ff2b5b949d66378af167830683df0896d01bad602afc3da00b999a",
        "byteLength": 1468
      },
      {
        "kind": "table_notes",
        "filename": "ACSDT5Y2024.B11001-Table-Notes.txt",
        "sha256": "df8781e687a317c86134deb0ccd62e7c3b1a435ac77ce39a16af0cf88abf2719",
        "byteLength": 11417
      }
    ]
  },
  {
    "tableId": "B19001",
    "archiveName": "ACSDT5Y2024.B19001_2026-12-17T221806.zip",
    "archiveSha256": "b66c8cf4becf8b4d9c5689c823b7e9f290a7f6322aa1b97e66c6432e053b0f1b",
    "byteLength": 4325,
    "members": [
      {
        "kind": "data",
        "filename": "ACSDT5Y2024.B19001-Data.csv",
        "sha256": "66a0aac596df86cd5cb152b051cd0e4eb14d06c5ad601dad409c01787d009364",
        "byteLength": 2736
      },
      {
        "kind": "column_metadata",
        "filename": "ACSDT5Y2024.B19001-Column-Metadata.csv",
        "sha256": "7d58f9369579abffb4050cd8ef64cea9b3e01ce03e499af05e2007a62170b438",
        "byteLength": 1960
      },
      {
        "kind": "table_notes",
        "filename": "ACSDT5Y2024.B19001-Table-Notes.txt",
        "sha256": "06002b3d363fe56d9b2656f74778b263d27f62f0e21bd32395816ef60fa43330",
        "byteLength": 11489
      }
    ]
  }
] as const;

// Freeze every nested object so the trusted expectation cannot be replaced.
for (const archive of pins) {
  for (const member of archive.members) Object.freeze(member);
  Object.freeze(archive.members);
  Object.freeze(archive);
}
export const APPROVED_ACS_ARCHIVES = Object.freeze(pins);
export const APPROVED_ACS_PACKAGE_ID = "acs5-2024-hope-01I-20261217";
export const APPROVED_ACS_RETRIEVED_DATE = "2026-12-17";
export const APPROVED_ACS_CANONICALIZATION_VERSION =
  "HOPE-ACS-SOURCE-MANIFEST-V1";
export const APPROVED_ACS_CANONICAL_MANIFEST_SHA256 =
  "e9c6f44f2a2a7cd368ebeaa1dd814a18ab3f603daf8d3b7cb46ee414c4b24295";
