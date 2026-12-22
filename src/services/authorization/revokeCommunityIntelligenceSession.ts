import {
  CommunityIntelligenceSessionRepository,
  type CommunityIntelligenceSyntheticIdentity
} from "../../repositories/communityIntelligenceSessionRepository";

export type RevokeCommunityIntelligenceSessionResult =
  | { revoked: true; revision: number }
  | {
      revoked: false;
      reason:
        | "session_unavailable"
        | "session_expired"
        | "session_revoked"
        | "session_conflict"
        | "session_denied";
    };

export async function revokeCommunityIntelligenceSession(
  repository: CommunityIntelligenceSessionRepository,
  sessionBindingId: string,
  identity: CommunityIntelligenceSyntheticIdentity,
  expectedRevision: number
): Promise<RevokeCommunityIntelligenceSessionResult> {
  if (
    !repository ||
    typeof repository.revoke !== "function"
  ) {
    return { revoked: false, reason: "session_unavailable" };
  }

  try {
    const result = await repository.revoke(
      sessionBindingId,
      identity,
      expectedRevision
    );
    if (result.status === "revoked") {
      return { revoked: true, revision: result.session.revision };
    }
    if (result.status === "expired") {
      return { revoked: false, reason: "session_expired" };
    }
    if (result.status === "session_revoked") {
      return { revoked: false, reason: "session_revoked" };
    }
    if (result.status === "conflict") {
      return { revoked: false, reason: "session_conflict" };
    }
    if (result.status === "unavailable") {
      return { revoked: false, reason: "session_unavailable" };
    }
    return { revoked: false, reason: "session_denied" };
  } catch {
    return { revoked: false, reason: "session_unavailable" };
  }
}
