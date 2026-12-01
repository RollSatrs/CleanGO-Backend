import {describe,it,expect} from "vitest";
import {allowedException,needsWait,waitElapsed,issuePausesOrder} from "./order-exceptions.js";
describe("order exception rules",()=>{
 it("allows client cancellation before work only",()=>{
  for(const status of ["pending","accepted","en_route","arrived","replacement_pending"])expect(allowedException("client",status,"cancel","changed_plans")).toBe(true);
  for(const status of ["in_progress","pending_confirmation","completed","disputed","cancelled"])expect(allowedException("client",status,"cancel","changed_plans")).toBe(false);
  expect(allowedException("cleaner","accepted","cancel","wrong_address")).toBe(false);
 });
 it("allows replacement only before arrival or after release",()=>{
  expect(allowedException("cleaner","accepted","release","illness")).toBe(true);
  expect(allowedException("client","replacement_pending","replacement","changed_plans")).toBe(true);
  expect(allowedException("client","en_route","replacement","cleaner_delay")).toBe(true);
  expect(allowedException("client","in_progress","replacement","cleaner_delay")).toBe(false);
  expect(allowedException("cleaner","in_progress","release","illness")).toBe(false);
 });
 it("allows reporting problems without canceling completed work",()=>{
  expect(allowedException("client","completed","issue","quality")).toBe(true);
  expect(allowedException("cleaner","in_progress","issue","unsafe")).toBe(true);
  expect(allowedException("client","arrived","issue","client_absent")).toBe(false);
 });
 it("blocks ordinary interruption during work, but permits safety and damage reports",()=>{
  for(const role of ["client","cleaner"] as const){
   expect(allowedException(role,"in_progress","cancel","changed_plans")).toBe(false);
   expect(allowedException(role,"in_progress","release","illness")).toBe(false);
   expect(allowedException(role,"in_progress","issue","other")).toBe(true);
   expect(allowedException(role,"in_progress","issue","unsafe")).toBe(true);
  }
  expect(allowedException("cleaner","arrived","issue","access_disputed")).toBe(true);
  expect(allowedException("client","arrived","issue","access_disputed")).toBe(false);
 });
 it("scopes damage claims and GPS support to eligible roles and states",()=>{
  expect(allowedException("client","completed","issue","damage_partial")).toBe(true);
  expect(allowedException("client","pending_confirmation","issue","damage_full")).toBe(true);
  expect(allowedException("client","accepted","issue","damage_review")).toBe(false);
  expect(allowedException("cleaner","in_progress","issue","damage_full")).toBe(false);
  expect(allowedException("cleaner","en_route","issue","arrival_unverified")).toBe(true);
  expect(allowedException("client","en_route","issue","arrival_unverified")).toBe(false);
 });
 it("enforces ten minutes for no-show, not unsafe conditions",()=>{
  const start=new Date("2026-11-24T10:00:00Z");
  expect(needsWait("client_absent")).toBe(true);
  expect(needsWait("unsafe")).toBe(false);
  expect(waitElapsed(null,new Date(start.getTime()+600000))).toBe(false);
  expect(waitElapsed(start,new Date(start.getTime()+599999))).toBe(false);
  expect(waitElapsed(start,new Date(start.getTime()+600000))).toBe(true);
  expect(allowedException("cleaner","arrived","wait","client_absent")).toBe(true);
  expect(allowedException("cleaner","en_route","wait","client_absent")).toBe(false);
 });
});

it("only pauses work for serious issues or a rejected final result",()=>{expect(issuePausesOrder("in_progress","quality")).toBe(false);expect(issuePausesOrder("in_progress","service_question")).toBe(false);expect(issuePausesOrder("in_progress","unsafe")).toBe(true);expect(issuePausesOrder("pending_confirmation","quality")).toBe(true);expect(issuePausesOrder("completed","damage_review")).toBe(false);});
