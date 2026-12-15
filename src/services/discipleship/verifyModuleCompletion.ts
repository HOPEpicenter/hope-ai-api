import { readCurriculumCatalog, type CurriculumCatalog } from "../../domain/curriculum/curriculumCatalog";
import { canonicalCompletion, canonicalSupportingEvidence, completionRef, moduleIdentity,
  canonicalCorrectionIntent, type EvidenceCorrectionIntent, type EvidenceCorrection, type ModuleIdentity, type VerifiedModuleCompletion } from "../../domain/discipleship/completionEvidence";
import { validEnrollmentIdentifier, validUtcTimestamp } from "../../domain/discipleship/participantEnrollment";
import { enrollmentMatchesCatalog } from "../../domain/discipleship/stageAdvancement";
import type { ParticipantEnrollmentRepository } from "../../repositories/participantEnrollmentRepository";
import type { DiscipleshipCompletionEvidenceRepository, DiscipleshipCompletionEvidenceStorageRepository } from "../../repositories/discipleshipCompletionEvidenceRepository";
import { resolveTrustedMinistryAuthorizationContext, type ResolveTrustedMinistryAuthorizationContextDependencies } from "../authorization/resolveTrustedMinistryAuthorizationContext";
import type { EntraStaffTokenVerificationConfiguration } from "../authorization/verifyEntraStaffAccessToken";

export type VerifyModuleCompletionRequest = ModuleIdentity & Readonly<{
  accessToken: string; requestId: string; supportingEvidenceRef: string; attestation: "reviewed_module_completion";
}>;
export type VerifyModuleCompletionDependencies = {
  verification: EntraStaffTokenVerificationConfiguration;
  authorization: Required<ResolveTrustedMinistryAuthorizationContextDependencies>;
  enrollments: Pick<ParticipantEnrollmentRepository, "get">;
  catalog: CurriculumCatalog;
  repository: DiscipleshipCompletionEvidenceRepository;
  // Trusted injected server-side source, not caller JSON. Live provider and
  // correction semantics must be separately approved before runtime wiring.
  readSupportingEvidence: (identity: ModuleIdentity, sourceRef: string) => Promise<unknown>;
  now: () => string;
};
async function authorizeEvidencePastor(accessToken: string, deps: Pick<VerifyModuleCompletionDependencies, "verification" | "authorization">): Promise<string> {
  try {
    if (typeof accessToken !== "string" || !accessToken.trim() || !deps.authorization.readStaffDirectory ||
        !deps.authorization.resolveSigningKey || !deps.authorization.readMinistryAreas) throw new Error("ACCESS_DENIED");
    const actor = await resolveTrustedMinistryAuthorizationContext(accessToken, deps.verification, {
      readStaffDirectory: deps.authorization.readStaffDirectory, resolveSigningKey: deps.authorization.resolveSigningKey,
      readMinistryAreas: async () => { throw new Error("ACCESS_DENIED"); }
    });
    if (actor.active !== true || actor.role !== "pastor" || !validEnrollmentIdentifier(actor.verifiedStaffId)) throw new Error("ACCESS_DENIED");
    return actor.verifiedStaffId;
  } catch { throw new Error("ACCESS_DENIED"); }
 }
export async function verifyModuleCompletion(input: VerifyModuleCompletionRequest, deps: VerifyModuleCompletionDependencies): Promise<{ created: boolean; completion: VerifiedModuleCompletion }> {
  // Copy caller values before the asynchronous authorization and source reads.
  input = Object.freeze({ ...input });
  const actorId = await authorizeEvidencePastor(input.accessToken, deps);
  if (!validEnrollmentIdentifier(input.requestId) || !validEnrollmentIdentifier(input.supportingEvidenceRef) ||
      input.attestation !== "reviewed_module_completion" || Object.keys(input).length !== 9 ||
      !["accessToken", "visitorId", "curriculumId", "curriculumVersion", "moduleId", "week", "requestId", "supportingEvidenceRef", "attestation"].every(k => Object.prototype.hasOwnProperty.call(input, k))) {
    // Nine allowed fields; reject extra caller-controlled identity/time/provenance.
    throw new Error("INVALID_INPUT");
  }
  const catalog = readCurriculumCatalog(deps.catalog);
  const identity = moduleIdentity(input, catalog);
  const enrollment = await deps.enrollments.get(identity.visitorId, identity.curriculumId).catch(() => { throw new Error("ENROLLMENT_UNAVAILABLE"); });
  if (!enrollmentMatchesCatalog(enrollment, catalog) || enrollment.visitorId !== identity.visitorId) throw new Error("ENROLLMENT_UNAVAILABLE");
  const enrolledAt = enrollment.enrolledAt;
  const find = async () => {
    const history = await deps.repository.readHistory(identity);
    const existing = history.records.find(r => r.requestId === input.requestId);
    if (existing) {
      if (existing.moduleId !== identity.moduleId || existing.week !== identity.week || existing.verifiedByStaffId !== actorId ||
          existing.supportingEvidence.sourceRef !== input.supportingEvidenceRef || existing.attestation !== input.attestation) throw new Error("RETRY_CONFLICT");
      return { existing, replacement: false };
    }
    if (history.corrections.some(c => c.requestId === input.requestId)) throw new Error("RETRY_CONFLICT");
    if (history.active.some(r => r.moduleId === identity.moduleId) || history.records.some(r => r.supportingEvidence.sourceRef === input.supportingEvidenceRef)) throw new Error("COMPLETION_CONFLICT");
    return { existing: null, replacement: history.records.some(r => r.moduleId === identity.moduleId) };
  };
  const { existing, replacement } = await find();
  if (existing) return { created: false, completion: existing };
  let supportingEvidence;
  try {
    supportingEvidence = canonicalSupportingEvidence(await deps.readSupportingEvidence(Object.freeze(identity), input.supportingEvidenceRef), identity, catalog);
    if (supportingEvidence.sourceRef !== input.supportingEvidenceRef || Date.parse(supportingEvidence.recordedAt) < Date.parse(enrolledAt)) throw new Error("INVALID_SUPPORTING_EVIDENCE");
  } catch { throw new Error("SUPPORTING_EVIDENCE_UNAVAILABLE"); }
  const verifiedAt = deps.now();
  if (!validUtcTimestamp(verifiedAt)) throw new Error("INVALID_VERIFICATION_TIME");
  const completion = canonicalCompletion({ ...identity, status: "verified", evidenceRef: completionRef(identity, replacement ? input.requestId : undefined), verifiedByStaffId: actorId,
    verifiedAt, requestId: input.requestId, supportingEvidence, attestation: input.attestation }, catalog);
  let result: "created" | "uncertain";
  try { result = await deps.repository.createIfAbsent(completion); } catch { result = "uncertain"; }
  const { existing: confirmed } = await find();
  if (!confirmed || JSON.stringify(confirmed.supportingEvidence) !== JSON.stringify(completion.supportingEvidence)) throw new Error("COMPLETION_UNAVAILABLE");
  if (result === "created" && JSON.stringify(confirmed) !== JSON.stringify(completion)) throw new Error("COMPLETION_UNAVAILABLE");
  return { created: result === "created", completion: confirmed };
}

export type CorrectModuleCompletionRequest = Omit<EvidenceCorrectionIntent, "actorStaffId" | "correctedAt"> & Readonly<{accessToken:string}>;
export type CorrectModuleCompletionDependencies = Pick<VerifyModuleCompletionDependencies,"verification" | "authorization" | "catalog" | "now"> & {
  repository: Pick<DiscipleshipCompletionEvidenceStorageRepository,"correct">;
};
/** Explicit withdrawal or resolution. Caller never supplies actor or timestamp. */
export async function correctModuleCompletion(input: CorrectModuleCompletionRequest, deps: CorrectModuleCompletionDependencies): Promise<{created:boolean;correction:EvidenceCorrection}> {
  input=Object.freeze({...input});
  const actorStaffId=await authorizeEvidencePastor(input.accessToken,deps);
  const {accessToken: _token,...raw}=input;
  // Validate original keys before adding server-owned fields; overwriting an
  // untrusted actor or timestamp is not a substitute for rejecting it.
  const allowed=["visitorId","curriculumId","curriculumVersion","moduleId","week","action","requestId","targetEvidenceRef","replacementEvidenceRef","reason","expectedRevision"];
  if(Object.keys(raw).length!==allowed.length || !allowed.every(k=>Object.prototype.hasOwnProperty.call(raw,k))) throw new Error("INVALID_INPUT");
  const intent=canonicalCorrectionIntent({...raw,actorStaffId,correctedAt:deps.now()},deps.catalog);
  return deps.repository.correct(intent);
}
