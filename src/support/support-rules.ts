export function isSupportCase(kind:string,reason:string,previousStatus:string){
 return kind==="issue"||kind==="review_report"||(kind==="release"&&["client_absent","client_unreachable"].includes(reason))||(kind==="cancel"&&previousStatus==="arrived");
}
export function canManageSupport(user:{id:string;phoneVerifiedAt:unknown},allowlist:string|undefined){
 return Boolean(user.phoneVerifiedAt&&allowlist?.split(",").map(v=>v.trim().toLowerCase()).filter(Boolean).includes(user.id.toLowerCase()));
}
export const supportActions=["claim","reply","resolve","hide_review","publish_review","cancel_disputed","resume_disputed","reclean_disputed"] as const;
export type SupportAction=typeof supportActions[number];

export const sharedCaseReasons=["quality","other","service_question","reclean_interrupted"] as const;
export function sharedCase(kind:string,reason:string){return kind==="issue"&&(sharedCaseReasons as readonly string[]).includes(reason);}
export function caseVisible(input:{actorId:string;cleanerId:string|null;clientId:string|null;kind:string;reason:string},userId:string){
 return input.actorId===userId||(sharedCase(input.kind,input.reason)&&(input.cleanerId===userId||input.clientId===userId));
}
export function decisionActions(input:{kind:string;reason:string;previousStatus:string;orderStatus:string;status:string|null;recleanPhase?:string|null}):SupportAction[]{
 if(input.status==="resolved")return [];
 if(input.kind==="review_report")return ["hide_review","publish_review","resolve"];
 if(input.recleanPhase==="accepted"&&input.orderStatus!=="disputed")return [];
 if(input.orderStatus!=="disputed")return ["resolve"];
 return ["cancel_disputed",...(input.reason!=="reclean_interrupted"&&["accepted","en_route","arrived","in_progress","pending_confirmation"].includes(input.previousStatus)?["resume_disputed" as const]:[]),...((input.reason==="quality"&&input.previousStatus==="pending_confirmation"||input.reason==="reclean_interrupted")&&input.recleanPhase!=="request"?["reclean_disputed" as const]:[])];
}
