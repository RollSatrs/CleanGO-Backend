export const exceptionActions=["cancel","release","replacement","issue","wait"] as const;
export type ExceptionAction=typeof exceptionActions[number];
export type ExceptionRole="client"|"cleaner";
export const exceptionReasons=["changed_plans","wrong_address","cleaner_delay","cleaner_unreachable","client_absent","client_unreachable","unsafe","illness","equipment","quality","damage_partial","damage_full","damage_review","arrival_unverified","access_disputed","other","service_question","private_support"] as const;
export const WAIT_MS=10*60_000;
export function allowedException(role:ExceptionRole,status:string,action:ExceptionAction,reason:string){
  if(reason==="access_disputed")return role==="cleaner"&&status==="arrived"&&action==="issue";
  if(action==="wait"&&reason!=="client_absent")return false;
  if(status==="in_progress"&&action==="issue"&&!["unsafe","illness","equipment","damage_partial","damage_full","damage_review","quality","other","service_question","private_support"].includes(reason))return false;
  if(["service_question","private_support"].includes(reason)&&action!=="issue")return false;
  if(["damage_partial","damage_full","damage_review"].includes(reason))return role==="client"&&action==="issue"&&["in_progress","pending_confirmation","completed"].includes(status);
  if(reason==="arrival_unverified")return role==="cleaner"&&action==="issue"&&status==="en_route";
  if(role==="client"&&["client_absent","client_unreachable","illness","equipment"].includes(reason))return false;
  if(role==="cleaner"&&["cleaner_delay","cleaner_unreachable","quality","changed_plans"].includes(reason))return false;
  if(action==="replacement"&&!(status==="replacement_pending"&&reason==="changed_plans")&&!["cleaner_delay","cleaner_unreachable","other"].includes(reason))return false;
  if(action==="cancel")return role==="client"&&["pending","accepted","en_route","arrived","replacement_pending"].includes(status);
  if(action==="release")return role==="cleaner"&&["accepted","en_route","arrived"].includes(status);
  if(action==="replacement")return role==="client"&&["accepted","en_route","replacement_pending"].includes(status);
  if(action==="wait")return role==="cleaner"&&status==="arrived";
  if(action==="issue")return ["accepted","en_route","arrived","in_progress","pending_confirmation"].includes(status)||(role==="client"&&status==="completed");
  return false;
}
export function needsWait(reason:string){return ["client_absent","client_unreachable"].includes(reason);}
export function waitElapsed(start:Date|null,now:Date){return !!start&&now.getTime()-start.getTime()>=WAIT_MS;}

export function issuePausesOrder(status:string,reason:string){
 if(status==="completed")return false;
 if(["service_question","private_support","other"].includes(reason))return false;
 if(reason==="quality")return status==="pending_confirmation";
 return true;
}
