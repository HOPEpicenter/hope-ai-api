import {
  createHash,
  randomBytes,
  timingSafeEqual
} from "node:crypto";

import {
  isCommunityIntelligenceAuthoritativeSessionV1
} from "../../contracts/oauthAuthoritativeSession.v1";

export const COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE =
  "__Host-hope-ci-session" as const;
export const COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN =
  "https://app.hopepicenter.org" as const;

const SESSION_REFERENCE = /^[A-Za-z0-9_-]{43}$/;
const CSRF_PROOF_BYTES = 32;
const CSRF_DOMAIN = "HOPE/COMMUNITY-INTELLIGENCE/BROWSER-CSRF/V1";
const ALLOWED_METHODS = new Set(["GET", "POST"]);
const ALLOWED_HEADERS = new Set([
  "content-type",
  "x-hope-ci-csrf-proof"
]);
const COOKIE_NAME = COMMUNITY_INTELLIGENCE_BROWSER_SESSION_COOKIE;

interface ActiveSessionSnapshot {
  sessionBindingId: string;
  nowMilliseconds: number;
  expiresAtMilliseconds: number;
}

interface StoredCsrfEvidence {
  sessionBindingId: string;
  issuedAtMilliseconds: number;
  expiresAtMilliseconds: number;
  digest: Buffer;
  revoked: boolean;
}

const csrfEvidence = new WeakMap<object, StoredCsrfEvidence>();

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value);
}

function isBrowserCorsRequest(value: unknown): value is BrowserCorsRequest {
  return isObject(value) &&
    "origin" in value &&
    "method" in value;
}

function canonicalSessionReference(value: unknown): value is string {
  if (typeof value !== "string" || !SESSION_REFERENCE.test(value)) {
    return false;
  }

  const decoded = Buffer.from(value, "base64url");
  const valid = decoded.length === CSRF_PROOF_BYTES &&
    decoded.toString("base64url") === value;
  decoded.fill(0);
  return valid;
}

function activeSessionSnapshot(
  value: unknown,
  nowMilliseconds: unknown
): ActiveSessionSnapshot | null {
  if (
    !isCommunityIntelligenceAuthoritativeSessionV1(value) ||
    !canonicalSessionReference(value.sessionBindingId) ||
    typeof nowMilliseconds !== "number" ||
    !Number.isSafeInteger(nowMilliseconds) ||
    nowMilliseconds < 0 ||
    value.status !== "active"
  ) {
    return null;
  }

  const now = nowMilliseconds;
  const createdAt = Date.parse(value.createdAt);
  const lastActivityAt = Date.parse(value.lastActivityAt);
  const idleExpiresAt = Date.parse(value.idleExpiresAt);
  const absoluteExpiresAt = Date.parse(value.absoluteExpiresAt);
  const expiresAtMilliseconds = Math.min(
    idleExpiresAt,
    absoluteExpiresAt
  );

  if (
    now < createdAt ||
    now < lastActivityAt ||
    now >= expiresAtMilliseconds ||
    value.revokedAt !== null
  ) {
    return null;
  }

  return {
    sessionBindingId: value.sessionBindingId,
    nowMilliseconds: now,
    expiresAtMilliseconds
  };
}

function csrfDigest(
  sessionBindingId: string,
  secret: Buffer
): Buffer {
  return createHash("sha256")
    .update(CSRF_DOMAIN, "ascii")
    .update(Buffer.from([0]))
    .update(sessionBindingId, "ascii")
    .update(Buffer.from([0]))
    .update(secret)
    .digest();
}

export type BrowserSessionCookieResult =
  | { status: "valid"; sessionBindingId: string }
  | { status: "missing" | "malformed" | "duplicate" };

/**
 * The returned binding is for trusted server-side repository lookup only;
 * never echo or log the cookie value.
 */
export function parseBrowserSessionCookie(
  cookieHeader: unknown
): BrowserSessionCookieResult {
  if (cookieHeader === undefined || cookieHeader === null || cookieHeader === "") {
    return { status: "missing" };
  }
  if (typeof cookieHeader !== "string" || /[\r\n,]/.test(cookieHeader)) {
    return { status: "malformed" };
  }

  let sessionCookieCount = 0;
  let sessionReference: string | null = null;

  for (const rawPair of cookieHeader.split(";")) {
    const pair = rawPair.trimStart();
    const separator = pair.indexOf("=");
    if (separator <= 0) return { status: "malformed" };

    const name = pair.slice(0, separator);
    const value = pair.slice(separator + 1);
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
      return { status: "malformed" };
    }

    if (name === COOKIE_NAME) {
      sessionCookieCount += 1;
      if (sessionCookieCount === 1) sessionReference = value;
    }
  }

  if (sessionCookieCount > 1) return { status: "duplicate" };
  if (sessionCookieCount === 0) return { status: "missing" };
  if (!canonicalSessionReference(sessionReference)) {
    return { status: "malformed" };
  }

  return { status: "valid", sessionBindingId: sessionReference };
}

/**
 * Session input must come from a fresh trusted server-side repository read,
 * never from browser-submitted session evidence.
 */
export function serializeBrowserSessionCookie(
  authoritativeSession: unknown,
  nowMilliseconds: unknown
): string | null {
  const session = activeSessionSnapshot(
    authoritativeSession,
    nowMilliseconds
  );
  if (!session) return null;

  const maxAgeSeconds = Math.floor(
    (session.expiresAtMilliseconds - session.nowMilliseconds) / 1000
  );
  if (maxAgeSeconds < 1) return null;

  const expires = new Date(session.expiresAtMilliseconds).toUTCString();
  return `${COOKIE_NAME}=${session.sessionBindingId}; Max-Age=${maxAgeSeconds}; Expires=${expires}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

export function clearBrowserSessionCookie(): string {
  return `${COOKIE_NAME}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

export function isApprovedBrowserOrigin(origin: unknown): boolean {
  return typeof origin === "string" &&
    origin === COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN;
}

export interface BrowserCorsRequest {
  origin: unknown;
  method: unknown;
  accessControlRequestMethod?: unknown;
  accessControlRequestHeaders?: unknown;
}

export interface BrowserCorsDecision {
  corsAllowed: boolean;
  authorizationGranted: false;
  preflight: boolean;
  headers: Readonly<Record<string, string>>;
}

function parseRequestedHeaders(value: unknown): string[] | null {
  if (value === undefined || value === "") return [];
  if (typeof value !== "string") return null;

  const headers = value.split(",").map(header => header.trim().toLowerCase());
  if (
    headers.some(header =>
      !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(header)
    ) ||
    new Set(headers).size !== headers.length ||
    headers.some(header => !ALLOWED_HEADERS.has(header))
  ) {
    return null;
  }

  return headers;
}

export function decideBrowserCors(
  request: unknown
): BrowserCorsDecision {
  const corsRequest = isBrowserCorsRequest(request) ? request : null;
  const preflight = corsRequest?.method === "OPTIONS";
  const vary = preflight
    ? "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
    : "Origin";
  const baseHeaders = {
    "Cache-Control": "no-store",
    "Vary": vary
  };

  if (
    !corsRequest ||
    !isApprovedBrowserOrigin(corsRequest.origin)
  ) {
    return {
      corsAllowed: false,
      authorizationGranted: false,
      preflight,
      headers: baseHeaders
    };
  }

  let allowed = false;
  if (preflight) {
    const requestedHeaders = parseRequestedHeaders(
      corsRequest.accessControlRequestHeaders
    );
    allowed = typeof corsRequest.accessControlRequestMethod === "string" &&
      ALLOWED_METHODS.has(corsRequest.accessControlRequestMethod) &&
      requestedHeaders !== null;
  } else {
    allowed = typeof corsRequest.method === "string" &&
      ALLOWED_METHODS.has(corsRequest.method) &&
      corsRequest.accessControlRequestMethod === undefined &&
      corsRequest.accessControlRequestHeaders === undefined;
  }

  if (!allowed) {
    return {
      corsAllowed: false,
      authorizationGranted: false,
      preflight,
      headers: baseHeaders
    };
  }

  return {
    corsAllowed: true,
    authorizationGranted: false,
    preflight,
    headers: {
      ...baseHeaders,
      "Access-Control-Allow-Origin": COMMUNITY_INTELLIGENCE_BROWSER_ORIGIN,
      "Access-Control-Allow-Credentials": "true",
      ...(preflight
        ? {
            "Access-Control-Allow-Methods": "GET, POST",
            "Access-Control-Allow-Headers":
              "Content-Type, X-Hope-CI-CSRF-Proof"
          }
        : {})
    }
  };
}

export interface BrowserCsrfProof {
  proof: string;
  verificationEvidence: object;
}

/**
 * Session input must come from trusted server-side state. The proof is a
 * CSRF defense only; this helper does not establish authentication.
 */
export function createBrowserCsrfProof(
  authoritativeSession: unknown,
  nowMilliseconds: unknown
): BrowserCsrfProof | null {
  const session = activeSessionSnapshot(
    authoritativeSession,
    nowMilliseconds
  );
  if (!session) return null;

  const secret = randomBytes(CSRF_PROOF_BYTES);
  const proof = secret.toString("base64url");
  const digest = csrfDigest(session.sessionBindingId, secret);
  secret.fill(0);

  const verificationEvidence = Object.freeze({});
  csrfEvidence.set(verificationEvidence, {
    sessionBindingId: session.sessionBindingId,
    issuedAtMilliseconds: session.nowMilliseconds,
    expiresAtMilliseconds: session.expiresAtMilliseconds,
    digest,
    revoked: false
  });

  return { proof, verificationEvidence };
}

export function revokeBrowserCsrfVerificationEvidence(
  verificationEvidence: unknown
): boolean {
  if (
    verificationEvidence === null ||
    (typeof verificationEvidence !== "object" &&
      typeof verificationEvidence !== "function")
  ) {
    return false;
  }

  const stored = csrfEvidence.get(verificationEvidence);
  if (!stored) return false;
  stored.revoked = true;
  stored.digest.fill(0);
  return true;
}

/**
 * The session argument must be a fresh trusted server-side read, not
 * browser-submitted session evidence.
 */
export function verifyBrowserCsrfProof(
  authoritativeSession: unknown,
  proof: unknown,
  verificationEvidence: unknown,
  nowMilliseconds: unknown
): boolean {
  const session = activeSessionSnapshot(
    authoritativeSession,
    nowMilliseconds
  );
  if (
    !session ||
    typeof proof !== "string" ||
    !SESSION_REFERENCE.test(proof) ||
    verificationEvidence === null ||
    typeof verificationEvidence !== "object"
  ) {
    return false;
  }

  const stored = csrfEvidence.get(verificationEvidence);
  if (
    !stored ||
    stored.revoked ||
    stored.sessionBindingId !== session.sessionBindingId ||
    session.nowMilliseconds < stored.issuedAtMilliseconds ||
    session.nowMilliseconds >= stored.expiresAtMilliseconds
  ) {
    return false;
  }

  const secret = Buffer.from(proof, "base64url");
  if (
    secret.length !== CSRF_PROOF_BYTES ||
    secret.toString("base64url") !== proof
  ) {
    secret.fill(0);
    return false;
  }

  const candidateDigest = csrfDigest(session.sessionBindingId, secret);
  secret.fill(0);
  const matches = timingSafeEqual(stored.digest, candidateDigest);
  candidateDigest.fill(0);
  return matches;
}

export function browserSessionNoStoreHeaders(): Readonly<
  Record<string, string>
> {
  return Object.freeze({ "Cache-Control": "no-store" });
}

