import * as assert from "node:assert/strict";
import {
  APPROVED_ACS_CANONICALIZATION_VERSION,
  APPROVED_ACS_CANONICAL_MANIFEST_SHA256,
  APPROVED_ACS_PACKAGE_ID
} from "../../src/domain/communityIntelligence/acsApprovedPackage";
import {
  canonicalApprovedSourceManifest,
  computeApprovedSourceManifestSha256,
  isApprovedSourceManifestBinding
} from "../../src/domain/communityIntelligence/sourceManifestDigest";

const expectedSha256 =
  "e9c6f44f2a2a7cd368ebeaa1dd814a18ab3f603daf8d3b7cb46ee414c4b24295";

assert.equal(APPROVED_ACS_CANONICAL_MANIFEST_SHA256, expectedSha256);
assert.equal(computeApprovedSourceManifestSha256(), expectedSha256);
assert.ok(canonicalApprovedSourceManifest().endsWith("\n"));

const binding = {
  packageId: APPROVED_ACS_PACKAGE_ID,
  manifestSchemaVersion: 1,
  canonicalizationVersion: APPROVED_ACS_CANONICALIZATION_VERSION,
  sha256: expectedSha256
};
assert.equal(isApprovedSourceManifestBinding(binding), true);
assert.equal(isApprovedSourceManifestBinding({ ...binding, packageId: "other" }), false);
assert.equal(isApprovedSourceManifestBinding({ ...binding, manifestSchemaVersion: 2 }), false);
assert.equal(isApprovedSourceManifestBinding({ ...binding, canonicalizationVersion: "HOPE-ACS-SOURCE-MANIFEST-V2" }), false);
assert.equal(isApprovedSourceManifestBinding({ ...binding, sha256: "0".repeat(64) }), false);

console.log("PASS source manifest digest");
