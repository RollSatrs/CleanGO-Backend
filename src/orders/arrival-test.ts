
import {and,desc,eq,gte,inArray} from "drizzle-orm";
import {db} from "../db/index.js";
import {orderEvents} from "../db/schema.js";
import {ARRIVAL_RADIUS_M} from "./lifecycle-rules.js";
export const TEST_ARRIVAL_ACCURACY=15;
export const TEST_ARRIVAL_TTL=60*60_000;
type Assignment={id:string;userId:string|null;cleanerId:string|null;acceptedAt:Date|null;status:string};
export function isTestOwnerOrder(order:Assignment,ownerIds=process.env.CLEANGO_ADMIN_USER_IDS??"",disabled=process.env.CLEANGO_ARRIVAL_SIMULATION_DISABLED==="true"){
 const ids=ownerIds.split(",").map(x=>x.trim()).filter(Boolean);
 return !disabled&&ids.length===1&&order.userId===ids[0]&&!!order.cleanerId&&!!order.acceptedAt&&order.status==="en_route";
}
export function validTestDistance(distance:unknown):distance is number{
 return typeof distance==="number"&&Number.isInteger(distance)&&distance>=0&&distance<=1000&&distance+TEST_ARRIVAL_ACCURACY<=ARRIVAL_RADIUS_M;
}
export async function testArrivalEnabled(tx:Pick<typeof db,"select">,order:Assignment,now=Date.now()){
 if(!isTestOwnerOrder(order)||!order.cleanerId||!order.acceptedAt)return false;
 const [last]=await tx.select({eventType:orderEvents.eventType,createdAt:orderEvents.createdAt}).from(orderEvents).where(and(eq(orderEvents.orderId,order.id),eq(orderEvents.actorId,order.cleanerId),gte(orderEvents.createdAt,order.acceptedAt),inArray(orderEvents.eventType,["test_arrival_enabled","test_arrival_disabled"]))).orderBy(desc(orderEvents.createdAt),desc(orderEvents.id)).limit(1);
 return !!last&&last.eventType==="test_arrival_enabled"&&now-last.createdAt.getTime()<TEST_ARRIVAL_TTL;
}
