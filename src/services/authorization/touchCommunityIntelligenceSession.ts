import {
  CommunityIntelligenceSessionRepository,
  type CommunityIntelligenceSyntheticIdentity
} from "../../repositories/communityIntelligenceSessionRepository";

export type TouchCommunityIntelligenceSessionResult =
  | { touched: true; revision: number }
  | {
      touched: false;
      reason:
        | "session_unavailable"
        | "session_expired"
        | "session_revoked"
        | "session_conflict"
        | "session_denied";
    };

export async function touchCommunityIntelligenceSession(
  repository: CommunityIntelligenceSessionRepository,
  sessionBindingId: string,
  identity: CommunityIntelligenceSyntheticIdentity,
  expectedRevision: number
): Promise<TouchCommunityIntelligenceSessionResult> {
  if (
    !repository ||
    typeof repository.touch !== "function"
  ) {
    return { touched: false, reason: "session_unavailable" };
  }

  try {
    const result = await repository.touch(
      sessionBindingId,
      identity,
      expectedRevision
    );

    if (result.status === "active") {
      return { touched: true, revision: result.session.revision };
    }
    if (result.status === "expired") {
      return { touched: false, reason: "session_expired" };
    }
    if (result.status === "revoked") {
      return { touched: false, reason: "session_revoked" };
    }
    if (result.status === "session_revoked") {
      return { touched: false, reason: "session_revoked" };
    }
    if (result.status === "conflict") {
      return { touched: false, reason: "session_conflict" };
    }
    if (result.status === "unavailable") {
      return { touched: false, reason: "session_unavailable" };
    }
    return { touched: false, reason: "session_denied" };
  } catch {
    return { touched: false, reason: "session_unavailable" };
  }
}
