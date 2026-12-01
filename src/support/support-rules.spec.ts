import {describe,it,expect} from "vitest";
import {isSupportCase,canManageSupport,caseVisible,decisionActions,ownsDispute} from "./support-rules.js";
describe("support",()=>{
 it("routes incidents needing review, not ordinary cancellation or timer",()=>{
  expect(isSupportCase("issue","quality","completed")).toBe(true);
  expect(isSupportCase("review_report","abuse","completed")).toBe(true);
  expect(isSupportCase("release","client_absent","arrived")).toBe(true);
  expect(isSupportCase("cancel","changed_plans","arrived")).toBe(true);
  expect(isSupportCase("cancel","changed_plans","pending")).toBe(false);
  expect(isSupportCase("wait","client_absent","arrived")).toBe(false);
 });
 it("defaults to no staff access, and requires verified identity",()=>{
  expect(canManageSupport({id:"abc",phoneVerifiedAt:new Date()},undefined)).toBe(false);
  expect(canManageSupport({id:"abc",phoneVerifiedAt:null},"abc")).toBe(false);
  expect(canManageSupport({id:"abc",phoneVerifiedAt:new Date()}," other, ABC ")).toBe(true);
  expect(canManageSupport({id:"abc",phoneVerifiedAt:new Date()},"abcd")).toBe(false);
 });
});

it("limits shared discussion to order participants and keeps safety reports private",()=>{const i={actorId:"a",cleanerId:"b",clientId:"a",kind:"issue",reason:"quality"};expect(caseVisible(i,"b")).toBe(true);expect(caseVisible(i,"stranger")).toBe(false);expect(caseVisible({...i,reason:"unsafe"},"b")).toBe(false);expect(caseVisible({...i,reason:"private_support"},"a")).toBe(true);});
it("does not offer resumption of active work or close an active repeat visit",()=>{const i={kind:"issue",reason:"quality",previousStatus:"in_progress",orderStatus:"in_progress",status:"in_review"};expect(decisionActions(i)).toEqual(["resolve"]);expect(decisionActions({...i,recleanPhase:"accepted"})).toEqual([]);expect(decisionActions({...i,previousStatus:"pending_confirmation",orderStatus:"disputed"})).toContain("reclean_disputed");});

it("does not let one complaint control a separate dispute",()=>{const now=new Date();const incident={createdAt:now,kind:"issue",reason:"unsafe",previousStatus:"in_progress"};expect(ownsDispute({status:"disputed",completionIssueAt:now},incident)).toBe(true);expect(ownsDispute({status:"disputed",completionIssueAt:new Date(now.getTime()+1)},incident)).toBe(false);expect(decisionActions({...incident,status:"in_review",orderStatus:"disputed",blocking:false})).toEqual(["resolve"]);});
