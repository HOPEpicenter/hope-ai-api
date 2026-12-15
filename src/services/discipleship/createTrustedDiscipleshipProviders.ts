import type { TableClient } from "@azure/data-tables";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { adaptCreationPathwayCatalog } from "../../domain/curriculum/creationPathwayCatalogAdapter";
import { canonicalSupportingEvidence, moduleIdentity, type ModuleIdentity } from "../../domain/discipleship/completionEvidence";
import { validEnrollmentIdentifier, validUtcTimestamp } from "../../domain/discipleship/participantEnrollment";
import { enrollmentMatchesCatalog } from "../../domain/discipleship/stageAdvancement";
import type { MentorAssignment } from "../../domain/discipleship/mentorAssignment";
import { enrollmentPartitionKey, enrollmentRevisionAction, StageAdvancementStorageRepository } from "../../repositories/participantEnrollmentStorageRepository";
import { DiscipleshipMentorAssignmentStorageRepository } from "../../repositories/discipleshipMentorAssignmentStorageRepository";
import { resolveTrustedMinistryAuthorizationContext } from "../authorization/resolveTrustedMinistryAuthorizationContext";
import { createDiscipleshipComposition, type DiscipleshipCompositionDependencies } from "./createDiscipleshipComposition";

type Dependencies = Omit<DiscipleshipCompositionDependencies, "catalog" | "readSupportingEvidence" | "readMentorSuitability" | "mentorWriteGuard"> & {
  readCatalogBytes: () => Promise<Uint8Array>;
  trustedSha256: string;
  ownerStaffIds: readonly string[];
  table: DiscipleshipCompositionDependencies["table"] & Pick<TableClient,"deleteEntity">;
};
type ReviewRequest = ModuleIdentity & { accessToken: string; requestId: string; basis: "pastor_observed_learning"; observation: string };
type Review = ModuleIdentity & { sourceRef: string; requestId: string; basis: "pastor_observed_learning"; observation: string; reviewer: string; recordedAt: string };
type Withdrawal = ModuleIdentity & { sourceRef: string; requestId: string; reviewer: string; recordedAt: string; expectedRevision: number; revisionAfter: number };
type MentorApproval = { mentorStaffId: string; evidenceRef: string; requestId: string; reviewer: string; recordedAt: string; basis: "pastor_reviewed_suitability" };
type MentorWithdrawal = { mentorStaffId: string; evidenceRef: string; requestId: string; reviewer: string; recordedAt: string };
type Activation = { curriculumId: string; curriculumVersion: string; sourceSha256: string; requestId: string; owner: string; recordedAt: string; decision: "approved_for_operational_use" };
function requireCondition(value: unknown, code = "PROVIDER_INVALID"): asserts value { if (!value) throw new Error(code); }
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  requireCondition(value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === fields.length && fields.every(k => Object.prototype.hasOwnProperty.call(value,k)));
}
const id = validEnrollmentIdentifier;
const utc = validUtcTimestamp;
const digest = (values: readonly string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const sourceRef = (v: ModuleIdentity, requestId: string) => `learning-${digest([v.visitorId,v.curriculumId,v.curriculumVersion,requestId])}`;
const mentorKey = (staffId: string) => `mentor-suitability-${digest([staffId])}`;
const approvalRef = (staffId: string, requestId: string) => `suitability-${digest([staffId,requestId])}`;
function missing(error: unknown) {
  const e = error as {statusCode?: number; code?: string; details?: {errorCode?:string}};
  return e?.statusCode === 404 && ["ResourceNotFound","EntityNotFound"].includes(e.details?.errorCode ?? e.code ?? "");
}
function sameIntent<T extends {recordedAt:string}>(a:T,b:T) {
  const {recordedAt: _a,...x}=a, {recordedAt: _b,...y}=b;
  return isDeepStrictEqual(x,y);
}

/** Disconnected provider composition. Pastoral firsthand observation is an explicit
 * human attestation, not independently automated proof of learning. No private
 * source, review narrative, raw store or administrator key is returned to Passport.
 * Mentor guard is intentionally non-expiring: uncertainty requires reconciliation,
 * never a timeout-based release. No runtime route or live configuration here. */
export async function createTrustedDiscipleshipProviders(input: Dependencies) {
  const {table, now, readCatalogBytes, trustedSha256} = input;
  const ownerStaffIds = [...input.ownerStaffIds];
  requireCondition(typeof table.deleteEntity === "function" && ownerStaffIds.length > 0 && ownerStaffIds.every(id) && /^[a-f0-9]{64}$/.test(trustedSha256));
  const verification = structuredClone(input.verification);
  const authorization = { ...input.authorization };
  async function freshCatalog() { return adaptCreationPathwayCatalog(await readCatalogBytes(),trustedSha256); }
  const {catalog} = await freshCatalog();
  const enrollments = new StageAdvancementStorageRepository(table,catalog);
  const assignments = new DiscipleshipMentorAssignmentStorageRepository(table);
  const activationKey = `curriculum-activation-${digest([catalog.curriculumId,catalog.version])}`;
  async function pastor(token:string, owner=false) {
    const actor = await resolveTrustedMinistryAuthorizationContext(token,verification,{
      ...authorization, readMinistryAreas: async () => {throw new Error("ACCESS_DENIED");}
    }).catch(()=>{throw new Error("ACCESS_DENIED");});
    requireCondition(actor.active && actor.role === "pastor" && id(actor.verifiedStaffId) && (!owner || ownerStaffIds.includes(actor.verifiedStaffId)),"ACCESS_DENIED");
    return actor.verifiedStaffId;
  }
  function time() { const value=now(); requireCondition(utc(value)); return value; }
  async function entity(pk:string,rk:string) {
    try {const e=await table.getEntity(pk,rk);requireCondition(e.partitionKey===pk && e.rowKey===rk,"PROVIDER_CORRUPT");return e;}
    catch(error) {if(missing(error))return null;throw error;}
  }
  async function read<T>(pk:string,rk:string,kind:string,validate:(v:unknown)=>T):Promise<T|null> {
    const e=await entity(pk,rk); if(!e)return null;
    requireCondition(e.schemaVersion===1 && e.recordType===kind && typeof e.recordJson==="string" && Buffer.byteLength(e.recordJson,"utf8")<=16384,"PROVIDER_CORRUPT");
    const value=validate(JSON.parse(e.recordJson));
    requireCondition(JSON.stringify(value)===e.recordJson,"PROVIDER_CORRUPT"); return value;
  }
  function row(pk:string,rk:string,kind:string,value:unknown) {
    const recordJson=JSON.stringify(value); requireCondition(Buffer.byteLength(recordJson,"utf8")<=16384);
    return {partitionKey:pk,rowKey:rk,schemaVersion:1,recordType:kind,recordJson};
  }
  async function create<T extends {recordedAt:string}>(pk:string,rk:string,kind:string,value:T,validate:(v:unknown)=>T) {
    let created=true;try {await table.createEntity(row(pk,rk,kind,value));}catch{created=false;}
    const confirmed=await read(pk,rk,kind,validate);
    requireCondition(confirmed && sameIntent(confirmed,value) && (!created || isDeepStrictEqual(confirmed,value)),"PROVIDER_WRITE_UNCONFIRMED");
    return {created,record:confirmed};
  }
  function validateReview(v:unknown):Review {
    exact(v,["visitorId","curriculumId","curriculumVersion","moduleId","week","sourceRef","requestId","basis","observation","reviewer","recordedAt"]);
    const r=v as Review;
    moduleIdentity(r,catalog); requireCondition(id(r.requestId)&&id(r.reviewer)&&utc(r.recordedAt)&&r.sourceRef===sourceRef(r,r.requestId)&&r.basis==="pastor_observed_learning"&&typeof r.observation==="string"&&r.observation.trim()===r.observation&&r.observation.length>=10&&r.observation.length<=2000);
    return r;
  }
  function validateWithdrawal(v:unknown):Withdrawal {
    exact(v,["visitorId","curriculumId","curriculumVersion","moduleId","week","sourceRef","requestId","reviewer","recordedAt","expectedRevision","revisionAfter"]);
    const r=v as Withdrawal;moduleIdentity(r,catalog);requireCondition(id(r.sourceRef)&&id(r.requestId)&&id(r.reviewer)&&utc(r.recordedAt)&&Number.isSafeInteger(r.expectedRevision)&&r.expectedRevision>=0&&Number.isSafeInteger(r.revisionAfter)&&r.revisionAfter===r.expectedRevision+1);return r;
  }
  function validateApproval(v:unknown):MentorApproval {
    exact(v,["mentorStaffId","evidenceRef","requestId","reviewer","recordedAt","basis"]);const r=v as MentorApproval;
    requireCondition(id(r.mentorStaffId)&&id(r.requestId)&&id(r.reviewer)&&utc(r.recordedAt)&&r.evidenceRef===approvalRef(r.mentorStaffId,r.requestId)&&r.basis==="pastor_reviewed_suitability");return r;
  }
  function validateMentorWithdrawal(v:unknown):MentorWithdrawal {
    exact(v,["mentorStaffId","evidenceRef","requestId","reviewer","recordedAt"]);const r=v as MentorWithdrawal;requireCondition(id(r.mentorStaffId)&&id(r.evidenceRef)&&id(r.requestId)&&id(r.reviewer)&&utc(r.recordedAt));return r;
  }
  function validateActivation(v:unknown):Activation {
    exact(v,["curriculumId","curriculumVersion","sourceSha256","requestId","owner","recordedAt","decision"]);const r=v as Activation;
    requireCondition(r.curriculumId===catalog.curriculumId&&r.curriculumVersion===catalog.version&&r.sourceSha256===trustedSha256&&id(r.requestId)&&id(r.owner)&&utc(r.recordedAt)&&r.decision==="approved_for_operational_use");return r;
  }
  async function reviewFor(identity:ModuleIdentity,ref:string) {
    const m=moduleIdentity(identity,catalog);requireCondition(id(ref));const pk=enrollmentPartitionKey(m.visitorId,m.curriculumId);
    const r=await read(pk,`learning-review-${ref}`,"learning-review",validateReview);
    requireCondition(r&&r.sourceRef===ref&&isDeepStrictEqual(moduleIdentity(r,catalog),m),"LEARNING_SOURCE_UNAVAILABLE");return r;
  }
  async function readSupportingEvidence(identity:ModuleIdentity,ref:string) {
    const m=moduleIdentity(identity,catalog);const pk=enrollmentPartitionKey(m.visitorId,m.curriculumId);
    const r=await reviewFor(m,ref);
    const w=await read(pk,`learning-withdrawal-${ref}`,"learning-withdrawal",validateWithdrawal);
    requireCondition(!w,"LEARNING_SOURCE_WITHDRAWN");
    let count=0;
    for await(const e of table.listEntities({queryOptions:{filter:`PartitionKey eq '${pk}' and RowKey ge 'learning-withdrawal-request-' and RowKey lt 'learning-withdrawal-request.'`}})) {
      requireCondition(++count<=4096&&e.partitionKey===pk&&e.schemaVersion===1&&e.recordType==="learning-withdrawal-request"&&typeof e.recordJson==="string"&&Buffer.byteLength(e.recordJson,"utf8")<=16384,"PROVIDER_CORRUPT");
      const receipt=validateWithdrawal(JSON.parse(e.recordJson));
      requireCondition(e.rowKey===`learning-withdrawal-request-${receipt.requestId}`&&receipt.visitorId===m.visitorId&&receipt.curriculumId===m.curriculumId&&JSON.stringify(receipt)===e.recordJson,"PROVIDER_CORRUPT");
      requireCondition(receipt.sourceRef!==ref,"LEARNING_SOURCE_WITHDRAWN");
    }
    requireCondition(!await entity(pk,`completion-source-${ref}`),"LEARNING_SOURCE_ALREADY_CONSUMED");
    return canonicalSupportingEvidence({...m,kind:"module_learning_evidence",sourceRef:ref,recordedAt:r.recordedAt},m,catalog);
  }
  async function mentorApproval(staffId:string) {
    requireCondition(id(staffId));const pk=mentorKey(staffId);
    const a=await read(pk,"approval","mentor-suitability-approval",validateApproval);
    const w=await read(pk,"withdrawal","mentor-suitability-withdrawal",validateMentorWithdrawal);
    requireCondition((!a||a.mentorStaffId===staffId)&&(!w||(a&&w.mentorStaffId===staffId&&w.evidenceRef===a.evidenceRef&&Date.parse(w.recordedAt)>=Date.parse(a.recordedAt))),"PROVIDER_CORRUPT");
    return {a,w};
  }
  async function readMentorSuitability(staffId:string) {
    const {a,w}=await mentorApproval(staffId);return a&&!w?[{mentorStaffId:staffId,status:"approved" as const,evidenceRef:a.evidenceRef}]:[];
  }
  // Separate mentor and participant partitions cannot share an Azure Table
  // transaction. Serialize all approval mutations and assignment writes with
  // one durable, conditional guard per mentor. Never steal or expire a guard.
  async function guarded<T>(staffId:string,intent:Readonly<{operation:string;requestId:string;visitorId?:string;curriculumId?:string}>,work:(startWrite:()=>void)=>Promise<T>):Promise<T> {
    const pk=mentorKey(staffId), token=randomUUID(), intentJson=JSON.stringify(intent);
    try {await table.createEntity({partitionKey:pk,rowKey:"guard",schemaVersion:1,recordType:"mentor-provider-guard",token,intentJson,recordedAt:time()});}catch{/* exact readback below */}
    const guard=await entity(pk,"guard");
    requireCondition(guard&&guard.token===token&&guard.intentJson===intentJson&&utc(guard.recordedAt)&&guard.schemaVersion===1&&guard.recordType==="mentor-provider-guard"&&typeof guard.etag==="string"&&guard.etag&&guard.etag!=="*","MENTOR_PROVIDER_BUSY");
    let writing=false, completed=false;
    try {const result=await work(()=>{writing=true;});completed=true;return result;}
    finally {
      // A failed ambiguous write retains the guard. A matching durable readback
      // must be established by work before it can return successfully.
      if(completed||!writing) {
        try {await table.deleteEntity(pk,"guard",{etag:guard.etag});}
        catch {const after=await entity(pk,"guard");requireCondition(!after||after.token!==token,"MENTOR_GUARD_RELEASE_UNCONFIRMED");}
      }
    }
  }
  async function mentorWriteGuard(candidate:MentorAssignment,persist:()=>Promise<"created"|"exists">) {
    return guarded(candidate.mentorStaffId,{operation:"assign",requestId:candidate.requestId,visitorId:candidate.visitorId,curriculumId:candidate.curriculumId},async startWrite=>{
      const {a,w}=await mentorApproval(candidate.mentorStaffId);requireCondition(a&&!w&&a.evidenceRef===candidate.suitabilityEvidenceRef,"MENTOR_UNSUITABLE");
      startWrite();try{return await persist();}catch{
        // Assignment is create-only at its existing participant identity. A
        // validated existing row rules out a later competing create at that key.
        const existing=await assignments.get(candidate.visitorId,candidate.curriculumId);
        requireCondition(existing,"MENTOR_ASSIGNMENT_UNCONFIRMED");
        return "exists" as const;
      }
    });
  }
  async function requireActivation() {
    const fresh=await freshCatalog();requireCondition(fresh.catalog.curriculumId===catalog.curriculumId&&fresh.catalog.version===catalog.version,"ACTIVATION_UNAVAILABLE");
    const record=await read(activationKey,"approval","curriculum-activation",validateActivation);requireCondition(record&&ownerStaffIds.includes(record.owner),"ACTIVATION_REQUIRED");return record;
  }
  return Object.freeze({
    async approveCurriculum(request:{accessToken:string;requestId:string;decision:"approved_for_operational_use";curriculumId:string;curriculumVersion:string;sourceSha256:string}) {
      request=structuredClone(request);const owner=await pastor(request.accessToken,true);
      exact(request,["accessToken","requestId","decision","curriculumId","curriculumVersion","sourceSha256"]);
      const fresh=await freshCatalog();requireCondition(request.curriculumId===fresh.catalog.curriculumId&&request.curriculumVersion===fresh.catalog.version&&request.sourceSha256===fresh.sourceSha256&&request.decision==="approved_for_operational_use"&&id(request.requestId),"ACTIVATION_INVALID");
      const record=validateActivation({curriculumId:request.curriculumId,curriculumVersion:request.curriculumVersion,sourceSha256:request.sourceSha256,requestId:request.requestId,owner,recordedAt:time(),decision:request.decision});
      return create(activationKey,"approval","curriculum-activation",record,validateActivation);
    },
    async recordLearningReview(request:ReviewRequest) {
      request=structuredClone(request);const reviewer=await pastor(request.accessToken);await requireActivation();
      exact(request,["accessToken","visitorId","curriculumId","curriculumVersion","moduleId","week","requestId","basis","observation"]);
      const m=moduleIdentity(request,catalog);const head=await enrollments.readHead(m.visitorId,m.curriculumId);
      requireCondition(head&&enrollmentMatchesCatalog(head.enrollment,catalog),"ENROLLMENT_UNAVAILABLE");
      const record=validateReview({...m,sourceRef:sourceRef(m,request.requestId),requestId:request.requestId,basis:request.basis,observation:request.observation,reviewer,recordedAt:time()});
      requireCondition(Date.parse(record.recordedAt)>=Date.parse(head.enrollment.enrolledAt));
      const saved=await create(enrollmentPartitionKey(m.visitorId,m.curriculumId),`learning-review-${record.sourceRef}`,"learning-review",record,validateReview);
      return {created:saved.created,sourceRef:saved.record.sourceRef};
    },
    async withdrawUnusedLearningReview(request:ModuleIdentity&{accessToken:string;sourceRef:string;requestId:string;expectedRevision:number}) {
      request=structuredClone(request);const reviewer=await pastor(request.accessToken);await requireActivation();
      exact(request,["accessToken","visitorId","curriculumId","curriculumVersion","moduleId","week","sourceRef","requestId","expectedRevision"]);
      const m=moduleIdentity(request,catalog), pk=enrollmentPartitionKey(m.visitorId,m.curriculumId), rk=`learning-withdrawal-${request.sourceRef}`, receiptKey=`learning-withdrawal-request-${request.requestId}`;
      const record=validateWithdrawal({...m,sourceRef:request.sourceRef,requestId:request.requestId,reviewer,recordedAt:time(),expectedRevision:request.expectedRevision,revisionAfter:request.expectedRevision+1});
      const head=await enrollments.readHead(m.visitorId,m.curriculumId);requireCondition(head&&enrollmentMatchesCatalog(head.enrollment,catalog),"ENROLLMENT_UNAVAILABLE");
      const old=await read(pk,rk,"learning-withdrawal",validateWithdrawal);
      const priorReceipt=await read(pk,receiptKey,"learning-withdrawal-request",validateWithdrawal);
      if(old||priorReceipt){requireCondition(old&&priorReceipt&&isDeepStrictEqual(old,priorReceipt)&&sameIntent(old,record)&&head.revision>=old.revisionAfter,"RETRY_CONFLICT");return {created:false,record:old};}
      requireCondition(head.revision===request.expectedRevision&&typeof head.etag==="string"&&head.etag&&head.etag!=="*","STALE_REVISION");
      const review=await reviewFor(m,request.sourceRef);requireCondition(Date.parse(record.recordedAt)>=Date.parse(review.recordedAt));
      // Already consumed references are permanently non-reusable. Withdraw a
      // verified completion through Phase 41, not this unused-source command.
      requireCondition(!await entity(pk,`completion-source-${request.sourceRef}`),"USE_EXISTING_COMPLETION_CORRECTION");
      let created=true;try {await table.submitTransaction([["create",row(pk,rk,"learning-withdrawal",record)],["create",row(pk,receiptKey,"learning-withdrawal-request",record)],enrollmentRevisionAction(head.enrollment,record.revisionAfter,head.etag,head.pendingReviewRefs)]);}catch{created=false;}
      const confirmed=await read(pk,rk,"learning-withdrawal",validateWithdrawal);const receipt=await read(pk,receiptKey,"learning-withdrawal-request",validateWithdrawal);const after=await enrollments.readHead(m.visitorId,m.curriculumId);
      requireCondition(confirmed&&receipt&&isDeepStrictEqual(confirmed,receipt)&&sameIntent(confirmed,record)&&after&&after.revision>=confirmed.revisionAfter,"LEARNING_WITHDRAWAL_UNCONFIRMED");return {created,record:confirmed};
    },
    async approveMentor(request:{accessToken:string;mentorStaffId:string;requestId:string;basis:"pastor_reviewed_suitability"}) {
      request=structuredClone(request);const reviewer=await pastor(request.accessToken);await requireActivation();
      exact(request,["accessToken","mentorStaffId","requestId","basis"]);
      const record=validateApproval({mentorStaffId:request.mentorStaffId,evidenceRef:approvalRef(request.mentorStaffId,request.requestId),requestId:request.requestId,reviewer,recordedAt:time(),basis:request.basis});
      const staff=await authorization.readStaffDirectory();requireCondition(Array.isArray(staff)&&staff.filter(s=>s.staffId===record.mentorStaffId).length===1&&staff.some(s=>s.staffId===record.mentorStaffId&&s.status==="active"),"MENTOR_UNAVAILABLE");
      return guarded(record.mentorStaffId,{operation:"approve",requestId:record.requestId},async startWrite=>{const {a,w}=await mentorApproval(record.mentorStaffId);requireCondition(!w,"MENTOR_APPROVAL_WITHDRAWN");if(a){requireCondition(sameIntent(a,record),"RETRY_CONFLICT");return {created:false,record:a};}startWrite();return create(mentorKey(record.mentorStaffId),"approval","mentor-suitability-approval",record,validateApproval);});
    },
    async withdrawMentor(request:{accessToken:string;mentorStaffId:string;evidenceRef:string;requestId:string}) {
      request=structuredClone(request);const reviewer=await pastor(request.accessToken);await requireActivation();exact(request,["accessToken","mentorStaffId","evidenceRef","requestId"]);
      const record=validateMentorWithdrawal({mentorStaffId:request.mentorStaffId,evidenceRef:request.evidenceRef,requestId:request.requestId,reviewer,recordedAt:time()});
      return guarded(record.mentorStaffId,{operation:"withdraw",requestId:record.requestId},async startWrite=>{const {a,w}=await mentorApproval(record.mentorStaffId);requireCondition(a&&a.evidenceRef===record.evidenceRef&&Date.parse(record.recordedAt)>=Date.parse(a.recordedAt),"MENTOR_APPROVAL_UNAVAILABLE");if(w){requireCondition(sameIntent(w,record),"RETRY_CONFLICT");return {created:false,record:w};}startWrite();return create(mentorKey(record.mentorStaffId),"withdrawal","mentor-suitability-withdrawal",record,validateMentorWithdrawal);});
    },
    async compose(accessToken:string) {
      await pastor(accessToken);await requireActivation();
      return createDiscipleshipComposition({...input,catalog,verification,authorization,readSupportingEvidence,readMentorSuitability,mentorWriteGuard});
    }
  });
}
