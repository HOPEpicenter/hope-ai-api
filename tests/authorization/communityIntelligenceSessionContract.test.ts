import assert from "node:assert/strict";

import {
  COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS,
  COMMUNITY_INTELLIGENCE_IDLE_EXPIRATION_MS,
  COMMUNITY_INTELLIGENCE_SESSION_PURPOSE,
  isCommunityIntelligenceAuthoritativeSessionV1
} from "../../src/contracts/oauthAuthoritativeSession.v1";

const created = Date.parse("2026-01-01T12:00:00.000Z");
const record = {
  schemaVersion: 1,
  purpose: COMMUNITY_INTELLIGENCE_SESSION_PURPOSE,
  sessionBindingId: "a".repeat(43),
  tenantId: "11111111-1111-4111-8111-111111111111",
  entraObjectId: "22222222-2222-4222-8222-222222222222",
  canonicalStaffId: "canonical-synthetic-pastor",
  status: "active",
  createdAt: new Date(created).toISOString(),
  lastActivityAt: new Date(created).toISOString(),
  idleExpiresAt: new Date(created + COMMUNITY_INTELLIGENCE_IDLE_EXPIRATION_MS).toISOString(),
  absoluteExpiresAt: new Date(created + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS).toISOString(),
  revokedAt: null,
  revision: 0
};

assert.equal(isCommunityIntelligenceAuthoritativeSessionV1(record), true);

for (const invalid of [
  null,
  {},
  { ...record, purpose: "other" },
  { ...record, sessionBindingId: "short" },
  { ...record, tenantId: "invalid" },
  { ...record, entraObjectId: "invalid" },
  { ...record, canonicalStaffId: "" },
  { ...record, status: "pending" },
  { ...record, revision: -1 },
  { ...record, revision: 0.5 },
  { ...record, idleExpiresAt: record.createdAt },
  { ...record, absoluteExpiresAt: record.createdAt },
  {
    ...record,
    lastActivityAt: record.absoluteExpiresAt
  },
  {
    ...record,
    lastActivityAt: new Date(
      created + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS + 1
    ).toISOString()
  },
  {
    ...record,
    idleExpiresAt: new Date(created + 29 * 60 * 1000).toISOString()
  },
  {
    ...record,
    absoluteExpiresAt: new Date(created + 7 * 60 * 60 * 1000).toISOString()
  },
  { ...record, revokedAt: record.createdAt },
  { ...record, extraField: true }
]) {
  assert.equal(
    isCommunityIntelligenceAuthoritativeSessionV1(invalid),
    false
  );
}

const revoked = {
  ...record,
  status: "revoked",
  revokedAt: new Date(created + 5 * 60 * 1000).toISOString(),
  revision: 1
};
assert.equal(isCommunityIntelligenceAuthoritativeSessionV1(revoked), true);

assert.equal(
  isCommunityIntelligenceAuthoritativeSessionV1({
    ...revoked,
    revokedAt: new Date(created - 1).toISOString()
  }),
  false
);
assert.equal(
  isCommunityIntelligenceAuthoritativeSessionV1({
    ...revoked,
    revokedAt: new Date(
      created + COMMUNITY_INTELLIGENCE_ABSOLUTE_EXPIRATION_MS + 1
    ).toISOString()
  }),
  false
);

console.log("communityIntelligenceSessionContract synthetic tests passed");
