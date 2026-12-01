import {BadRequestException,ConflictException,Injectable,NotFoundException} from "@nestjs/common";
import {and,desc,eq,isNotNull,sql,count,inArray,or} from "drizzle-orm";
import {db} from "../db/index.js";
import {orders,orderIncidents,supportAudit,orderEvents,users,cleanerProfiles,notificationOutbox,supportMessages} from "../db/schema.js";
import {supportActions,type SupportAction,sharedCaseReasons,sharedCase,caseVisible,decisionActions,ownsDispute} from "./support-rules.js";

const listing={id:orderIncidents.id,orderId:orderIncidents.orderId,kind:orderIncidents.kind,reason:orderIncidents.reason,comment:orderIncidents.comment,status:orderIncidents.supportStatus,response:orderIncidents.supportResponse,createdAt:orderIncidents.createdAt,updatedAt:orderIncidents.supportUpdatedAt};
@Injectable()
export class SupportService {
 async mine(actorId:string,page:number){
   const where=and(isNotNull(orderIncidents.supportStatus),or(eq(orderIncidents.actorId,actorId),and(eq(orderIncidents.kind,"issue"),inArray(orderIncidents.reason,[...sharedCaseReasons]),or(eq(orderIncidents.cleanerId,actorId),eq(orders.userId,actorId)))));
   const items=await db.select({...listing,actorRole:orderIncidents.actorRole}).from(orderIncidents).innerJoin(orders,eq(orders.id,orderIncidents.orderId)).where(where).orderBy(desc(orderIncidents.createdAt),desc(orderIncidents.id)).limit(21).offset((page-1)*20);
   return {items:items.slice(0,20),page,hasMore:items.length>20};
 }
 async queue(status:string,page:number){
   const waiting=sql<boolean>`(SELECT ${supportMessages.senderRole} FROM ${supportMessages} WHERE ${supportMessages.incidentId}=${orderIncidents.id} ORDER BY ${supportMessages.createdAt} DESC,${supportMessages.id} DESC LIMIT 1)=\'admin\'`;
   const repeat=sql<boolean>`EXISTS (SELECT 1 FROM order_incidents visit WHERE visit.order_id=${orderIncidents.orderId} AND visit.reason=${orderIncidents.id}::text AND visit.kind IN (\'reclean_request\',\'reclean_accepted\'))`;
   const where=status==="all"?isNotNull(orderIncidents.supportStatus):status==="waiting"?and(eq(orderIncidents.supportStatus,"in_review"),waiting):status==="reclean"?and(eq(orderIncidents.supportStatus,"in_review"),repeat):eq(orderIncidents.supportStatus,status);
   const items=await db.select({...listing,actorRole:orderIncidents.actorRole,assignedTo:orderIncidents.supportAssignedTo,orderStatus:orders.status}).from(orderIncidents).innerJoin(orders,eq(orders.id,orderIncidents.orderId)).where(where).orderBy(desc(orderIncidents.createdAt),desc(orderIncidents.id)).limit(21).offset((page-1)*20);
   return {items:items.slice(0,20),page,hasMore:items.length>20};
 }
 async detail(id:string){
   const [item]=await db.select({...listing,actorRole:orderIncidents.actorRole,assignedTo:orderIncidents.supportAssignedTo,actorId:orderIncidents.actorId,previousStatus:orderIncidents.previousStatus,photos:orderIncidents.photos,orderStatus:orders.status,completionIssueAt:orders.completionIssueAt,reviewText:orders.reviewText,rating:orders.rating,reviewVisibility:orders.reviewVisibility}).from(orderIncidents).innerJoin(orders,eq(orders.id,orderIncidents.orderId)).where(and(eq(orderIncidents.id,id),isNotNull(orderIncidents.supportStatus))).limit(1);
   if(!item)throw new NotFoundException("Обращение не найдено");
   const audit=await db.select({id:supportAudit.id,action:supportAudit.action,note:supportAudit.note,createdAt:supportAudit.createdAt}).from(supportAudit).where(eq(supportAudit.incidentId,id)).orderBy(desc(supportAudit.createdAt)).limit(100);
   const evidence=await db.select({id:orderIncidents.id,comment:orderIncidents.comment,photos:orderIncidents.photos,createdAt:orderIncidents.createdAt}).from(orderIncidents).where(and(eq(orderIncidents.orderId,item.orderId),eq(orderIncidents.kind,"damage_evidence"),eq(orderIncidents.reason,id))).orderBy(desc(orderIncidents.createdAt)).limit(5);
   const snapshots=await db.select({id:orderIncidents.id,photos:orderIncidents.photos,createdAt:orderIncidents.createdAt}).from(orderIncidents).where(and(eq(orderIncidents.orderId,item.orderId),eq(orderIncidents.kind,"reclean_snapshot"),eq(orderIncidents.reason,id))).limit(5);
   const [visit]=await db.select({kind:orderIncidents.kind}).from(orderIncidents).where(and(eq(orderIncidents.orderId,item.orderId),eq(orderIncidents.reason,id),inArray(orderIncidents.kind,["reclean_request","reclean_accepted","reclean_declined"]))).orderBy(desc(orderIncidents.createdAt)).limit(1);
   const recleanPhase=visit?.kind.replace("reclean_","")??null;
   return {...item,audit,evidence,snapshots,recleanPhase,availableActions:decisionActions({...item,recleanPhase,blocking:ownsDispute({status:item.orderStatus,completionIssueAt:item.completionIssueAt},item)})};
 }
 async thread(id:string,actorId:string,role:string,before?:string){
   if(before!==undefined&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(before))throw new BadRequestException("Некорректная страница переписки");
   const [item]=await db.select({...listing,actorId:orderIncidents.actorId,actorRole:orderIncidents.actorRole,cleanerId:orderIncidents.cleanerId,clientId:orders.userId,photos:orderIncidents.photos}).from(orderIncidents).innerJoin(orders,eq(orders.id,orderIncidents.orderId)).where(and(eq(orderIncidents.id,id),isNotNull(orderIncidents.supportStatus))).limit(1);
   if(!item||(role!=="admin"&&!caseVisible(item,actorId)))throw new NotFoundException("Обращение не найдено");
   const rows=await db.select({id:supportMessages.id,role:supportMessages.senderRole,body:supportMessages.body,photos:supportMessages.photos,createdAt:supportMessages.createdAt}).from(supportMessages).where(and(eq(supportMessages.incidentId,id),before?sql`(${supportMessages.createdAt},${supportMessages.id}) < (SELECT cursor.created_at,cursor.id FROM support_messages cursor WHERE cursor.id=${before}::uuid AND cursor.incident_id=${id}::uuid)`:undefined)).orderBy(desc(supportMessages.createdAt),desc(supportMessages.id)).limit(41);
   // Keep responses below Vercel's payload limit even when every message contains photos.
   const messages:typeof rows=[];let bytes=0;
   for(const row of rows){const size=Buffer.byteLength(JSON.stringify(row),"utf8");if(messages.length>=40||bytes+size>2500000)break;messages.push(row);bytes+=size;}
   const nextBefore=rows.length>messages.length?messages.at(-1)?.id??null:null;
   return {id,orderId:item.orderId,status:item.status,shared:sharedCase(item.kind,item.reason),initial:{role:item.actorRole,body:item.comment,photos:item.photos,createdAt:item.createdAt},response:item.response,messages:messages.reverse(),truncated:!!nextBefore,nextBefore};
 }
 async message(id:string,actorId:string,role:"admin"|"client"|"cleaner",input:{body?:unknown;photos?:unknown}){
   const body=typeof input?.body==="string"?input.body.trim():"";
   const photos=input?.photos??[];
   if(body.length>1500||!Array.isArray(photos)||photos.length>3||(!body&&!photos.length))throw new BadRequestException("Напишите сообщение или добавьте фото");
   for(const photo of photos){if(typeof photo!=="string"||photo.length>420000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(photo))throw new BadRequestException("Некорректное фото");const bytes=Buffer.from(photo.slice(23),"base64");if(bytes.length<100||bytes.length>315000||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255)throw new BadRequestException("Некорректное фото");}
   await db.transaction(async tx=>{
     const [incident]=await tx.select().from(orderIncidents).where(and(eq(orderIncidents.id,id),isNotNull(orderIncidents.supportStatus))).for("update");
     if(!incident)throw new NotFoundException("Обращение не найдено");
     const [order]=await tx.select({userId:orders.userId}).from(orders).where(eq(orders.id,incident.orderId)).limit(1);
     if(!order||(role!=="admin"&&!caseVisible({...incident,clientId:order.userId},actorId)))throw new NotFoundException("Обращение не найдено");
     if(incident.supportStatus==="resolved")throw new ConflictException("Обращение уже закрыто");
     if(role==="admin"&&incident.supportAssignedTo&&incident.supportAssignedTo!==actorId)throw new ConflictException("Обращение назначено другому сотруднику");
     const [message]=await tx.insert(supportMessages).values({incidentId:id,senderId:actorId,senderRole:role,body,photos:photos as string[]}).returning({id:supportMessages.id});
     const now=new Date();
     await tx.update(orderIncidents).set({supportUpdatedAt:now,...(role==="admin"?{supportStatus:"in_review",supportAssignedTo:actorId,...(body?{supportResponse:body}:{})}:{})}).where(eq(orderIncidents.id,id));
     const recipients=sharedCase(incident.kind,incident.reason)?[order.userId,incident.cleanerId,incident.actorId]:[incident.actorId];
     for(const recipient of new Set(recipients))if(recipient&&recipient!==actorId)await tx.insert(notificationOutbox).values({dedupeKey:"support-message:"+message.id+":"+recipient,recipientId:recipient,orderId:incident.orderId,kind:"support_message",message:"Новое сообщение по обращению CleanGo. Откройте «Мои обращения»."}).onConflictDoNothing();
   });
   return this.thread(id,actorId,role);
 }
 async overview(){
   const [u]=await db.select({total:count(),clients:sql<number>`count(*) FILTER (WHERE ${users.role}='client')::int`,cleaners:sql<number>`count(*) FILTER (WHERE ${users.role}='cleaner')::int`}).from(users);
   const [o]=await db.select({total:count(),active:sql<number>`count(*) FILTER (WHERE ${orders.status} IN ('pending','accepted','en_route','arrived','in_progress','pending_confirmation','replacement_pending','disputed'))::int`,completed:sql<number>`count(*) FILTER (WHERE ${orders.status}='completed')::int`}).from(orders);
   const [c]=await db.select({open:sql<number>`count(*) FILTER (WHERE ${orderIncidents.supportStatus}='open')::int`,inReview:sql<number>`count(*) FILTER (WHERE ${orderIncidents.supportStatus}='in_review')::int`,resolved:sql<number>`count(*) FILTER (WHERE ${orderIncidents.supportStatus}='resolved')::int`}).from(orderIncidents);
   return {users:u,orders:o,support:c};
 }
 async ordersPage(page:number){
   const items=await db.select({id:orders.id,status:orders.status,cleaningType:orders.cleaningType,area:orders.area,price:orders.price,createdAt:orders.createdAt}).from(orders).orderBy(desc(orders.createdAt),desc(orders.id)).limit(21).offset((page-1)*20);
   return {items:items.slice(0,20),page,hasMore:items.length>20};
 }
 async usersPage(page:number){
   const items=await db.select({id:users.id,role:users.role,firstName:users.firstName,lastName:users.lastName,verified:sql<boolean>`${users.phoneVerifiedAt} IS NOT NULL`,createdAt:users.createdAt,isAvailable:cleanerProfiles.isAvailable}).from(users).leftJoin(cleanerProfiles,eq(cleanerProfiles.userId,users.id)).orderBy(desc(users.createdAt),desc(users.id)).limit(21).offset((page-1)*20);
   return {items:items.slice(0,20),page,hasMore:items.length>20};
 }
 async act(id:string,actorId:string,action:SupportAction,note:string){
   if(!supportActions.includes(action)||typeof note!=="string"||note.length>1500|| (action!=="claim"&&!note.trim()))throw new BadRequestException("Укажите решение или комментарий");
   const response=note.trim()||null;
   await db.transaction(async tx=>{
     const [incident]=await tx.select().from(orderIncidents).where(and(eq(orderIncidents.id,id),isNotNull(orderIncidents.supportStatus))).for("update");
     if(!incident)throw new NotFoundException("Обращение не найдено");
     if(incident.supportStatus==="resolved")throw new ConflictException("Обращение уже закрыто");
     if(incident.supportAssignedTo&&incident.supportAssignedTo!==actorId)throw new ConflictException("Обращение уже назначено другому сотруднику");
     // Serialize resuming an assignment with the normal cleaner acceptance path.
     if((action==="resume_disputed"||action==="reclean_disputed")&&incident.cleanerId){await tx.select({id:cleanerProfiles.userId}).from(cleanerProfiles).where(eq(cleanerProfiles.userId,incident.cleanerId)).for("update");}
     const [order]=await tx.select().from(orders).where(eq(orders.id,incident.orderId)).for("update");
     if(!order)throw new NotFoundException("Заказ не найден");
     const now=new Date();
     let resolved=false;
     if(action==="hide_review"||action==="publish_review"){
       if(incident.kind!=="review_report"||order.rating==null||order.status!=="completed")throw new ConflictException("Нет отзыва для модерации");
       await tx.update(orders).set({reviewVisibility:action==="hide_review"?"hidden":"published"}).where(eq(orders.id,order.id));
       resolved=true;
     }else if(action==="reclean_disputed"){
       if(!ownsDispute(order,incident)||!(incident.reason==="quality"&&incident.previousStatus==="pending_confirmation"||incident.reason==="reclean_interrupted")||!order.cleanerId||order.cleanerId!==incident.cleanerId)throw new ConflictException("Доработка доступна только по спору о качестве после отправки результата");
       const [pending]=await tx.select({id:orderIncidents.id}).from(orderIncidents).where(and(eq(orderIncidents.orderId,order.id),eq(orderIncidents.kind,"reclean_request"),eq(orderIncidents.reason,id))).limit(1);
       if(pending)throw new ConflictException("Предложение повторной уборки уже отправлено");
       const [request]=await tx.insert(orderIncidents).values({orderId:order.id,actorId,actorRole:"admin",cleanerId:order.cleanerId,kind:"reclean_request",reason:id,previousStatus:"disputed",comment:response}).returning({id:orderIncidents.id});
       await tx.insert(orderEvents).values({orderId:order.id,actorId,eventType:"reclean_requested"});
       for(const recipient of [order.userId,order.cleanerId])if(recipient)await tx.insert(notificationOutbox).values({dedupeKey:"reclean-request:"+request.id+":"+recipient,recipientId:recipient,orderId:order.id,kind:"reclean_requested",message:recipient===order.cleanerId?"Поддержка предложила бесплатную повторную уборку. Откройте «Мои заказы» и примите её, когда будете свободны.":"Поддержка предложила повторную уборку. Ожидаем подтверждения свободного клинера. Повторной оплаты нет."}).onConflictDoNothing();
     }else if(action==="cancel_disputed"||action==="resume_disputed"){
       if(!ownsDispute(order,incident)||incident.kind==="review_report")throw new ConflictException("Заказ уже не в споре");
       if(action==="resume_disputed"){
         if(incident.reason==="reclean_interrupted")throw new ConflictException("Согласуйте повторный визит заново, чтобы запустить новый срок выезда");
         if(!order.cleanerId||order.cleanerId!==incident.cleanerId||!["accepted","en_route","arrived","in_progress","pending_confirmation"].includes(incident.previousStatus))throw new ConflictException("Нельзя возобновить этот заказ");
         const [other]=await tx.select({id:orders.id}).from(orders).where(and(eq(orders.cleanerId,order.cleanerId),inArray(orders.status,["accepted","en_route","arrived","in_progress"]),sql`${orders.id} <> ${order.id}`)).limit(1);
         if(other&&incident.previousStatus!=="pending_confirmation")throw new ConflictException("У клинера есть другой активный заказ");
       }
       await tx.update(orderIncidents).set({kind:"reclean_withdrawn"}).where(and(eq(orderIncidents.orderId,order.id),eq(orderIncidents.kind,"reclean_request"),eq(orderIncidents.reason,id)));
       await tx.update(orders).set({status:action==="cancel_disputed"?"cancelled":incident.previousStatus==="arrived"?"en_route":incident.previousStatus,...(action==="resume_disputed"?{completionIssueAt:null}:{})}).where(eq(orders.id,order.id));
       await tx.insert(orderEvents).values({orderId:order.id,actorId,eventType:action==="cancel_disputed"?"order_cancelled":"support_order_resumed"});
       if(action==="cancel_disputed"){const visits=await tx.select({claim:orderIncidents.reason}).from(orderIncidents).where(and(eq(orderIncidents.orderId,order.id),eq(orderIncidents.kind,"reclean_accepted")));if(visits.length)await tx.update(orderIncidents).set({supportStatus:"resolved",supportResolvedAt:now,supportUpdatedAt:now}).where(and(eq(orderIncidents.orderId,order.id),inArray(orderIncidents.id,visits.map(v=>v.claim)),inArray(orderIncidents.supportStatus,["open","in_review"])));}
       resolved=true;
     }else if(action==="resolve"){
       if(ownsDispute(order,incident)&&incident.kind!=="review_report")throw new ConflictException("Сначала выберите решение по спорному заказу");
       const [visit]=await tx.select({id:orderIncidents.id}).from(orderIncidents).where(and(eq(orderIncidents.orderId,order.id),eq(orderIncidents.reason,id),eq(orderIncidents.kind,"reclean_accepted"))).limit(1);if(visit&&order.status!=="completed"&&order.status!=="cancelled")throw new ConflictException("Сначала дождитесь завершения повторной уборки");
       resolved=true;
     }
     await tx.update(orderIncidents).set({supportStatus:resolved?"resolved":"in_review",supportAssignedTo:actorId,supportUpdatedAt:now,...(response?{supportResponse:response}:{}),...(resolved?{supportResolvedAt:now}:{})}).where(eq(orderIncidents.id,id));
     await tx.insert(supportAudit).values({incidentId:id,actorId,action,note:response});
     if(action!=="claim"&&response){const [message]=await tx.insert(supportMessages).values({incidentId:id,senderId:actorId,senderRole:"admin",body:response,photos:[]}).returning({id:supportMessages.id});const recipients=sharedCase(incident.kind,incident.reason)?[order.userId,incident.cleanerId,incident.actorId]:[incident.actorId];for(const recipient of new Set(recipients))if(recipient&&recipient!==actorId)await tx.insert(notificationOutbox).values({dedupeKey:"support-decision:"+message.id+":"+recipient,recipientId:recipient,orderId:order.id,kind:"support_message",message:"Поддержка обновила обращение CleanGo. Откройте «Мои обращения»."}).onConflictDoNothing();}
     if(incident.reason.startsWith("damage_")&&incident.cleanerId&&incident.cleanerId!==incident.actorId&&action!=="claim")await tx.insert(notificationOutbox).values({dedupeKey:"damage-support:"+id+":"+now.toISOString(),recipientId:incident.cleanerId,orderId:order.id,kind:"damage_support_update",message:"Поддержка обновила претензию по ущербу. Проверьте заказ в истории CleanGo."}).onConflictDoNothing();
     await tx.insert(orderEvents).values({orderId:order.id,actorId,eventType:resolved?"support_case_resolved":"support_case_updated"});
   });
   return this.detail(id);
 }
}
