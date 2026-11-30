import {describe,it,expect} from "vitest";
import {checkArrival,deadlineReached,DEPARTURE_MS,MAX_WAIT_MS} from "./lifecycle-rules.js";
describe("lifecycle rules",()=>{
 const target={latitude:50.4,longitude:80.2},now=1700000000000,p={...target,accuracy:15,capturedAt:now};
 it("requires fresh accurate positions inside the radius",()=>{
  expect(checkArrival(p,target,now).ok).toBe(true);
  expect(checkArrival({...p,latitude:50.41},target,now).ok).toBe(false);
  expect(checkArrival({...p,accuracy:100},target,now).ok).toBe(false);
  expect(checkArrival({...p,capturedAt:now-31000},target,now).ok).toBe(false);
  expect(checkArrival({...p,capturedAt:now+6000},target,now).ok).toBe(false);
  expect(checkArrival(null,target,now).ok).toBe(false);
 });
 it("uses inclusive deadlines",()=>{
  for(const ms of [DEPARTURE_MS,MAX_WAIT_MS]){
   expect(deadlineReached(new Date(now),ms,new Date(now+ms-1))).toBe(false);
   expect(deadlineReached(new Date(now),ms,new Date(now+ms))).toBe(true);
  }
 });
});
