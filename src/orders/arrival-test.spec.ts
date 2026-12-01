
import {describe,it,expect} from "vitest";
import {isTestOwnerOrder,validTestDistance} from "./arrival-test.js";
describe("arrival test restrictions",()=>{
 const o={id:"order",userId:"owner",cleanerId:"cleaner",acceptedAt:new Date(),status:"en_route"};
 it("only allows the owner's assigned in-transit order when not disabled",()=>{
  expect(isTestOwnerOrder(o,"owner",false)).toBe(true);
  expect(isTestOwnerOrder(o,"other",false)).toBe(false);
  expect(isTestOwnerOrder(o,"owner,other",false)).toBe(false);
  expect(isTestOwnerOrder(o,"owner",true)).toBe(false);
  expect(isTestOwnerOrder({...o,status:"arrived"},"owner",false)).toBe(false);
  expect(isTestOwnerOrder({...o,cleanerId:null},"owner",false)).toBe(false);
 });
 it("uses the real radius and a fixed 15m simulated accuracy",()=>{
  expect(validTestDistance(135)).toBe(true);
  for(const x of [136,150,-1,NaN,Infinity,"0",null,1.5])expect(validTestDistance(x)).toBe(false);
 });
});
