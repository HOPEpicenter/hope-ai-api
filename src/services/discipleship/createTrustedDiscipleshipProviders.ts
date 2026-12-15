import type { TableClient, TransactionAction } from "@azure/data-tables";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { adaptCreationPathwayCatalog } from "../../domain/curriculum/creationPathwayCatalogAdapter";
import { canonicalSupportingEvidence, moduleIdentity, type ModuleIdentity } from "../../domain/discipleship/completionEvidence";
import { validEnrollmentIdentifier, validUtcTimestamp } from "../../domain/discipleship/participantEnrollment";
import { enrollmentMatchesCatalog } from "../../domain/discipleship/stageAdvancement";
import type { MentorAssignment } from "../../domain/discipleship/mentorAssignment";
import { enrollmentPartitionKey, enrollmentRevisionAction, StageAdvancementStorageRepository } from "../../repositories/participantEnrollmentStorageRepository";
import { DiscipleshipMentorAssignmentStorageRepository, canonicalAssignment } from "../../repositories/discipleshipMentorAssignmentStorageRepository";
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
type DecisionIntent = {operation:"approve";record:MentorApproval;previousEvidenceRef:null}|{operation:"reapprove";record:MentorApproval;previousEvidenceRef:string}|{operation:"withdraw";record:MentorWithdrawal};
type MentorIntent = DecisionIntent|{operation:"assign";candidate:MentorAssignment};
type MentorDecision = {sequence:number;operationId:string;intent:DecisionIntent};
type MentorHistoryHead = {sequence:number;activeEvidenceRef:string|null;legacyHash:string};
type MentorStart = {operationId:string;intent:MentorIntent;recordedAt:string};
type MentorGuard = {token:string;intent:MentorIntent;etag:string;recordedAt:string};
type MentorTerminal = {operationId:string;mentorStaffId:string;intent:MentorIntent;outcome:"committed"|"cancelled"|"unchanged";resolution:"normal"|"recovered";resolvedByStaffId:string;requestId:string;recordedAt:string;decisionSequence:number|null};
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
 * Mentor guards are non-expiring; recovery records an atomic terminal outcome,
 * never a timeout-based release. No runtime route or live configuration here. */
export async function createTrustedDiscipleshipProviders(input: Dependencies) {
  const {table, now, readCatalogBytes, trustedSha256} = input;
  const ownerStaffIds = [...input.ownerStaffIds];
  requireCondition(typeof table.submitTransaction === "function" && ownerStaffIds.length > 0 && ownerStaffIds.every(id) && /^[a-f0-9]{64}$/.test(trustedSha256));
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
  function validateMentorIntent(v:unknown):MentorIntent {
    requireCondition(v && typeof v==="object" && !Array.isArray(v));
    const value=v as MentorIntent;
    if(value.operation==="assign") {
      exact(v,["operation","candidate"]);
      const candidate=canonicalAssignment(value.candidate);
      requireCondition(isDeepStrictEqual(candidate,value.candidate)&&candidate.curriculumId===catalog.curriculumId&&candidate.curriculumVersion===catalog.version,"MENTOR_INTENT_INVALID");
      return {operation:"assign",candidate};
    }
    if(value.operation==="approve"||value.operation==="reapprove") {
      exact(v,["operation","record","previousEvidenceRef"]);
      const record=validateApproval(value.record);
      if(value.operation==="approve") {requireCondition(value.previousEvidenceRef===null);return {operation:"approve",record,previousEvidenceRef:null};}
      requireCondition(id(value.previousEvidenceRef));return {operation:"reapprove",record,previousEvidenceRef:value.previousEvidenceRef};
    }
    exact(v,["operation","record"]);requireCondition(value.operation==="withdraw");
    return {operation:"withdraw",record:validateMentorWithdrawal(value.record)};
  }
  function staffOf(intent:MentorIntent) {return intent.operation==="assign"?intent.candidate.mentorStaffId:intent.record.mentorStaffId;}
  function actorOf(intent:MentorIntent) {return intent.operation==="assign"?intent.candidate.assignedByStaffId:intent.record.reviewer;}
  function requestOf(intent:MentorIntent) {return intent.operation==="assign"?intent.candidate.requestId:intent.record.requestId;}
  function sameDecision(a:DecisionIntent,b:DecisionIntent) {
    return a.operation===b.operation&&sameIntent(a.record,b.record)&&
      (a.operation==="withdraw"||b.operation==="withdraw"||a.previousEvidenceRef===b.previousEvidenceRef);
  }
  function validateDecision(v:unknown):MentorDecision {
    exact(v,["sequence","operationId","intent"]);
    requireCondition(Number.isSafeInteger(v.sequence)&&Number(v.sequence)>0&&id(v.operationId));
    const intent=validateMentorIntent(v.intent);requireCondition(intent.operation!=="assign");
    return {sequence:Number(v.sequence),operationId:v.operationId,intent};
  }
  function validateHistoryHead(v:unknown):MentorHistoryHead {
    exact(v,["sequence","activeEvidenceRef","legacyHash"]);
    requireCondition(Number.isSafeInteger(v.sequence)&&Number(v.sequence)>0&&(v.activeEvidenceRef===null||id(v.activeEvidenceRef))&&typeof v.legacyHash==="string"&&/^[a-f0-9]{64}$/.test(v.legacyHash));
    return {sequence:Number(v.sequence),activeEvidenceRef:v.activeEvidenceRef,legacyHash:v.legacyHash};
  }
  function decisionKey(sequence:number) {return `suitability-decision-${String(sequence).padStart(12,"0")}`;}
  async function mentorHistory(staffId:string) {
    requireCondition(id(staffId));const pk=mentorKey(staffId);
    const before=await entity(pk,"suitability-head");
    // Phase 42C records, if present, remain immutable. A new head binds their
    // exact canonical content; no conversion or destructive migration.
    const a=await read(pk,"approval","mentor-suitability-approval",validateApproval);
    const w=await read(pk,"withdrawal","mentor-suitability-withdrawal",validateMentorWithdrawal);
    requireCondition((!a||a.mentorStaffId===staffId)&&(!w||(a&&w.mentorStaffId===staffId&&w.evidenceRef===a.evidenceRef&&Date.parse(w.recordedAt)>=Date.parse(a.recordedAt))),"PROVIDER_CORRUPT");
    const legacyHash=createHash("sha256").update(JSON.stringify([a,w])).digest("hex");
    let head:MentorHistoryHead|null=null;
    if(before) {
      requireCondition(before.schemaVersion===1&&before.recordType==="mentor-suitability-head"&&typeof before.recordJson==="string"&&Buffer.byteLength(before.recordJson,"utf8")<=16384&&typeof before.etag==="string"&&before.etag&&before.etag!=="*","PROVIDER_CORRUPT");
      head=validateHistoryHead(JSON.parse(before.recordJson));
      requireCondition(JSON.stringify(head)===before.recordJson&&head.legacyHash===legacyHash,"PROVIDER_CORRUPT");
    }
    const events:MentorDecision[]=[];
    for await(const e of table.listEntities({queryOptions:{filter:`PartitionKey eq '${pk}' and RowKey ge 'suitability-decision-' and RowKey lt 'suitability-decision.'`}})) {
      requireCondition(events.length<4096&&e.partitionKey===pk&&e.schemaVersion===1&&e.recordType==="mentor-suitability-decision"&&typeof e.recordJson==="string"&&Buffer.byteLength(e.recordJson,"utf8")<=16384,"PROVIDER_CORRUPT");
      const d=validateDecision(JSON.parse(e.recordJson));
      requireCondition(e.rowKey===decisionKey(d.sequence)&&staffOf(d.intent)===staffId&&JSON.stringify(d)===e.recordJson,"PROVIDER_CORRUPT");events.push(d);
    }
    events.sort((x,y)=>x.sequence-y.sequence);
    requireCondition(events.length===(head?.sequence??0),"PROVIDER_CORRUPT");
    let active:MentorApproval|null=a&&!w?a:null, lastWithdrawal:MentorWithdrawal|null=w;
    const intents:DecisionIntent[]=[];if(a)intents.push({operation:"approve",record:a,previousEvidenceRef:null});if(w)intents.push({operation:"withdraw",record:w});
    const requests=new Set(intents.map(x=>x.record.requestId));
    const operations=new Set<string>();
    requireCondition(requests.size===intents.length,"PROVIDER_CORRUPT");
    for(const [index,d] of events.entries()) {
      const intent=d.intent,record=intent.record,prior=intents[intents.length-1];
      requireCondition(d.sequence===index+1&&!requests.has(record.requestId)&&!operations.has(d.operationId)&&(!prior||Date.parse(record.recordedAt)>=Date.parse(prior.record.recordedAt)),"PROVIDER_CORRUPT");
      if(intent.operation==="approve") {
        requireCondition(intents.length===0&&!active,"PROVIDER_CORRUPT");active=intent.record;
      } else if(intent.operation==="reapprove") {
        requireCondition(!active&&prior?.operation==="withdraw"&&lastWithdrawal&&intent.previousEvidenceRef===lastWithdrawal.evidenceRef,"PROVIDER_CORRUPT");active=intent.record;
      } else {
        requireCondition(active&&intent.record.evidenceRef===active.evidenceRef,"PROVIDER_CORRUPT");active=null;lastWithdrawal=intent.record;
      }
      const terminal=await read(pk,`terminal-${d.operationId}`,"mentor-provider-terminal",validateTerminal);
      const start=await startFor(staffId,d.operationId);
      requireCondition(terminal&&start&&terminal.operationId===d.operationId&&terminal.mentorStaffId===staffId&&terminal.outcome==="committed"&&terminal.decisionSequence===d.sequence&&isDeepStrictEqual(terminal.intent,intent)&&isDeepStrictEqual(start.intent,intent),"PROVIDER_CORRUPT");
      intents.push(intent);requests.add(record.requestId);operations.add(d.operationId);
    }
    requireCondition(!head||head.activeEvidenceRef===(active?.evidenceRef??null),"PROVIDER_CORRUPT");
    const after=await entity(pk,"suitability-head");
    requireCondition((!before&&!after)||(before&&after&&before.etag===after.etag&&before.recordJson===after.recordJson),"MENTOR_HISTORY_CHANGED");
    return {active,lastWithdrawal,intents,events,head,headEtag:before?.etag,legacyHash};
  }
  async function readMentorSuitability(staffId:string) {
    const {active}=await mentorHistory(staffId);return active?[{mentorStaffId:staffId,status:"approved" as const,evidenceRef:active.evidenceRef}]:[];
  }
  function validateTerminal(v:unknown):MentorTerminal {
    exact(v,["operationId","mentorStaffId","intent","outcome","resolution","resolvedByStaffId","requestId","recordedAt","decisionSequence"]);
    requireCondition(id(v.operationId)&&id(v.mentorStaffId)&&id(v.resolvedByStaffId)&&id(v.requestId)&&utc(v.recordedAt)&&["committed","cancelled","unchanged"].includes(String(v.outcome))&&["normal","recovered"].includes(String(v.resolution)));
    const intent=validateMentorIntent(v.intent);
    const t=v as MentorTerminal;
    requireCondition(staffOf(intent)===t.mentorStaffId&&(t.resolution!=="normal"||(t.resolvedByStaffId===actorOf(intent)&&t.requestId===requestOf(intent)))&&
      (t.outcome==="committed"&&intent.operation!=="assign"?Number.isSafeInteger(t.decisionSequence)&&Number(t.decisionSequence)>0:t.decisionSequence===null)&&
      (intent.operation!=="assign"||t.outcome!=="unchanged"),"PROVIDER_CORRUPT");
    return {...t,intent};
  }
  function validateStart(v:unknown):MentorStart {
    exact(v,["operationId","intent","recordedAt"]);requireCondition(id(v.operationId)&&utc(v.recordedAt));
    return {operationId:v.operationId,intent:validateMentorIntent(v.intent),recordedAt:v.recordedAt};
  }
  async function startFor(staffId:string,operationId:string) {
    const start=await read(mentorKey(staffId),`start-${operationId}`,"mentor-provider-start",validateStart);
    requireCondition(!start||(start.operationId===operationId&&staffOf(start.intent)===staffId),"PROVIDER_CORRUPT");return start;
  }
  async function terminalFor(staffId:string,operationId:string) {
    requireCondition(id(staffId)&&id(operationId));
    const t=await read(mentorKey(staffId),`terminal-${operationId}`,"mentor-provider-terminal",validateTerminal);
    if(!t)return null;
    const start=await startFor(staffId,operationId);
    requireCondition(t.mentorStaffId===staffId&&t.operationId===operationId&&start&&isDeepStrictEqual(start.intent,t.intent),"PROVIDER_CORRUPT");
    if(t.intent.operation==="assign") {
      const receipt=await assignments.readOperation(t.intent.candidate,operationId);
      requireCondition(receipt&&receipt.outcome===t.outcome,"PROVIDER_CORRUPT");
    } else {
      const h=await mentorHistory(staffId), d=h.events.find(e=>e.operationId===operationId);
      if(t.outcome==="committed")requireCondition(d&&d.sequence===t.decisionSequence&&isDeepStrictEqual(d.intent,t.intent),"PROVIDER_CORRUPT");
      else {
        requireCondition(!d,"PROVIDER_CORRUPT");
        const intent=t.intent;
        if(t.outcome==="unchanged")requireCondition(h.intents.some(x=>sameDecision(x,intent)),"PROVIDER_CORRUPT");
      }
    }
    return t;
  }
  async function readGuard(staffId:string):Promise<MentorGuard|null> {
    requireCondition(id(staffId));const e=await entity(mentorKey(staffId),"guard");if(!e)return null;
    // Legacy guards did not bind the exact candidate or operation receipt. They
    // cannot be safely cancelled by this protocol, even if the target is absent.
    requireCondition(e.schemaVersion===2&&e.recordType==="mentor-provider-guard","MENTOR_LEGACY_GUARD_REQUIRES_RECONCILIATION");
    requireCondition(id(e.token)&&utc(e.recordedAt)&&typeof e.intentJson==="string"&&Buffer.byteLength(e.intentJson,"utf8")<=16384&&typeof e.etag==="string"&&e.etag&&e.etag!=="*","PROVIDER_CORRUPT");
    const intent=validateMentorIntent(JSON.parse(e.intentJson));
    const start=await startFor(staffId,e.token);
    requireCondition(staffOf(intent)===staffId&&JSON.stringify(intent)===e.intentJson&&start&&start.recordedAt===e.recordedAt&&isDeepStrictEqual(start.intent,intent),"PROVIDER_CORRUPT");
    return {token:e.token,intent,etag:e.etag,recordedAt:e.recordedAt};
  }
  async function acquire(intent:MentorIntent) {
    intent=validateMentorIntent(intent);const staffId=staffOf(intent),pk=mentorKey(staffId),token=randomUUID(),intentJson=JSON.stringify(intent);
    const recordedAt=time();
    // The immutable start row prevents a retried/delayed guard-create request
    // from recreating the same guard after verified terminal release.
    const start=validateStart({operationId:token,intent,recordedAt});
    try{await table.submitTransaction([["create",row(pk,`start-${token}`,"mentor-provider-start",start)],["create",{partitionKey:pk,rowKey:"guard",schemaVersion:2,recordType:"mentor-provider-guard",token,intentJson,recordedAt}]]);}catch{/* exact readback below */}
    const guard=await readGuard(staffId);
    requireCondition(guard&&guard.token===token&&isDeepStrictEqual(guard.intent,intent),"MENTOR_PROVIDER_BUSY");
    requireCondition(!await terminalFor(staffId,token),"MENTOR_OPERATION_ALREADY_TERMINAL");return guard;
  }
  // The installed Tables SDK supports conditional updates in a batch but not
  // conditional delete tuples. Fence the exact guard in the same transaction
  // as the immutable terminal (and any suitability decision). Then delete only
  // the verified terminal guard with its freshly read exact ETag. A crash between
  // these steps leaves a recoverable terminal guard, not an open write window.
  async function releaseTerminalGuard(terminal:MentorTerminal) {
    const pk=mentorKey(terminal.mentorStaffId);
    const current=await entity(pk,"guard");
    if(!current||current.token!==terminal.operationId)return;
    const guard=await readGuard(terminal.mentorStaffId);
    if(!guard||guard.token!==terminal.operationId)return;
    requireCondition(isDeepStrictEqual(guard.intent,terminal.intent),"PROVIDER_CORRUPT");
    // A terminal row and this marker must have committed atomically. Legacy or
    // damaged terminal guards without the marker must not be blindly deleted.
    const fenced=await entity(pk,"guard");
    if(!fenced||fenced.token!==terminal.operationId)return;
    requireCondition(fenced.etag===guard.etag&&fenced.terminalOperationId===terminal.operationId,"MENTOR_GUARD_RELEASE_UNCONFIRMED");
    try {await table.deleteEntity(pk,"guard",{etag:guard.etag});}
    catch {
      const after=await entity(pk,"guard");
      requireCondition(!after||after.token!==terminal.operationId,"MENTOR_GUARD_RELEASE_UNCONFIRMED");
    }
  }
  async function finish(guard:MentorGuard,outcome:MentorTerminal["outcome"],resolution:MentorTerminal["resolution"],reviewer:string,requestId:string,actions:TransactionAction[]=[],sequence:number|null=null) {
    const staffId=staffOf(guard.intent),pk=mentorKey(staffId);
    if(guard.intent.operation==="assign") {
      const r=await assignments.readOperation(guard.intent.candidate,guard.token);
      requireCondition(r&&r.outcome===outcome,"MENTOR_OPERATION_UNCONFIRMED");
    }
    const prior=await terminalFor(staffId,guard.token);
    if(prior){requireCondition(isDeepStrictEqual(prior.intent,guard.intent),"PROVIDER_CORRUPT");await releaseTerminalGuard(prior);return {created:false,terminal:prior};}
    const terminal=validateTerminal({operationId:guard.token,mentorStaffId:staffId,intent:guard.intent,outcome,resolution,resolvedByStaffId:reviewer,requestId,recordedAt:time(),decisionSequence:sequence});
    let created=true;
    const fencedGuard={partitionKey:pk,rowKey:"guard",schemaVersion:2,recordType:"mentor-provider-guard",token:guard.token,intentJson:JSON.stringify(guard.intent),recordedAt:guard.recordedAt,terminalOperationId:guard.token};
    try{await table.submitTransaction([...actions,["create",row(pk,`terminal-${guard.token}`,"mentor-provider-terminal",terminal)],["update",fencedGuard,"Replace",{etag:guard.etag}]]);}catch{created=false;}
    const confirmed=await terminalFor(staffId,guard.token);
    requireCondition(confirmed&&isDeepStrictEqual(confirmed.intent,guard.intent)&&(!created||isDeepStrictEqual(confirmed,terminal)),"MENTOR_GUARD_RELEASE_UNCONFIRMED");
    await releaseTerminalGuard(confirmed);
    return {created,terminal:confirmed};
  }
  async function mentorWriteGuard(candidate:MentorAssignment) {
    const guard=await acquire({operation:"assign",candidate});
    const {active}=await mentorHistory(candidate.mentorStaffId);
    if(!active||active.evidenceRef!==candidate.suitabilityEvidenceRef) {
      const cancelled=await assignments.cancelOperation(candidate,guard.token);
      await finish(guard,cancelled.outcome,"normal",candidate.assignedByStaffId,candidate.requestId);
      throw new Error("MENTOR_UNSUITABLE");
    }
    const result=await assignments.commitOperation(candidate,guard.token);
    const finished=await finish(guard,result.outcome,"normal",candidate.assignedByStaffId,candidate.requestId);
    requireCondition(finished.terminal.outcome===result.outcome,"PROVIDER_CORRUPT");
    if(result.outcome==="committed")return "created" as const;
    if(await assignments.get(candidate.visitorId,candidate.curriculumId))return "exists" as const;
    throw new Error("MENTOR_ASSIGNMENT_CANCELLED");
  }
  async function decideMentor(intent:DecisionIntent) {
    const guard=await acquire(intent),staffId=staffOf(intent),pk=mentorKey(staffId),record=intent.record;
    const h=await mentorHistory(staffId);
    const existing=h.intents.find(x=>x.record.requestId===record.requestId);
    if(existing) {
      const matching=sameDecision(existing,intent);
      const done=await finish(guard,matching?"unchanged":"cancelled","normal",record.reviewer,record.requestId);
      requireCondition(matching&&done.terminal.outcome==="unchanged","RETRY_CONFLICT");return {created:false,record:existing.record};
    }
    const last=h.intents[h.intents.length-1];
    const valid=(!last||Date.parse(record.recordedAt)>=Date.parse(last.record.recordedAt))&&
      (intent.operation==="approve"?h.intents.length===0:
      intent.operation==="reapprove"?!h.active&&last?.operation==="withdraw"&&h.lastWithdrawal?.evidenceRef===intent.previousEvidenceRef:
      h.active?.evidenceRef===intent.record.evidenceRef);
    if(!valid) {
      await finish(guard,"cancelled","normal",record.reviewer,record.requestId);
      throw new Error(intent.operation==="approve"?"RETRY_CONFLICT":intent.operation==="reapprove"?"MENTOR_REAPPROVAL_INVALID":"MENTOR_APPROVAL_UNAVAILABLE");
    }
    const sequence=(h.head?.sequence??0)+1;
    requireCondition(sequence<=4096,"MENTOR_HISTORY_LIMIT");
    const decision:MentorDecision={sequence,operationId:guard.token,intent};
    const head=validateHistoryHead({sequence,activeEvidenceRef:intent.operation==="withdraw"?null:intent.record.evidenceRef,legacyHash:h.legacyHash});
    const headEntity=row(pk,"suitability-head","mentor-suitability-head",head);
    const actions:TransactionAction[]=[["create",row(pk,decisionKey(sequence),"mentor-suitability-decision",decision)]];
    if(h.head) {
      requireCondition(typeof h.headEtag==="string"&&h.headEtag&&h.headEtag!=="*","PROVIDER_CORRUPT");
      actions.push(["update",headEntity,"Replace",{etag:h.headEtag}]);
    } else actions.push(["create",headEntity]);
    const finished=await finish(guard,"committed","normal",record.reviewer,record.requestId,actions,sequence);
    requireCondition(finished.terminal.outcome==="committed","MENTOR_DECISION_CANCELLED");
    return {created:finished.created,record};
  }
  async function requireActivation() {
    const fresh=await freshCatalog();requireCondition(fresh.catalog.curriculumId===catalog.curriculumId&&fresh.catalog.version===catalog.version,"ACTIVATION_UNAVAILABLE");
    const record=await read(activationKey,"approval","curriculum-activation",validateActivation);requireCondition(record&&ownerStaffIds.includes(record.owner),"ACTIVATION_REQUIRED");return record;
  }
  async function requireActiveMentor(staffId:string) {
    const staff=await authorization.readStaffDirectory();requireCondition(Array.isArray(staff)&&staff.filter(s=>s.staffId===staffId).length===1&&staff.some(s=>s.staffId===staffId&&s.status==="active"),"MENTOR_UNAVAILABLE");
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
      await requireActiveMentor(record.mentorStaffId);
      const result=await decideMentor({operation:"approve",record,previousEvidenceRef:null});
      return {created:result.created,record:validateApproval(result.record)};
    },
    async reapproveMentor(request:{accessToken:string;mentorStaffId:string;requestId:string;basis:"pastor_reviewed_suitability";previousEvidenceRef:string}) {
      request=structuredClone(request);const reviewer=await pastor(request.accessToken);await requireActivation();
      exact(request,["accessToken","mentorStaffId","requestId","basis","previousEvidenceRef"]);
      const record=validateApproval({mentorStaffId:request.mentorStaffId,evidenceRef:approvalRef(request.mentorStaffId,request.requestId),requestId:request.requestId,reviewer,recordedAt:time(),basis:request.basis});
      await requireActiveMentor(record.mentorStaffId);
      const result=await decideMentor({operation:"reapprove",record,previousEvidenceRef:request.previousEvidenceRef});
      return {created:result.created,record:validateApproval(result.record)};
    },
    async withdrawMentor(request:{accessToken:string;mentorStaffId:string;evidenceRef:string;requestId:string}) {
      request=structuredClone(request);const reviewer=await pastor(request.accessToken);await requireActivation();exact(request,["accessToken","mentorStaffId","evidenceRef","requestId"]);
      const record=validateMentorWithdrawal({mentorStaffId:request.mentorStaffId,evidenceRef:request.evidenceRef,requestId:request.requestId,reviewer,recordedAt:time()});
      const result=await decideMentor({operation:"withdraw",record});
      return {created:result.created,record:validateMentorWithdrawal(result.record)};
    },
    async inspectMentorRecovery(request:{accessToken:string;mentorStaffId:string}) {
      request=structuredClone(request);await pastor(request.accessToken);await requireActivation();exact(request,["accessToken","mentorStaffId"]);
      const guard=await readGuard(request.mentorStaffId);
      return guard?{operationId:guard.token,operation:guard.intent.operation,originalRequestId:requestOf(guard.intent),recordedAt:guard.recordedAt}:null;
    },
    async recoverMentorOperation(request:{accessToken:string;mentorStaffId:string;operationId:string;requestId:string}) {
      request=structuredClone(request);const reviewer=await pastor(request.accessToken);await requireActivation();exact(request,["accessToken","mentorStaffId","operationId","requestId"]);
      requireCondition(id(request.mentorStaffId)&&id(request.operationId)&&id(request.requestId));
      const existing=await terminalFor(request.mentorStaffId,request.operationId);
      if(existing){await releaseTerminalGuard(existing);return {created:false,terminal:existing};}
      const guard=await readGuard(request.mentorStaffId);
      if(!guard||guard.token!==request.operationId) {
        const confirmed=await terminalFor(request.mentorStaffId,request.operationId);
        requireCondition(confirmed,"MENTOR_RECOVERY_GUARD_UNAVAILABLE");await releaseTerminalGuard(confirmed);return {created:false,terminal:confirmed};
      }
      const intent=guard.intent;
      if(intent.operation==="assign") {
        const outcome=await assignments.cancelOperation(intent.candidate,guard.token);
        return finish(guard,outcome.outcome,"recovered",reviewer,request.requestId);
      }
      // Same-partition decision writes are fenced by the exact guard ETag and
      // terminal create. No missing-row assumption and no timeout is used.
      await mentorHistory(request.mentorStaffId);
      return finish(guard,"cancelled","recovered",reviewer,request.requestId);
    },
    async compose(accessToken:string) {
      await pastor(accessToken);await requireActivation();
      return createDiscipleshipComposition({...input,catalog,verification,authorization,readSupportingEvidence,readMentorSuitability,mentorWriteGuard});
    }
  });
}
