/** Default-off feature-flag scaffold. */
export type FeatureFlags = {
  phase4Aggregation: boolean;
  morningBriefing: boolean;
  phase5Communications: boolean;
  ministryCommunicationLedger: boolean;
  ministryEmailProviderSending: boolean;
  ministryEmailDispatchRecovery: boolean;
  ministryEmailEventWebhook: boolean;
  staffInvitations: boolean;
  sixWeekScriptGuidance: boolean;
  sixWeekCareRecoveryStatus: boolean;
};

export function getFeatureFlags(): FeatureFlags {
  return {
    phase4Aggregation:
      String(process.env.FEATURE_PHASE4_AGGREGATION ?? "").trim().toLowerCase() === "true",
    morningBriefing:
      String(process.env.FEATURE_MORNING_BRIEFING ?? "").trim().toLowerCase() === "true",
    phase5Communications:
      String(process.env.FEATURE_PHASE5_COMMUNICATIONS ?? "").trim().toLowerCase() === "true",
    ministryCommunicationLedger:
      String(process.env.FEATURE_MINISTRY_COMMUNICATION_LEDGER ?? "").trim().toLowerCase() === "true",
    ministryEmailProviderSending:
      String(process.env.FEATURE_MINISTRY_EMAIL_PROVIDER_SENDING ?? "").trim().toLowerCase() === "true",
    ministryEmailDispatchRecovery:
      String(process.env.FEATURE_MINISTRY_EMAIL_DISPATCH_RECOVERY ?? "").trim().toLowerCase() === "true",
    ministryEmailEventWebhook:
      String(process.env.FEATURE_MINISTRY_EMAIL_EVENT_WEBHOOK ?? "").trim().toLowerCase() === "true",
    staffInvitations:
      String(process.env.FEATURE_STAFF_INVITATIONS ?? "").trim().toLowerCase() === "true",
    sixWeekScriptGuidance:
      String(process.env.FEATURE_SIX_WEEK_SCRIPT_GUIDANCE ?? "").trim().toLowerCase() === "true",
    sixWeekCareRecoveryStatus:
      String(process.env.FEATURE_SIX_WEEK_CARE_RECOVERY_STATUS ?? "").trim().toLowerCase() === "true",
  };
}

export function isMinistryCommunicationLedgerEnabled(
  flags: Pick<
    FeatureFlags,
    "ministryCommunicationLedger" | "phase5Communications"
  > = getFeatureFlags()
): boolean {
  return flags.ministryCommunicationLedger || flags.phase5Communications;
}
