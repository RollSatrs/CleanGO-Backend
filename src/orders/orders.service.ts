
import { Injectable, ConflictException, BadRequestException, Logger, OnModuleInit, OnModuleDestroy } from "@nestjs/common";
import { eq, desc, and, isNull, gt, gte, lte, sql, inArray, notInArray, count, or } from "drizzle-orm";

import { db } from "../db/index.js";
import { orders, orderOffers, orderEvents, cleanerProfiles, users, userAvatars, orderIncidents, notificationOutbox, supportAudit } from "../db/schema.js";
import { rankCandidates, selectOfferBatch, type MatchingCandidate } from "./matching-engine.js";
import { locationIsFresh, availabilityStatus, availabilityExpiresAt, type AvailabilityHours } from "./cleaner-availability.js";

import {checkArrival,deadlineReached,DEPARTURE_MS,DEPARTURE_REMINDER_MS,FREE_WAIT_MS,MAX_WAIT_MS} from "./lifecycle-rules.js";
import {testArrivalEnabled,validTestDistance} from "./arrival-test.js";
import { isSupportCase } from "../support/support-rules.js";
import { validRating, normalizedReview, matchingRating, reviewReportReasons } from "./review-rules.js";
import { publicReputation } from "./reputation.js";
import { allowedException, issuePausesOrder, needsWait, waitElapsed, exceptionReasons, type ExceptionAction, type ExceptionRole } from "./order-exceptions.js";
import { clientHistoryFilter, cleanerHistoryStatuses, type ClientHistorySection } from "./order-history.js";
import { PricingService } from "../pricing/pricing.service.js";
import { CreateOrderDto } from "./dto/create-order.dto.js";

@Injectable()
export class OrdersService implements OnModuleInit, OnModuleDestroy {
  private matchingTimer?: ReturnType<typeof setInterval>;
  private matchingRunning = false;
  // Maximum total search window, independent of individual five-minute offers.
  private readonly matchingMaxAgeMs = 15 * 60_000;

  onModuleInit() {
    // Worker runs only in the backend process. PostgreSQL row locks prevent duplicate waves.
    this.matchingTimer = setInterval(() => void this.processMatchingQueue(), 5_000);
    this.matchingTimer.unref?.();
  }

  onModuleDestroy() {
    if (this.matchingTimer) clearInterval(this.matchingTimer);
  }

  private async processMatchingQueue() {
    if (this.matchingRunning) return;
    this.matchingRunning = true;
    try {
      const pending = await db.select({ id: orders.id }).from(orders)
        .where(and(eq(orders.status, "pending"), isNull(orders.cleanerId)))
        .orderBy(orders.createdAt).limit(50);
      await this.processLifecycleQueue();
      await this.processCompletionQueue();
      for (const order of pending) {
        try { await this.dispatchWave(order.id); }
        catch (error) { this.logger.error(`Matching retry failed for ${order.id}`, error instanceof Error ? error.stack : String(error)); }
      }
    } catch (error) {
      this.logger.error("Matching queue failed", error instanceof Error ? error.stack : String(error));
    } finally { this.matchingRunning = false; }
  }

  private readonly logger = new Logger(OrdersService.name);
  constructor(
    private readonly pricingService: PricingService,
  ) {}

  /** Recent activity for the authenticated user; never expose another user's orders. */
  async getNotifications(userId: string, role: string) {
    if(role!=="client"&&role!=="cleaner")return [];
    return db.select({id:notificationOutbox.id,orderId:notificationOutbox.orderId,type:notificationOutbox.kind,createdAt:notificationOutbox.createdAt})
      .from(notificationOutbox).where(and(eq(notificationOutbox.recipientId,userId),or(sql`${notificationOutbox.expiresAt} IS NULL`,gt(notificationOutbox.expiresAt,new Date())),sql`${notificationOutbox.status} <> 'expired'`))
      .orderBy(desc(notificationOutbox.createdAt)).limit(80);
  }

  async getCleanerProfile(cleanerId: string) {
    const [profile] = await db.select().from(cleanerProfiles)
      .where(eq(cleanerProfiles.userId, cleanerId)).limit(1);
    if (!profile) return {
      isAvailable: false, effectiveAvailable: false, locationNeedsRefresh: false, serviceRadiusKm: 5,
      serviceTypes: ["regular", "general", "renovation"],
      hasLocation: false, lastLocationAt: null, availableUntil: null, timeRemainingSeconds: 0, availabilityExpired: false, hasActiveOrder: false,
    };
    const [activeOrder]=await db.select({id:orders.id}).from(orders).where(and(eq(orders.cleanerId,cleanerId),inArray(orders.status,["accepted","en_route","arrived","in_progress"]))).limit(1);
    const hasLocation = profile.latitude != null && profile.longitude != null;
    const availability = availabilityStatus({ optedIn: profile.isAvailable, expiresAt: profile.availableUntil, latitude: profile.latitude, longitude: profile.longitude, lastLocationAt: profile.lastLocationAt });
    return {
      isAvailable: profile.isAvailable,
      ...availability,
      hasActiveOrder:Boolean(activeOrder),
      availableUntil: profile.availableUntil,
      serviceRadiusKm: profile.serviceRadiusKm ?? 5,
      serviceTypes: profile.serviceTypes ?? [],
      hasLocation,
      lastLocationAt: profile.lastLocationAt,
    };
  }

  async updateCleanerProfile(cleanerId: string, input: {
    isAvailable: boolean;
    serviceRadiusKm: number;
    serviceTypes: string[];
    latitude?: number;
    longitude?: number;
    availabilityHours?: AvailabilityHours;
  }) {
    if ((input.latitude == null) !== (input.longitude == null)) {
      throw new BadRequestException("Координаты нужно передавать вместе");
    }
    const [existing] = await db.select({
      userId: cleanerProfiles.userId,
      latitude: cleanerProfiles.latitude,
      longitude: cleanerProfiles.longitude,
      lastLocationAt: cleanerProfiles.lastLocationAt,
      isAvailable: cleanerProfiles.isAvailable,
      availableUntil: cleanerProfiles.availableUntil,
    }).from(cleanerProfiles).where(eq(cleanerProfiles.userId, cleanerId)).limit(1);
    const now = Date.now();
    const savedLocationFresh = locationIsFresh(existing?.latitude, existing?.longitude, existing?.lastLocationAt, new Date(now));
    if (input.isAvailable && input.latitude == null && !savedLocationFresh) {
      throw new BadRequestException("Для выхода на линию обновите геопозицию. Услуги и радиус можно сохранять отдельно.");
    }
    const sessionHours = input.availabilityHours;
    const availableUntil = !input.isAvailable ? null : sessionHours != null
      ? availabilityExpiresAt(sessionHours)
      : existing?.isAvailable && existing.availableUntil && existing.availableUntil.getTime() > now
        ? existing.availableUntil : availabilityExpiresAt(1);
    const values = {
      isAvailable: input.isAvailable,
      availableUntil,
      serviceRadiusKm: input.serviceRadiusKm,
      serviceTypes: input.serviceTypes,
      ...(input.latitude == null ? {} : {
        latitude: String(input.latitude),
        longitude: String(input.longitude),
        lastLocationAt: new Date(),
      }),
      updatedAt: new Date(),
    };
    if (existing) {
      await db.update(cleanerProfiles).set(values)
        .where(eq(cleanerProfiles.userId, cleanerId));
    } else {
      await db.insert(cleanerProfiles).values({ userId: cleanerId, ...values })
        .onConflictDoUpdate({ target: cleanerProfiles.userId, set: values });
    }
    // A newly refreshed/available cleaner can be considered promptly for pending orders.
    // The queue retains its locking and eligibility checks.
    if (input.isAvailable) void this.processMatchingQueue();
    return this.getCleanerProfile(cleanerId);
  }

  async updateCleanerPreferences(cleanerId:string,input:{serviceRadiusKm:number;serviceTypes:string[]}){
    const values={serviceRadiusKm:input.serviceRadiusKm,serviceTypes:input.serviceTypes,updatedAt:new Date()};
    await db.insert(cleanerProfiles).values({userId:cleanerId,...values}).onConflictDoUpdate({target:cleanerProfiles.userId,set:values});
    return this.getCleanerProfile(cleanerId);
  }

  async refreshCleanerLocation(cleanerId:string,input:{latitude:number;longitude:number;availableUntil:string}){
    const now=new Date();
    const expiry=new Date(input.availableUntil);
    if(!Number.isFinite(expiry.getTime())||expiry<=now)throw new ConflictException("Смена закончилась. Включите доступность снова.");
    if(!Number.isFinite(input.latitude)||!Number.isFinite(input.longitude)||Math.abs(input.latitude)>90||Math.abs(input.longitude)>180)throw new BadRequestException("Некорректная геопозиция");
    // A delayed request cannot restart, extend or modify another shift.
    const [updated]=await db.update(cleanerProfiles).set({latitude:String(input.latitude),longitude:String(input.longitude),lastLocationAt:now,updatedAt:now})
      .where(and(eq(cleanerProfiles.userId,cleanerId),eq(cleanerProfiles.isAvailable,true),eq(cleanerProfiles.availableUntil,expiry),gt(cleanerProfiles.availableUntil,now))).returning({id:cleanerProfiles.userId});
    if(!updated)throw new ConflictException("Смена изменилась или завершена. Обновите статус.");
    return this.getCleanerProfile(cleanerId);
  }

  async create(
    userId: string,
    orderData: CreateOrderDto,
  ) {
    if ((orderData.latitude == null) !== (orderData.longitude == null)) {
      throw new BadRequestException("Широту и долготу нужно указать вместе");
    }

    const quote = this.pricingService.calculate(
      orderData.cleaningType,
      orderData.area,
    );

    const [order] = await db
      .insert(orders)
      .values({
        userId,
        address: orderData.address,
        area: orderData.area,
        cleaningType: orderData.cleaningType,
        price: quote.totalPrice,
        latitude: orderData.latitude == null ? null : String(orderData.latitude),
        longitude: orderData.longitude == null ? null : String(orderData.longitude),
        status: "pending",
      })
      .returning();

    // Matching is best-effort: a temporary matching failure must not lose a saved order.
    try {
      await this.dispatchWave(order.id);
    } catch (error) {
      this.logger.error(`Matching failed for order ${order.id}`, error instanceof Error ? error.stack : String(error));
    }
    return order;
  }

  /**
   * Only a currently offered, unexpired private proposal may accept.
   * The conditional order UPDATE serializes competing acceptances in PostgreSQL.
   * All offer changes and audit records commit in the same transaction.
   */
  async accept(orderId: string, cleanerId: string) {
    return db.transaction(async (tx) => {
      // Lock this cleaner's profile before assigning an order, including when
      // they tap different offers at the same time or end their shift.
      const [profile]=await tx.select().from(cleanerProfiles).where(eq(cleanerProfiles.userId,cleanerId)).for("update");
      const now = new Date();
      if(!profile||!availabilityStatus({optedIn:profile.isAvailable,expiresAt:profile.availableUntil,latitude:profile.latitude,longitude:profile.longitude,lastLocationAt:profile.lastLocationAt},now).effectiveAvailable)throw new ConflictException("Выйдите на линию и обновите геопозицию");
      const [busy]=await tx.select({id:orders.id}).from(orders).where(and(eq(orders.cleanerId,cleanerId),inArray(orders.status,["accepted","en_route","arrived","in_progress"]))).limit(1);
      if(busy)throw new ConflictException("У вас уже есть активный заказ");
      const [accepted] = await tx.update(orders)
        .set({ cleanerId, acceptedAt: now, status: "accepted" })
        .where(and(
          eq(orders.id, orderId),
          eq(orders.status, "pending"),
          isNull(orders.cleanerId),
          sql`EXISTS (
            SELECT 1 FROM order_offers AS offer
            WHERE offer.order_id = ${orders.id}
              AND offer.cleaner_id = ${cleanerId}
              AND offer.status = 'offered'
              AND offer.expires_at > ${now}
          )`,
        ))
        .returning();

      if (!accepted) {
        throw new ConflictException("Предложение истекло, отозвано или заказ недоступен");
      }

      await tx.update(orderOffers)
        .set({ status: "accepted", respondedAt: now })
        .where(and(
          eq(orderOffers.orderId, orderId),
          eq(orderOffers.cleanerId, cleanerId),
          eq(orderOffers.status, "offered"),
          gt(orderOffers.expiresAt, now),
        ));

      await tx.update(orderOffers)
        .set({ status: "revoked", respondedAt: now })
        .where(and(
          eq(orderOffers.orderId, orderId),
          eq(orderOffers.status, "offered"),
        ));

      await tx.insert(orderEvents).values({
        orderId,
        actorId: cleanerId,
        eventType: "order_accepted",
      });

      await tx.insert(orderEvents).values({orderId,actorId:cleanerId,eventType:"departure_timer_started",createdAt:now});
      return accepted;
    });
  }


  /**
   * Initial matching wave only. Missing/stale coordinates are NOT treated as
   * a service-area match. No address or apartment data is sent to candidates.
   * Later waves require a separate worker with locking and retry semantics.
   */
  async dispatchWave(orderId: string) {
    const [order] = await db.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order || order.status !== "pending" || order.latitude == null || order.longitude == null) {
      return { offered: 0, reason: "not_eligible_for_geographic_matching" };
    }

    const latitude = Number(order.latitude);
    const longitude = Number(order.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
      return { offered: 0, reason: "invalid_coordinates" };
    }

    const profiles = await db.select({
      cleanerId: cleanerProfiles.userId,
      available: cleanerProfiles.isAvailable,
      availableUntil: cleanerProfiles.availableUntil,
      serviceTypes: cleanerProfiles.serviceTypes,
      radius: cleanerProfiles.serviceRadiusKm,
      latitude: cleanerProfiles.latitude,
      longitude: cleanerProfiles.longitude,
      lastLocationAt: cleanerProfiles.lastLocationAt,
      role: users.role,
      phoneVerifiedAt: users.phoneVerifiedAt,
    }).from(cleanerProfiles).innerJoin(users, eq(cleanerProfiles.userId, users.id));

    const busy = await db.select({ cleanerId: orders.cleanerId })
      .from(orders)
      .where(and(sql`${orders.status} IN ('accepted', 'en_route', 'arrived', 'in_progress')`, sql`${orders.cleanerId} IS NOT NULL`));
    const busyIds = new Set(busy.map(row => row.cleanerId).filter((id): id is string => id !== null));
    const now = new Date();
    // Reputation uses only confirmed, completed jobs. Bayesian smoothing prevents
    // a single five-star review from outranking experienced cleaners by default.
    const completedRatings = await db.select({cleanerId:orders.cleanerId,rating:orders.rating})
      .from(orders).where(and(eq(orders.status,"completed"),eq(orders.reviewVisibility,"published"),sql`${orders.rating} IS NOT NULL`));
    const reputation = new Map<string,{count:number;sum:number}>();
    for(const item of completedRatings) {
      if(!item.cleanerId || item.rating==null)continue;
      const stat=reputation.get(item.cleanerId)??{count:0,sum:0};
      stat.count++;stat.sum+=item.rating;reputation.set(item.cleanerId,stat);
    }

    const candidates: MatchingCandidate[] = profiles.map(profile => {
      const lat = profile.latitude == null ? null : Number(profile.latitude);
      const lon = profile.longitude == null ? null : Number(profile.longitude);
      const locationFresh = locationIsFresh(profile.latitude, profile.longitude, profile.lastLocationAt, now);
      let servesArea = false;
      if (lat !== null && lon !== null && Number.isFinite(lat) && Number.isFinite(lon) &&
          Math.abs(lat) <= 90 && Math.abs(lon) <= 180 &&
          profile.radius != null && profile.radius > 0 && locationFresh) {
        const rad = Math.PI / 180;
        const dLat = (lat - latitude) * rad;
        const dLon = (lon - longitude) * rad;
        const a = Math.sin(dLat / 2) ** 2 +
          Math.cos(latitude * rad) * Math.cos(lat * rad) * Math.sin(dLon / 2) ** 2;
        const km = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
        servesArea = km <= profile.radius;
      }
      return {
        cleanerId: profile.cleanerId,
        verified: profile.role === "cleaner" && profile.phoneVerifiedAt != null,
        available: availabilityStatus({ optedIn: profile.available, expiresAt: profile.availableUntil, latitude: profile.latitude, longitude: profile.longitude, lastLocationAt: profile.lastLocationAt }, now).effectiveAvailable,
        hasActiveOrder: busyIds.has(profile.cleanerId),
        supportsCleaningType: profile.serviceTypes?.includes(order.cleaningType) === true,
        servesArea,
        // Prior 4.2 with weight 5 keeps new cleaners eligible and reduces one-review bias.
        rating: (()=>{const stat=reputation.get(profile.cleanerId);return matchingRating(stat?.sum??0,stat?.count??0);})(),
        reviewCount:reputation.get(profile.cleanerId)?.count??0,
      };
    });

    const ranked = rankCandidates(candidates);

    const result=await db.transaction(async tx => {
      // Serialize any competing dispatch attempts for the same order.
      const locked = await tx.execute(sql`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`);
      if (!locked.rows.length) return { offered: 0, reason: "order_missing" };
      const [current] = await tx.select().from(orders).where(eq(orders.id, orderId));
      if (!current || current.status !== "pending" || current.cleanerId) {
        return { offered: 0, reason: "order_no_longer_pending" };
      }
      const now = new Date();
      // End the search only after the total window has elapsed and no offer is still active.
      // This also safely resolves historical pending orders without touching accepted jobs.
      const existing = await tx.select({
        cleanerId: orderOffers.cleanerId,
        status: orderOffers.status,
        expiresAt: orderOffers.expiresAt,
      }).from(orderOffers).where(eq(orderOffers.orderId, orderId));

      const searchStarted = current.matchingStartedAt ?? current.createdAt;
      const searchExpired = now.getTime() - searchStarted.getTime() >= this.matchingMaxAgeMs;
      const hasActiveOffer = existing.some(offer => offer.status === "offered" && offer.expiresAt > now);
      if (searchExpired && !hasActiveOffer) {
        await tx.update(orderOffers).set({ status: "expired", respondedAt: now })
          .where(and(eq(orderOffers.orderId, orderId), eq(orderOffers.status, "offered")));
        await tx.update(orders).set({ status: "unassigned" })
          .where(and(eq(orders.id, orderId), eq(orders.status, "pending"), isNull(orders.cleanerId)));
        await tx.insert(orderEvents).values({ orderId, eventType: "matching_timeout" });
        return { offered: 0, reason: "matching_timeout" };
      }
      // Wait until all active proposals are answered or expire.
      if (existing.some(offer => offer.status === "offered" && offer.expiresAt > now)) {
        return { offered: 0, reason: "active_offers" };
      }
      await tx.update(orderOffers).set({ status: "expired", respondedAt: now })
        .where(and(eq(orderOffers.orderId, orderId),
          eq(orderOffers.status, "offered"), lte(orderOffers.expiresAt, now)));

      // Never re-offer to a cleaner who declined or previously timed out.
      // Revoked proposals (not declined/expired/released) may be offered again on replacement.
      const previouslyOffered = new Set(existing.filter(offer=>offer.status!=="revoked").map(offer => offer.cleanerId));
      const selected = selectOfferBatch(ranked, previouslyOffered, 3);
      if (!selected.length) return { offered: 0, reason: "no_more_eligible_cleaners" };

      const round = current.matchingRound + 1;
      // Short pilot offer window: next matching wave can proceed after 90 seconds.
      const expiresAt = new Date(now.getTime() + 90 * 1000);
      await tx.insert(orderOffers).values(selected.map(candidate => ({
        orderId, cleanerId: candidate.cleanerId, batchNumber: round,
        status: "offered", expiresAt,
      }))).onConflictDoUpdate({target:[orderOffers.orderId,orderOffers.cleanerId],set:{batchNumber:round,status:"offered",expiresAt,respondedAt:null,createdAt:now},setWhere:eq(orderOffers.status,"revoked")});
      await tx.update(orders).set({
        matchingRound: round,
        matchingStartedAt: current.matchingStartedAt ?? now,
      }).where(eq(orders.id, orderId));
      await tx.insert(orderEvents).values({
        orderId, eventType: "matching_wave_created",
      });
      return { offered: selected.length, round, expiresAt, cleanerIds:selected.map(candidate=>candidate.cleanerId) };
    });
    return result;
  }

  /** Per-order, explicit opt-in; no tracking when not en route. */
  async updateTripLocation(orderId: string, cleanerId: string, latitude: number | null, longitude: number | null) {
    const [order] = await db.select({status:orders.status}).from(orders)
      .where(and(eq(orders.id,orderId),eq(orders.cleanerId,cleanerId))).limit(1);
    if(!order || order.status!=="en_route") throw new ConflictException("Геопозиция доступна только во время поездки");
    if(latitude===null && longitude===null) {
      await db.insert(orderEvents).values({orderId,actorId:cleanerId,eventType:"trip_location_off"});
      return {sharing:false};
    }
    if(latitude===null || longitude===null || !Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude)>90 || Math.abs(longitude)>180) throw new BadRequestException("Некорректные координаты");
    await db.transaction(async tx=>{
      await tx.update(cleanerProfiles).set({latitude:String(latitude),longitude:String(longitude),lastLocationAt:new Date()}).where(eq(cleanerProfiles.userId,cleanerId));
      await tx.insert(orderEvents).values({orderId,actorId:cleanerId,eventType:"trip_location_on"});
    });
    return {sharing:true};
  }

  async markEnRoute(orderId: string, cleanerId: string, input: { travelMode?: string; latitude?: number; longitude?: number } = {}) {
    const mode = input.travelMode ?? "car";
    if (!["car", "walking", "transit"].includes(mode)) throw new BadRequestException("Некорректный способ передвижения");
    const [order] = await db.select({latitude:orders.latitude,longitude:orders.longitude,status:orders.status})
      .from(orders).where(and(eq(orders.id,orderId),eq(orders.cleanerId,cleanerId))).limit(1);
    if (!order || order.status !== "accepted") throw new ConflictException("Заказ уже изменён или не назначен вам");
    let startLat = input.latitude, startLon = input.longitude;
    if (startLat == null || startLon == null) {
      const [profile] = await db.select({latitude:cleanerProfiles.latitude,longitude:cleanerProfiles.longitude,lastLocationAt:cleanerProfiles.lastLocationAt})
        .from(cleanerProfiles).where(eq(cleanerProfiles.userId,cleanerId)).limit(1);
      if (profile?.lastLocationAt && Date.now()-profile.lastLocationAt.getTime()<15*60_000 && profile.latitude!=null && profile.longitude!=null) {
        startLat=Number(profile.latitude);startLon=Number(profile.longitude);
      }
    }
    const valid=(lat:number|undefined,lon:number|undefined)=>lat!=null && lon!=null && Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat)<=90 && Math.abs(lon)<=180;
    let etaMinutes:number|null=null;
    if(valid(startLat,startLon) && order.latitude!=null && order.longitude!=null) {
      const endLat=Number(order.latitude), endLon=Number(order.longitude);
      if(valid(endLat,endLon)) {
        // Fallback distance is an estimate, not a real transit timetable or pedestrian route.
        const rad=Math.PI/180;
        const dLat=(endLat-startLat!)*rad, dLon=(endLon-startLon!)*rad;
        const h=Math.sin(dLat/2)**2+Math.cos(startLat!*rad)*Math.cos(endLat*rad)*Math.sin(dLon/2)**2;
        const directKm=6371*2*Math.asin(Math.min(1,Math.sqrt(h)));
        let roadKm:number|null=null, driveMinutes:number|null=null;
        try {
          const controller=new AbortController();
          const timeout=setTimeout(()=>controller.abort(),6000);
          try {
            const url=`https://router.project-osrm.org/route/v1/driving/${startLon},${startLat};${endLon},${endLat}?overview=false`;
            const response=await fetch(url,{signal:controller.signal});
            if(response.ok) {
              const data=await response.json() as {code?:string;routes?:Array<{distance:number;duration:number}>};
              const route=data.routes?.[0];
              if(data.code==="Ok" && route && Number.isFinite(route.distance) && route.distance>=0 && Number.isFinite(route.duration) && route.duration>=0) {
                roadKm=route.distance/1000;
                driveMinutes=route.duration/60;
              }
            }
          } finally {clearTimeout(timeout);}
        } catch { /* Public routing service may be temporarily unavailable. */ }
        // Straight-line distance is inflated only when the road route is unavailable.
        const estimatedKm=roadKm??directKm*1.4;
        if(estimatedKm<=100 && Number.isFinite(estimatedKm)) {
          if(mode==="car")etaMinutes=Math.max(1,Math.ceil(driveMinutes??estimatedKm/25*60));
          if(mode==="walking")etaMinutes=Math.max(1,Math.ceil(estimatedKm/4.5*60));
          if(mode==="transit")etaMinutes=Math.max(1,Math.ceil(estimatedKm/18*60+10));
        }
      }
    }
    return db.transaction(async tx=>{
      const [locked]=await tx.select().from(orders).where(eq(orders.id,orderId)).for("update");
      if(!locked||locked.cleanerId!==cleanerId||locked.status!=="accepted")throw new ConflictException("Заказ уже изменён");
      const timer=await this.lifecycleStart(tx,orderId,cleanerId,locked.acceptedAt,"departure_timer_started");
      if(timer&&deadlineReached(timer,DEPARTURE_MS,new Date()))throw new ConflictException("Время выезда истекло. Обновите заказы.");
      const [updated]=await tx.update(orders).set({
        status:"en_route",travelMode:mode,etaMinutes,etaCalculatedAt:etaMinutes==null?null:new Date(),
      }).where(and(eq(orders.id,orderId),eq(orders.cleanerId,cleanerId),eq(orders.status,"accepted"))).returning();
      if(!updated)throw new ConflictException("Заказ уже изменён");
      await tx.insert(orderEvents).values({orderId,actorId:cleanerId,eventType:"cleaner_en_route"});
      return updated;
    });
  }


  // New orders only: event-backed clocks avoid retroactive expiry at deployment.
  private async lifecycleStart(tx:Pick<typeof db,"select">,id:string,cleanerId:string,acceptedAt:Date|null,eventType:string){
    if(!acceptedAt)return null;
    const [event]=await tx.select({createdAt:orderEvents.createdAt}).from(orderEvents).where(and(eq(orderEvents.orderId,id),eq(orderEvents.actorId,cleanerId),eq(orderEvents.eventType,eventType),gte(orderEvents.createdAt,acceptedAt))).orderBy(desc(orderEvents.createdAt)).limit(1);
    return event?.createdAt??null;
  }
  private async isRecleanVisit(tx:Pick<typeof db,"select">,order:{id:string;cleanerId:string|null;acceptedAt:Date|null}){
    return !!(order.cleanerId&&await this.lifecycleStart(tx,order.id,order.cleanerId,order.acceptedAt,"reclean_started"));
  }
  private async meetingAt(tx:Pick<typeof db,"select">,order:{id:string;userId:string|null;cleanerId:string|null;acceptedAt:Date|null},arrival:Date|null){
    if(!order.userId||!order.cleanerId)return null;
    return this.lifecycleStart(tx,order.id,order.userId,arrival??order.acceptedAt,"client_met_cleaner");
  }
  async confirmMeeting(orderId:string,clientId:string){
    return db.transaction(async tx=>{
      const [o]=await tx.select().from(orders).where(eq(orders.id,orderId)).for("update");
      if(!o||o.userId!==clientId||o.status!=="arrived"||!o.cleanerId)throw new ConflictException("Подтверждение доступно только после прибытия клинера");
      const arrival=await this.lifecycleStart(tx,o.id,o.cleanerId,o.acceptedAt,"arrival_verified");
      const existing=await this.meetingAt(tx,o,arrival);
      if(existing)return {meetingConfirmedAt:existing};
      const now=new Date();
      if(arrival&&deadlineReached(arrival,MAX_WAIT_MS,now))throw new ConflictException("Срок ожидания истёк. Обратитесь в поддержку.");
      await tx.insert(orderEvents).values({orderId,actorId:clientId,eventType:"client_met_cleaner",createdAt:now});
      await tx.insert(notificationOutbox).values({dedupeKey:"meeting:"+orderId+":"+now.toISOString(),recipientId:o.cleanerId,orderId,kind:"client_met_cleaner",message:"Клиент подтвердил встречу. Ожидание остановлено. Подготовьтесь и нажмите «Начать уборку»."}).onConflictDoNothing();
      return {meetingConfirmedAt:now};
    });
  }
  async markArrived(orderId:string,cleanerId:string,input:unknown){
    return db.transaction(async tx=>{
      const [order]=await tx.select().from(orders).where(eq(orders.id,orderId)).for("update");
      if(!order||order.cleanerId!==cleanerId||order.status!=="en_route")throw new ConflictException("Заказ не в пути или не назначен вам");
      const payload=input&&typeof input==="object"?input as Record<string,unknown>:{};
      const simulated=Object.prototype.hasOwnProperty.call(payload,"simulationDistanceMeters");
      if(order.latitude==null||order.longitude==null)throw new BadRequestException("У заказа нет точных координат. Обратитесь в поддержку.");
      if(simulated){
        if(!await testArrivalEnabled(tx,order))throw new ConflictException("Тестовое прибытие не разрешено для этого заказа");
        if(!validTestDistance(payload.simulationDistanceMeters))throw new BadRequestException("Тестовое расстояние вне допустимой зоны прибытия");
      }else{
        const result=checkArrival(input,{latitude:Number(order.latitude),longitude:Number(order.longitude)});
        if(!result.ok)throw new BadRequestException(result.message);
      }
      const now=new Date();
      const [updated]=await tx.update(orders).set({status:"arrived"}).where(eq(orders.id,orderId)).returning();
      await tx.insert(orderEvents).values([
        {orderId,actorId:cleanerId,eventType:"cleaner_arrived",createdAt:now},
        {orderId,actorId:cleanerId,eventType:"arrival_verified",createdAt:now},
        ...(simulated?[{orderId,actorId:cleanerId,eventType:"arrival_simulated",createdAt:now}]:[]),
        {orderId,actorId:cleanerId,eventType:"trip_location_off",createdAt:now}
      ]);
      if(order.userId)await tx.insert(notificationOutbox).values({dedupeKey:"arrival-wait:"+orderId+":"+now.toISOString(),recipientId:order.userId,orderId,kind:"arrival_wait",message:simulated?"ТЕСТ: прибытие симулировано владельцем. Запущен обычный таймер ожидания 10–30 минут. Списаний нет.":"Клинер прибыл. Встретьте его: первые 10 минут ожидания бесплатны, через 30 минут заказ может быть отменён. В тестовом режиме списаний нет.",expiresAt:new Date(now.getTime()+MAX_WAIT_MS)}).onConflictDoNothing();
      return updated;
    });
  }
  private async processLifecycleQueue(){
    const now=new Date();
    await this.processMeetingReminders(now);
    const due=await db.select({id:orders.id}).from(orders).where(and(inArray(orders.status,["accepted","arrived"]),sql`EXISTS (SELECT 1 FROM order_events e WHERE e.order_id=${orders.id} AND e.actor_id=${orders.cleanerId} AND e.created_at>=${orders.acceptedAt} AND (( ${orders.status}='accepted' AND e.event_type='departure_timer_started' AND e.created_at<=${new Date(now.getTime()-DEPARTURE_REMINDER_MS)} AND (e.created_at<=${new Date(now.getTime()-DEPARTURE_MS)} OR NOT EXISTS (SELECT 1 FROM notification_outbox n WHERE n.dedupe_key='depart-reminder:'||e.id::text))) OR (${orders.status}='arrived' AND e.event_type='arrival_verified' AND NOT EXISTS (SELECT 1 FROM order_events m WHERE m.order_id=e.order_id AND m.actor_id=${orders.userId} AND m.event_type='client_met_cleaner' AND m.created_at>=e.created_at) AND e.created_at<=${new Date(now.getTime()-FREE_WAIT_MS)} AND (e.created_at<=${new Date(now.getTime()-MAX_WAIT_MS)} OR NOT EXISTS (SELECT 1 FROM notification_outbox n WHERE n.dedupe_key='wait-reminder:'||e.id::text)))))`)).limit(50);
    for(const {id} of due){
      try{await db.transaction(async tx=>{
        const [o]=await tx.select().from(orders).where(eq(orders.id,id)).for("update");
        if(!o?.cleanerId||!o.acceptedAt||!["accepted","arrived"].includes(o.status))return;
        const departure=o.status==="accepted";
        const eventType=departure?"departure_timer_started":"arrival_verified";
        const [event]=await tx.select({id:orderEvents.id,createdAt:orderEvents.createdAt}).from(orderEvents).where(and(eq(orderEvents.orderId,id),eq(orderEvents.actorId,o.cleanerId),eq(orderEvents.eventType,eventType),gte(orderEvents.createdAt,o.acceptedAt))).orderBy(desc(orderEvents.createdAt)).limit(1);
        if(!event)return;
        const started=event.createdAt,current=new Date(),limit=departure?DEPARTURE_MS:MAX_WAIT_MS;
        if(!departure&&await this.meetingAt(tx,o,started))return;
        if(deadlineReached(started,limit,current)){
          if(await this.isRecleanVisit(tx,o)){
            await tx.update(orders).set({status:"disputed",completionIssueAt:current}).where(eq(orders.id,id));
            await tx.insert(orderIncidents).values({orderId:id,actorId:o.cleanerId,actorRole:"cleaner",cleanerId:o.cleanerId,kind:"issue",reason:"reclean_interrupted",previousStatus:o.status,comment:departure?"Клинер не подтвердил выезд на повторную уборку":"Встреча для повторной уборки не подтверждена за 30 минут",supportStatus:"open",supportUpdatedAt:current});
            await tx.insert(orderEvents).values({orderId:id,eventType:"reclean_interrupted"});
            for(const recipient of [o.userId,o.cleanerId])if(recipient)await tx.insert(notificationOutbox).values({dedupeKey:"reclean-timeout:"+event.id+":"+recipient,recipientId:recipient,orderId:id,kind:"reclean_interrupted",message:"Повторная уборка не состоялась. Заказ передан поддержке для согласования дальнейшего решения. Нового платного заказа нет."}).onConflictDoNothing();
            return;
          }
          if(departure){
            await tx.update(orders).set({status:"replacement_pending",cleanerId:null,acceptedAt:null,travelMode:null,etaMinutes:null,etaCalculatedAt:null}).where(eq(orders.id,id));
            await tx.update(orderOffers).set({status:"released",respondedAt:current}).where(and(eq(orderOffers.orderId,id),eq(orderOffers.cleanerId,o.cleanerId),eq(orderOffers.status,"accepted")));
            await tx.insert(orderIncidents).values({orderId:id,actorId:o.cleanerId,actorRole:"cleaner",cleanerId:o.cleanerId,kind:"released",reason:"departure_timeout",previousStatus:"accepted"});
            await tx.insert(orderEvents).values({orderId:id,eventType:"departure_timeout"});
          }else{
            await tx.update(orders).set({status:"cancelled"}).where(eq(orders.id,id));
            await tx.insert(orderIncidents).values({orderId:id,actorId:o.cleanerId,actorRole:"cleaner",cleanerId:o.cleanerId,kind:"release",reason:"client_absent",previousStatus:"arrived",supportStatus:"open",supportUpdatedAt:current,comment:"Автоматическая отмена после 30 минут ожидания; факт неявки и основания компенсации подлежат проверке."});
            await tx.insert(orderEvents).values({orderId:id,eventType:"arrival_wait_timeout"});
          }
          for(const recipient of [o.userId,o.cleanerId])if(recipient)await tx.insert(notificationOutbox).values({dedupeKey:"lifecycle-timeout:"+event.id+":"+recipient,recipientId:recipient,orderId:id,kind:departure?"departure_timeout":"arrival_wait_timeout",message:departure?(recipient===o.userId?"Клинер не подтвердил выезд. Найдите другого исполнителя или отмените заказ бесплатно.":"Время выезда истекло. Заказ освобождён."):"30 минут ожидания истекли. Заказ отменён по неявке. Списаний нет; обстоятельства можно оспорить."}).onConflictDoNothing();
        }else if(deadlineReached(started,departure?DEPARTURE_REMINDER_MS:FREE_WAIT_MS,current)){
          const recipient=departure?o.cleanerId:o.userId;
          if(recipient)await tx.insert(notificationOutbox).values({dedupeKey:(departure?"depart-reminder:":"wait-reminder:")+event.id,recipientId:recipient,orderId:id,kind:departure?"departure_reminder":"waiting_reminder",message:departure?"До окончания времени выезда около 5 минут. Подтвердите выезд в CleanGo.":"Прошло 10 минут ожидания. Встретьте клинера; через 30 минут заказ отменится. Платное ожидание пока только тестовое, списаний нет.",expiresAt:new Date(started.getTime()+limit)}).onConflictDoNothing();
        }
      });}catch(error){this.logger.error("Lifecycle processing failed for "+id,error instanceof Error?error.stack:String(error));}
    }
  }

  private async processMeetingReminders(now:Date){
    const due=await db.select({id:orders.id}).from(orders).where(and(eq(orders.status,"arrived"),sql`EXISTS (SELECT 1 FROM order_events e WHERE e.order_id=${orders.id} AND e.actor_id=${orders.userId} AND e.event_type='client_met_cleaner' AND e.created_at>=${orders.acceptedAt} AND e.created_at<=${new Date(now.getTime()-5*60_000)} AND NOT EXISTS (SELECT 1 FROM notification_outbox n WHERE n.dedupe_key='meeting-reminder:'||e.id::text) AND NOT EXISTS (SELECT 1 FROM order_events v WHERE v.order_id=e.order_id AND v.event_type='arrival_verified' AND v.created_at>e.created_at))`)).limit(50);
    for(const {id} of due)await db.transaction(async tx=>{
      const [o]=await tx.select().from(orders).where(eq(orders.id,id)).for("update");
      if(!o||o.status!=="arrived"||!o.cleanerId||!o.userId||!o.acceptedAt)return;
      const arrival=await this.lifecycleStart(tx,id,o.cleanerId,o.acceptedAt,"arrival_verified");
      const [met]=await tx.select({id:orderEvents.id,createdAt:orderEvents.createdAt}).from(orderEvents).where(and(eq(orderEvents.orderId,id),eq(orderEvents.actorId,o.userId),eq(orderEvents.eventType,"client_met_cleaner"),gte(orderEvents.createdAt,arrival??o.acceptedAt))).orderBy(desc(orderEvents.createdAt)).limit(1);
      if(met&&deadlineReached(met.createdAt,5*60_000,now))await tx.insert(notificationOutbox).values({dedupeKey:"meeting-reminder:"+met.id,recipientId:o.cleanerId,orderId:id,kind:"meeting_start_reminder",message:"Клиент подтвердил встречу. Если вы приступили к работе, нажмите «Начать уборку». Ожидание уже остановлено.",expiresAt:new Date(now.getTime()+15*60_000)}).onConflictDoNothing();
    });
  }

  async startCleaning(orderId: string, cleanerId: string) {
    return db.transaction(async tx => {
      const [order]=await tx.select().from(orders).where(eq(orders.id,orderId)).for("update");
      if(!order||order.cleanerId!==cleanerId||order.status!=="arrived")throw new ConflictException("Заказ уже изменён");
      const timer=await this.lifecycleStart(tx,orderId,cleanerId,order.acceptedAt,"arrival_verified");
      const met=await this.meetingAt(tx,order,timer);
      if(!met&&timer&&deadlineReached(timer,MAX_WAIT_MS,new Date()))throw new ConflictException("Время ожидания истекло. Обновите заказы.");
      const [updated] = await tx.update(orders)
        .set({ status: "in_progress" })
        .where(and(eq(orders.id, orderId), eq(orders.cleanerId, cleanerId), eq(orders.status, "arrived")))
        .returning();
      if (!updated) throw new ConflictException("Заказ не назначен вам или уже начат");
      await tx.insert(orderEvents).values({ orderId, actorId: cleanerId, eventType: "cleaning_started" });
      return updated;
    });
  }


  /** Send reminders independently of the cleaner. Never auto-confirm or pay an order. */
  private async processCompletionQueue() {
    const now=new Date();
    const waiting=await db.select({id:orders.id}).from(orders).where(and(eq(orders.status,"pending_confirmation"),or(and(isNull(orders.completionEscalatedAt),lte(orders.completionSubmittedAt,new Date(now.getTime()-24*60*60_000))),and(isNull(orders.completionReminderAt),lte(orders.completionSubmittedAt,new Date(now.getTime()-15*60_000)))))).limit(50);
    for(const {id} of waiting){
      await db.transaction(async tx=>{
        const [order]=await tx.select().from(orders).where(eq(orders.id,id)).for("update");
        if(!order||order.status!=="pending_confirmation"||!order.completionSubmittedAt||!order.userId)return;
        const elapsed=now.getTime()-order.completionSubmittedAt.getTime();
        if(elapsed>=24*60*60_000&&!order.completionEscalatedAt){
          await tx.update(orders).set({completionEscalatedAt:now,completionReminderAt:order.completionReminderAt??now}).where(eq(orders.id,id));
          await tx.insert(orderIncidents).values({orderId:id,actorId:order.userId,actorRole:"client",cleanerId:order.cleanerId,kind:"completion_timeout",reason:"confirmation_timeout",previousStatus:order.status,supportStatus:"open",supportUpdatedAt:now});
          await tx.insert(orderEvents).values({orderId:id,eventType:"completion_support_escalated"});
        }else if(elapsed>=15*60_000&&!order.completionReminderAt){
          await tx.update(orders).set({completionReminderAt:now}).where(eq(orders.id,id));
          await tx.insert(orderEvents).values({orderId:id,eventType:"completion_reminder_sent"});
        }
      });
    }
  }

  /** Client chooses the inspection method; photographs are the safe default. */
  async setInspectionMethod(orderId:string, clientId:string, method:"personal"|"photos") {
    if (!["personal","photos"].includes(method)) throw new BadRequestException("Некорректный способ проверки");
    const [updated] = await db.update(orders).set({inspectionMethod:method})
      .where(and(eq(orders.id,orderId),eq(orders.userId,clientId),
        inArray(orders.status,["accepted","en_route","arrived","in_progress"]))).returning();
    if (!updated) throw new ConflictException("Выбрать проверку можно только до завершения назначенной уборки");
    await db.insert(orderEvents).values({orderId,actorId:clientId,eventType:"inspection_method_updated"});
    return {inspectionMethod:updated.inspectionMethod};
  }

  async confirmCompletion(orderId:string, clientId:string) {
    const updated=await db.transaction(async tx=>{
      const [order] = await tx.update(orders).set({status:"completed",clientConfirmedAt:new Date()})
        .where(and(eq(orders.id,orderId),eq(orders.userId,clientId),eq(orders.status,"pending_confirmation"))).returning();
      if(!order)throw new ConflictException("Уборка не ожидает подтверждения");
      await tx.insert(orderEvents).values({orderId,actorId:clientId,eventType:"completion_confirmed"});
      const visits=await tx.select({claim:orderIncidents.reason}).from(orderIncidents).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.kind,"reclean_accepted")));
      const now=new Date();
      if(visits.length)await tx.update(orderIncidents).set({supportStatus:"resolved",supportResolvedAt:now,supportUpdatedAt:now}).where(and(eq(orderIncidents.orderId,orderId),inArray(orderIncidents.id,visits.map(v=>v.claim)),inArray(orderIncidents.supportStatus,["open","in_review"])));
      return order;
    });
    return {status:updated.status,clientConfirmedAt:updated.clientConfirmedAt};
  }

  async reportCompletionIssue(orderId:string,clientId:string) {
    return this.handleOrderException(orderId,clientId,"client",{action:"issue",reason:"quality",expectedStatus:"pending_confirmation"});
  }

  async leaveReview(orderId:string,clientId:string,rating:number,reviewText?:string) {
    if(!validRating(rating))throw new BadRequestException("Оценка от 0,5 до 5 с шагом 0,5");
    let text:string|null;
    try{text=normalizedReview(reviewText);}catch{throw new BadRequestException("Отзыв должен содержать до 1000 символов");}
    return db.transaction(async tx=>{
      const [order]=await tx.select().from(orders).where(and(eq(orders.id,orderId),eq(orders.userId,clientId))).for("update");
      if(!order||order.status!=="completed"||!order.cleanerId)throw new ConflictException("Отзыв доступен только по своему завершённому заказу");
      if(order.reviewedAt||order.rating!=null){
        if(order.rating===rating&&order.reviewText===text)return {rating,reviewText:text};
        throw new ConflictException("Отзыв уже оставлен");
      }
      await tx.update(orders).set({rating,reviewText:text,reviewedAt:new Date(),reviewVisibility:"published"}).where(eq(orders.id,orderId));
      await tx.insert(orderEvents).values({orderId,actorId:clientId,eventType:"review_submitted"});
      return {rating,reviewText:text};
    });
  }

  async cleanerReputation(cleanerId:string) {
    return publicReputation(cleanerId);
  }

  async reportReview(orderId:string,cleanerId:string,reason:string,comment?:string){
    if(!reviewReportReasons.includes(reason as typeof reviewReportReasons[number])||(comment!=null&&(typeof comment!=="string"||comment.length>1000))||(reason==="other"&&!comment?.trim()))throw new BadRequestException("Укажите корректную причину жалобы");
    return db.transaction(async tx=>{
      const [order]=await tx.select().from(orders).where(and(eq(orders.id,orderId),eq(orders.cleanerId,cleanerId))).for("update");
      if(!order||order.status!=="completed"||order.rating==null)throw new ConflictException("Отзыв недоступен");
      const [existing]=await tx.select({id:orderIncidents.id}).from(orderIncidents).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.actorId,cleanerId),eq(orderIncidents.kind,"review_report"))).limit(1);
      if(existing)return {reported:true};
      await tx.insert(orderIncidents).values({orderId,actorId:cleanerId,actorRole:"cleaner",cleanerId,kind:"review_report",reason,comment:comment?.trim()||null,previousStatus:order.status,supportStatus:"open",supportUpdatedAt:new Date()});
      await tx.insert(orderEvents).values({orderId,actorId:cleanerId,eventType:"review_reported"});
      return {reported:true};
    });
  }

  async completeCleaning(orderId: string, cleanerId: string, photos: string[] = []) {
    const [already]=await db.select().from(orders).where(and(eq(orders.id,orderId),eq(orders.cleanerId,cleanerId),inArray(orders.status,["pending_confirmation","completed","disputed"]))).limit(1);
    if(already?.completionSubmittedAt)return already;
    // Store small private photo reports in PostgreSQL for MVP. No public image URLs.
    if (!Array.isArray(photos)) throw new BadRequestException("Некорректные фотографии");
    for(const photo of photos) {
      if(typeof photo!=="string" || photo.length>450000) throw new BadRequestException("Фотография слишком большая");
      const match=/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo);
      if(!match) throw new BadRequestException("Формат фото: JPEG, PNG или WebP");
      const bytes=Buffer.from(match[2],"base64");
      if(bytes.length>320000 || bytes.length<100 || !(
        (bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff) ||
        (bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4e&&bytes[3]===0x47) ||
        (bytes.toString("ascii",0,4)==="RIFF"&&bytes.toString("ascii",8,12)==="WEBP")
      )) throw new BadRequestException("Фото повреждено или превышает 320 КБ");
    }
    const [current]=await db.select({inspectionMethod:orders.inspectionMethod}).from(orders)
      .where(and(eq(orders.id,orderId),eq(orders.cleanerId,cleanerId),eq(orders.status,"in_progress"))).limit(1);
    if(!current) throw new ConflictException("Завершить можно только свою выполняемую уборку");
    if(photos.length<3 || photos.length>5)
      throw new BadRequestException("Для завершения уборки нужны 3–5 фотографий результата");
    const submitted = await db.transaction(async tx => {
      const [updated] = await tx.update(orders)
        .set({ status: "pending_confirmation", completionPhotos:photos, completionSubmittedAt:new Date(),completionReminderAt:null,completionEscalatedAt:null })
        .where(and(eq(orders.id, orderId), eq(orders.cleanerId, cleanerId), eq(orders.status, "in_progress"),eq(orders.inspectionMethod,current.inspectionMethod)))
        .returning();
      if (!updated) throw new ConflictException("Завершить можно только свою выполняемую уборку");
      await tx.insert(orderEvents).values({ orderId, actorId: cleanerId, eventType: "cleaning_completed" });
      return updated;
    });
    return submitted;
  }

  /** Client-visible aggregate counts, never identities or coordinates of candidate cleaners. */
  async getCounterpartAvatar(orderId:string,userId:string,role:string) {
    const [order]=await db.select({clientId:orders.userId,cleanerId:orders.cleanerId,status:orders.status})
      .from(orders).where(eq(orders.id,orderId)).limit(1);
    const active=["accepted","en_route","arrived","in_progress","pending_confirmation"];
    if(!order||!active.includes(order.status))return null;
    const counterpart=role==="client"&&order.clientId===userId?order.cleanerId:role==="cleaner"&&order.cleanerId===userId?order.clientId:null;
    if(!counterpart)return null;
    const [avatar]=await db.select({image:userAvatars.image}).from(userAvatars).where(eq(userAvatars.userId,counterpart)).limit(1);
    return {avatar:avatar?.image??null};
  }

  async getMatchingProgress(orderId: string, clientId: string) {
    const [order] = await db.select({ id: orders.id, status: orders.status, cleanerId: orders.cleanerId, travelMode:orders.travelMode, etaMinutes:orders.etaMinutes, etaCalculatedAt:orders.etaCalculatedAt })
      .from(orders).where(and(eq(orders.id, orderId), eq(orders.userId, clientId))).limit(1);
    if (!order) return null;
    const now = new Date();
    const offers = await db.select({ status: orderOffers.status, expiresAt: orderOffers.expiresAt })
      .from(orderOffers).where(eq(orderOffers.orderId, orderId));
    const sent = offers.length;
    const declined = offers.filter(offer => offer.status === "declined").length;
    const awaiting = offers.filter(offer => offer.status === "offered" && offer.expiresAt > now).length;
    let cleaner: { name: string; phone: string | null } | null = null;
    if (order.cleanerId && ["accepted", "en_route", "arrived", "in_progress", "pending_confirmation", "completed", "disputed"].includes(order.status)) {
      const [user] = await db.select({ firstName: users.firstName, lastName: users.lastName, phone: users.phone })
        .from(users).where(eq(users.id, order.cleanerId)).limit(1);
      if (user) cleaner = { name: [user.firstName, user.lastName].filter(Boolean).join(" ") || "Исполнитель CleanGo", phone: user.phone };
    }
    let tripLocation: {latitude:number;longitude:number}|null=null;
    if(order.status==="en_route" && order.cleanerId) {
      const [event]=await db.select({eventType:orderEvents.eventType}).from(orderEvents)
        .where(and(eq(orderEvents.orderId,orderId),eq(orderEvents.actorId,order.cleanerId),inArray(orderEvents.eventType,["trip_location_on","trip_location_off"])))
        .orderBy(desc(orderEvents.createdAt),desc(orderEvents.id)).limit(1);
      if(event?.eventType==="trip_location_on") {
        const [profile]=await db.select({latitude:cleanerProfiles.latitude,longitude:cleanerProfiles.longitude,lastLocationAt:cleanerProfiles.lastLocationAt})
          .from(cleanerProfiles).where(eq(cleanerProfiles.userId,order.cleanerId)).limit(1);
        if(profile?.latitude!=null && profile.longitude!=null && profile.lastLocationAt && Date.now()-profile.lastLocationAt.getTime()<30_000) {
          tripLocation={latitude:Number(profile.latitude),longitude:Number(profile.longitude)};
        }
      }
    }
    return { status: order.status, sent, declined, awaiting, cleaner, tripLocation, travelMode:order.travelMode, etaMinutes:order.etaMinutes, etaCalculatedAt:order.etaCalculatedAt, cleanerId:order.cleanerId };
  }

  async recleanRequests(cleanerId:string){
    return db.select({id:orderIncidents.id,orderId:orders.id,cleaningType:orders.cleaningType,area:orders.area,comment:orderIncidents.comment,createdAt:orderIncidents.createdAt}).from(orderIncidents).innerJoin(orders,eq(orders.id,orderIncidents.orderId)).where(and(eq(orderIncidents.cleanerId,cleanerId),eq(orderIncidents.kind,"reclean_request"),eq(orders.cleanerId,cleanerId),eq(orders.status,"disputed"))).orderBy(desc(orderIncidents.createdAt)).limit(20);
  }
  async answerReclean(requestId:string,cleanerId:string,accept:boolean){
    const [proposal]=await db.select().from(orderIncidents).where(and(eq(orderIncidents.id,requestId),eq(orderIncidents.cleanerId,cleanerId),eq(orderIncidents.kind,"reclean_request"))).limit(1);
    if(!proposal)throw new ConflictException("Предложение недоступно");
    return db.transaction(async tx=>{
      const [claim]=await tx.select().from(orderIncidents).where(eq(orderIncidents.id,proposal.reason)).for("update");
      if(!claim||!["open","in_review"].includes(claim.supportStatus??""))throw new ConflictException("Обращение закрыто");
      if(accept)await tx.select({id:cleanerProfiles.userId}).from(cleanerProfiles).where(eq(cleanerProfiles.userId,cleanerId)).for("update");
      const [order]=await tx.select().from(orders).where(eq(orders.id,proposal.orderId)).for("update");
      if(!order||order.status!=="disputed"||order.cleanerId!==cleanerId||claim.orderId!==order.id)throw new ConflictException("Заказ изменился");
      const [request]=await tx.select().from(orderIncidents).where(and(eq(orderIncidents.id,requestId),eq(orderIncidents.kind,"reclean_request"))).for("update");
      if(!request)throw new ConflictException("Предложение уже обработано");
      const now=new Date();
      if(accept){
        const [busy]=await tx.select({id:orders.id}).from(orders).where(and(eq(orders.cleanerId,cleanerId),inArray(orders.status,["accepted","en_route","arrived","in_progress"]))).limit(1);
        if(busy)throw new ConflictException("Сначала завершите текущий активный заказ");
        if(order.completionPhotos?.length)await tx.insert(orderIncidents).values({orderId:order.id,actorId:cleanerId,actorRole:"cleaner",cleanerId,kind:"reclean_snapshot",reason:claim.id,previousStatus:"pending_confirmation",photos:order.completionPhotos,comment:"Исходный фотоотчёт перед повторной уборкой"});
        await tx.update(orders).set({status:"accepted",acceptedAt:now,travelMode:null,etaMinutes:null,etaCalculatedAt:null,completionPhotos:null,completionSubmittedAt:null,completionReminderAt:null,completionEscalatedAt:null,completionIssueAt:null}).where(eq(orders.id,order.id));
        await tx.insert(orderEvents).values([{orderId:order.id,actorId:cleanerId,eventType:"reclean_started",createdAt:now},{orderId:order.id,actorId:cleanerId,eventType:"departure_timer_started",createdAt:now}]);
        await tx.update(orderIncidents).set({supportStatus:"in_review",supportUpdatedAt:now}).where(eq(orderIncidents.id,claim.id));
      }
      await tx.update(orderIncidents).set({kind:accept?"reclean_accepted":"reclean_declined"}).where(eq(orderIncidents.id,requestId));
      await tx.insert(supportAudit).values({incidentId:claim.id,actorId:cleanerId,action:accept?"reclean_accepted":"reclean_declined",note:accept?"Клинер свободен и принял повторную уборку":"Клинер отказался. Требуется новое решение поддержки."});
      if(order.userId)await tx.insert(notificationOutbox).values({dedupeKey:"reclean-answer:"+requestId,recipientId:order.userId,orderId:order.id,kind:"reclean_answer",message:accept?"Клинер принял повторную уборку. Ожидаем выезда. Дополнительной оплаты нет.":"Клинер не принял повторную уборку. Поддержка рассмотрит другой вариант."}).onConflictDoNothing();
      return {orderId:order.id,status:accept?"accepted":"disputed"};
    });
  }

  async findCleanerJobs(cleanerId: string) {
    const jobs=await db.select({
      userId:orders.userId,cleanerId:orders.cleanerId,acceptedAt:orders.acceptedAt,
      id: orders.id, status: orders.status, cleaningType: orders.cleaningType,
      area: orders.area, price: orders.price, address: orders.address,
      createdAt: orders.createdAt, latitude: orders.latitude, longitude: orders.longitude, clientFirstName: users.firstName,
      clientLastName: users.lastName, clientPhone: users.phone, inspectionMethod:orders.inspectionMethod,
    }).from(orders).leftJoin(users, eq(orders.userId, users.id))
      .where(and(eq(orders.cleanerId, cleanerId), sql`${orders.status} IN ('accepted', 'en_route', 'arrived', 'in_progress')`))
      .orderBy(desc(orders.createdAt));
    return Promise.all(jobs.map(async job=>{const simulationAllowed=await testArrivalEnabled(db,job);const {userId,cleanerId,acceptedAt,...visible}=job;return {...visible,simulationAllowed};}));
  }

  /**
   * Private active proposals for one authenticated cleaner.
   * Deliberately select only non-sensitive order fields: never return
   * full address, exact coordinates, apartment, or client identity.
   */
  async findActiveOffers(cleanerId: string) {
    const profile=await this.getCleanerProfile(cleanerId);
    if(!profile.effectiveAvailable||profile.hasActiveOrder)return [];
    const now = new Date();
    return db.select({
      offerId: orderOffers.id,
      orderId: orderOffers.orderId,
      expiresAt: orderOffers.expiresAt,
      cleaningType: orders.cleaningType,
      area: orders.area,
      price: orders.price,
      approximateArea: orders.areaHint,
      distanceKm: sql<number|null>`CASE WHEN ${orders.latitude} IS NULL OR ${orders.longitude} IS NULL OR ${cleanerProfiles.latitude} IS NULL OR ${cleanerProfiles.longitude} IS NULL THEN NULL ELSE greatest(0.5,round((6371 * acos(least(1.0,greatest(-1.0,sin(radians(${orders.latitude}::double precision))*sin(radians(${cleanerProfiles.latitude}::double precision))+cos(radians(${orders.latitude}::double precision))*cos(radians(${cleanerProfiles.latitude}::double precision))*cos(radians((${orders.longitude}::double precision)-(${cleanerProfiles.longitude}::double precision)))))) * 2)::numeric)/2)::float END`,
      createdAt: orders.createdAt,
    })
      .from(orderOffers)
      .innerJoin(orders, eq(orderOffers.orderId, orders.id))
      .innerJoin(cleanerProfiles, eq(cleanerProfiles.userId, orderOffers.cleanerId))
      .where(and(
        eq(orderOffers.cleanerId, cleanerId),
        eq(orderOffers.status, "offered"),
        gt(orderOffers.expiresAt, now),
        eq(orders.status, "pending"),
        isNull(orders.cleanerId),
      ))
      .orderBy(desc(orders.createdAt));
  }

  /** A cleaner may decline only their own active private offer. */
  async decline(orderId: string, cleanerId: string) {
    return db.transaction(async (tx) => {
      const now = new Date();
      const [declined] = await tx.update(orderOffers)
        .set({ status: "declined", respondedAt: now })
        .where(and(
          eq(orderOffers.orderId, orderId),
          eq(orderOffers.cleanerId, cleanerId),
          eq(orderOffers.status, "offered"),
          gt(orderOffers.expiresAt, now),
          sql`EXISTS (
            SELECT 1 FROM orders AS o
            WHERE o.id = ${orderOffers.orderId}
              AND o.status = 'pending'
              AND o.cleaner_id IS NULL
          )`,
        ))
        .returning({ id: orderOffers.id });

      if (!declined) {
        throw new ConflictException("Активное предложение не найдено");
      }
      await tx.insert(orderEvents).values({
        orderId,
        actorId: cleanerId,
        eventType: "offer_declined",
      });
      return { declined: true };
    });
  }

  async cancelByClient(orderId:string,clientId:string) {
    // Legacy entrypoint remains limited to cancellation before assignment.
    return this.handleOrderException(orderId,clientId,"client",{action:"cancel",reason:"changed_plans",expectedStatus:"pending"});
  }

  async handleOrderException(orderId:string,actorId:string,role:ExceptionRole,input:{action:ExceptionAction;reason:string;comment?:string;photos?:string[];expectedStatus:string;requestId?:string}){
    const {action,reason,expectedStatus}=input;
    const comment=input.comment?.trim()||null;
    const photos=input.photos??[];
    if(!exceptionReasons.includes(reason as typeof exceptionReasons[number])||comment&&comment.length>1000||!Array.isArray(photos)||photos.length>3)throw new BadRequestException("Некорректные данные обращения");
    for(const photo of photos){
      if(typeof photo!=="string"||photo.length>420000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(photo))throw new BadRequestException("Фото: JPEG до 300 КБ");
      const bytes=Buffer.from(photo.slice(23),"base64");if(bytes.length<100||bytes.length>315000||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255)throw new BadRequestException("Некорректная фотография");
    }
    if(["other","service_question","private_support","damage_partial","damage_full","damage_review","arrival_unverified","access_disputed"].includes(reason)&&!comment)throw new BadRequestException("Опишите причину");
    const result=await db.transaction(async tx=>{
      const [order]=await tx.select().from(orders).where(eq(orders.id,orderId)).for("update");
      if(!order||(role==="client"?order.userId!==actorId:order.cleanerId!==actorId)){
        // A retried release may arrive after the old cleaner has been detached.
        if(input.requestId){const [previous]=await tx.select({id:orderIncidents.id}).from(orderIncidents).where(and(eq(orderIncidents.id,input.requestId),eq(orderIncidents.orderId,orderId),eq(orderIncidents.actorId,actorId),inArray(orderIncidents.kind,action==="release"||action==="replacement"?[action,"released"]:[action]))).limit(1);if(previous)return {status:"recorded",duplicate:true,clientId:null,cleanerId:null};}
        throw new ConflictException("Заказ недоступен");
      }
      if(input.requestId){const [previous]=await tx.select({id:orderIncidents.id}).from(orderIncidents).where(and(eq(orderIncidents.id,input.requestId),eq(orderIncidents.orderId,orderId),eq(orderIncidents.actorId,actorId),inArray(orderIncidents.kind,action==="release"||action==="replacement"?[action,"released"]:[action]))).limit(1);if(previous)return {status:order.status,duplicate:true,clientId:null,cleanerId:null};}
      if(order.status!==expectedStatus||!allowedException(role,order.status,action,reason))throw new ConflictException("Статус заказа изменился. Обновите данные.");
      const now=new Date();
      if(action==="issue"&&reason.startsWith("damage_")){
        const [existing]=await tx.select({id:orderIncidents.id}).from(orderIncidents).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.actorId,actorId),inArray(orderIncidents.reason,["damage_review","damage_partial","damage_full"]),inArray(orderIncidents.supportStatus,["open","in_review"]))).limit(1);
        if(existing)throw new ConflictException("По этому заказу уже рассматривается претензия по ущербу");
      }
      const verifiedWait=order.cleanerId&&order.status==="arrived"?await this.lifecycleStart(tx,orderId,order.cleanerId,order.acceptedAt,"arrival_verified"):null;
      const met=order.status==="arrived"?await this.meetingAt(tx,order,verifiedWait):null;
      if(met&&(action==="cancel"||action==="release"||action==="wait"))throw new ConflictException("Встреча подтверждена. При проблеме обратитесь в поддержку.");
      if(reason==="access_disputed"&&!met)throw new ConflictException("Встреча ещё не подтверждена");
      if(role==="cleaner"&&verifiedWait&&action==="wait")return {status:order.status,waitStartedAt:verifiedWait,duplicate:true,clientId:null,cleanerId:null};
      if(role==="cleaner"&&verifiedWait&&needsWait(reason))throw new ConflictException("Ожидание уже идёт. Через 30 минут заказ завершится автоматически.");
      if(role==="cleaner"&&(action==="wait"||needsWait(reason))){
        const [wait]=await tx.select({createdAt:orderIncidents.createdAt}).from(orderIncidents).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.actorId,actorId),eq(orderIncidents.kind,"wait"),gte(orderIncidents.createdAt,order.acceptedAt??order.createdAt))).orderBy(desc(orderIncidents.createdAt)).limit(1);
        if(action==="wait"&&wait)return {status:order.status,waitStartedAt:wait.createdAt,duplicate:true,clientId:null,cleanerId:null};
        if(action!=="wait"&&(order.status!=="arrived"||!waitElapsed(wait?.createdAt??null,now)))throw new ConflictException("Сначала запустите ожидание на 10 минут");
      }
      const repeatVisit=await this.isRecleanVisit(tx,order);
      let status=order.status;
      if(action==="cancel")status="cancelled";
      if(action==="release")status=needsWait(reason)?"disputed":"replacement_pending";
      if(action==="replacement")status="pending";
      if(action==="issue"&&issuePausesOrder(order.status,reason))status="disputed";
      if(repeatVisit&&["cancel","release","replacement"].includes(action))status="disputed";
      const detach=!repeatVisit&&(action==="replacement"||(action==="release"&&status==="replacement_pending"));
      const incidentKind=repeatVisit&&["cancel","release","replacement"].includes(action)?"issue":detach?"released":action;
      const needsSupport=(repeatVisit&&status==="disputed")||isSupportCase(incidentKind,reason,order.status);
      const [createdIncident]=await tx.insert(orderIncidents).values({...(input.requestId?{id:input.requestId}:{}),orderId,actorId,actorRole:role,cleanerId:order.cleanerId,kind:incidentKind,reason:repeatVisit&&["cancel","release","replacement"].includes(action)?"reclean_interrupted":reason,comment:repeatVisit&&["cancel","release","replacement"].includes(action)?("Повторный визит не состоялся: "+reason+". "+(comment??"")).slice(0,1000):comment,photos,previousStatus:order.status,createdAt:now,...(needsSupport?{supportStatus:"open",supportUpdatedAt:now}:{})}).returning({id:orderIncidents.id});
      if(needsSupport&&incidentKind==="issue"&&["quality","other","service_question","reclean_interrupted"].includes(reason)){const recipient=role==="client"?order.cleanerId:order.userId;if(recipient&&recipient!==actorId)await tx.insert(notificationOutbox).values({dedupeKey:"support-open:"+createdIncident.id+":"+recipient,recipientId:recipient,orderId,kind:"support_message",message:"По вашему заказу открыто обращение. Перейдите в раздел «Мои обращения» CleanGo."}).onConflictDoNothing();}
      if(status!==order.status){
        await tx.update(orders).set({status,...(detach?{cleanerId:null,acceptedAt:null,travelMode:null,etaMinutes:null,etaCalculatedAt:null,matchingStartedAt:now}:{}),...(status==="disputed"?{completionIssueAt:now}:{})}).where(eq(orders.id,orderId));
        await tx.update(orderOffers).set({status:"revoked",respondedAt:now}).where(and(eq(orderOffers.orderId,orderId),eq(orderOffers.status,"offered")));
        if(detach&&order.cleanerId)await tx.update(orderOffers).set({status:"released",respondedAt:now}).where(and(eq(orderOffers.orderId,orderId),eq(orderOffers.cleanerId,order.cleanerId),eq(orderOffers.status,"accepted")));
        if(detach||status==="cancelled"||status==="disputed")await tx.insert(orderEvents).values({orderId,actorId,eventType:"trip_location_off"});
      }
      await tx.insert(orderEvents).values({orderId,actorId,eventType:action==="wait"?"client_wait_started":status==="disputed"?"order_issue_reported":status==="cancelled"?"order_cancelled":status==="replacement_pending"?"cleaner_released":action==="replacement"?"replacement_started":"order_issue_reported"});
      return {status,waitStartedAt:action==="wait"?now:undefined,duplicate:false,clientId:order.userId,cleanerId:order.cleanerId};
    });
    if(!result.duplicate&&action!=="wait"){
      if(result.status==="pending")void this.processMatchingQueue();
    }
    return {status:result.status,waitStartedAt:"waitStartedAt" in result?result.waitStartedAt:undefined};
  }

  // Only the cleaner assigned to this order can submit evidence to its specific claim.
  async damageCase(orderId:string,cleanerId:string){
    const [claim]=await db.select({id:orderIncidents.id,status:orderIncidents.supportStatus,reason:orderIncidents.reason,createdAt:orderIncidents.createdAt}).from(orderIncidents).innerJoin(orders,eq(orders.id,orderIncidents.orderId)).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.cleanerId,cleanerId),eq(orders.cleanerId,cleanerId),eq(orderIncidents.actorRole,"client"),eq(orderIncidents.kind,"issue"),inArray(orderIncidents.reason,["damage_review","damage_partial","damage_full"]))).orderBy(desc(orderIncidents.createdAt)).limit(1);
    if(!claim)return null;
    const evidence=await db.select({id:orderIncidents.id,createdAt:orderIncidents.createdAt}).from(orderIncidents).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.actorId,cleanerId),eq(orderIncidents.kind,"damage_evidence"),eq(orderIncidents.reason,claim.id))).limit(1);
    return {...claim,submitted:evidence.length>0};
  }
  async submitDamageEvidence(orderId:string,cleanerId:string,input:{caseId:string;comment:string;photos?:string[]}){
    if(!input||typeof input.caseId!=="string"||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.caseId)||typeof input.comment!=="string"||!input.comment.trim()||input.comment.length>1000)throw new BadRequestException("Опишите обстоятельства");
    const photos=input.photos??[];
    if(!Array.isArray(photos)||photos.length>3)throw new BadRequestException("Не больше 3 фотографий");
    for(const photo of photos){
      if(typeof photo!=="string"||photo.length>420000||!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(photo))throw new BadRequestException("Фото: JPEG до 300 КБ");
      const bytes=Buffer.from(photo.slice(23),"base64");
      if(bytes.length<100||bytes.length>315000||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255)throw new BadRequestException("Некорректная фотография");
    }
    return db.transaction(async tx=>{
      const [claim]=await tx.select().from(orderIncidents).where(and(eq(orderIncidents.id,input.caseId),eq(orderIncidents.orderId,orderId),eq(orderIncidents.cleanerId,cleanerId),eq(orderIncidents.actorRole,"client"),eq(orderIncidents.kind,"issue"),inArray(orderIncidents.reason,["damage_review","damage_partial","damage_full"]))).for("update");
      if(!claim)throw new ConflictException("Обращение недоступно");
      const [order]=await tx.select({id:orders.id,status:orders.status}).from(orders).where(and(eq(orders.id,orderId),eq(orders.cleanerId,cleanerId))).for("update");
      if(!order)throw new ConflictException("Заказ недоступен");
      const [existing]=await tx.select({id:orderIncidents.id}).from(orderIncidents).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.actorId,cleanerId),eq(orderIncidents.kind,"damage_evidence"),eq(orderIncidents.reason,claim.id))).limit(1);
      if(existing)return {submitted:true};
      if(!["open","in_review"].includes(claim.supportStatus??""))throw new ConflictException("Обращение уже закрыто");
      await tx.insert(orderIncidents).values({orderId,actorId:cleanerId,actorRole:"cleaner",cleanerId,kind:"damage_evidence",reason:claim.id,comment:input.comment.trim(),photos,previousStatus:order.status});
      await tx.insert(orderEvents).values({orderId,actorId:cleanerId,eventType:"damage_evidence_submitted"});
      return {submitted:true};
    });
  }
  async getExceptionState(orderId:string,actorId:string,role:ExceptionRole){
    const [order]=await db.select({id:orders.id,userId:orders.userId,cleanerId:orders.cleanerId,acceptedAt:orders.acceptedAt,status:orders.status}).from(orders).where(eq(orders.id,orderId)).limit(1);
    if(!order||(role==="client"?order.userId!==actorId:order.cleanerId!==actorId))throw new ConflictException("Заказ недоступен");
    const [wait]=role==="cleaner"&&order.acceptedAt?await db.select({createdAt:orderIncidents.createdAt}).from(orderIncidents).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.actorId,actorId),eq(orderIncidents.kind,"wait"),gte(orderIncidents.createdAt,order.acceptedAt))).orderBy(desc(orderIncidents.createdAt)).limit(1):[];
    const departure=order.cleanerId&&order.status==="accepted"?await this.lifecycleStart(db,orderId,order.cleanerId,order.acceptedAt,"departure_timer_started"):null;
    const arrival=order.cleanerId&&order.status==="arrived"?await this.lifecycleStart(db,orderId,order.cleanerId,order.acceptedAt,"arrival_verified"):null;
    const met=order.status==="arrived"?await this.meetingAt(db,order,arrival):null;
    return {status:order.status,meetingConfirmedAt:met,serverNow:new Date(),departureDeadline:departure?new Date(departure.getTime()+DEPARTURE_MS):null,arrivalVerifiedAt:arrival,waitStartedAt:arrival??wait?.createdAt??null};
  }

  async findMinePage(userId: string, section: ClientHistorySection, page: number) {
    const filter=clientHistoryFilter(section);
    const condition=and(eq(orders.userId,userId),filter.exclude?notInArray(orders.status,filter.statuses):inArray(orders.status,filter.statuses));
    const [totalRow]=await db.select({total:count()}).from(orders).where(condition);
    const items=await db.select({id:orders.id,cleaningType:orders.cleaningType,area:orders.area,address:orders.address,status:orders.status,price:orders.price,createdAt:orders.createdAt,rating:orders.rating}).from(orders).where(condition).orderBy(desc(orders.createdAt),desc(orders.id)).limit(5).offset((page-1)*5);
    return {items,page,pageSize:5,total:totalRow?.total??0,hasMore:page*5<(totalRow?.total??0)};
  }

  async findCleanerHistory(cleanerId:string,page:number){
    const former=sql`EXISTS (SELECT 1 FROM order_incidents i WHERE i.order_id=${orders.id} AND i.cleaner_id=${cleanerId} AND i.kind='released')`;
    const current=eq(orders.cleanerId,cleanerId);
    const condition=or(and(current,inArray(orders.status,cleanerHistoryStatuses)),former);
    const [totalRow]=await db.select({total:count()}).from(orders).where(condition);
    const items=await db.select({id:orders.id,cleaningType:orders.cleaningType,area:orders.area,status:sql<string>`CASE WHEN ${current} THEN ${orders.status} ELSE 'released' END`,price:orders.price,createdAt:orders.createdAt,completionSubmittedAt:sql<Date|null>`CASE WHEN ${current} THEN ${orders.completionSubmittedAt} END`,clientConfirmedAt:sql<Date|null>`CASE WHEN ${current} THEN ${orders.clientConfirmedAt} END`,rating:sql<number|null>`CASE WHEN ${current} AND ${orders.reviewVisibility}=\'published\' THEN ${orders.rating} END`}).from(orders).where(condition).orderBy(desc(orders.createdAt),desc(orders.id)).limit(5).offset((page-1)*5);
    return {items,page,pageSize:5,total:totalRow?.total??0,hasMore:page*5<(totalRow?.total??0)};
  }

  async findCleanerHistoryDetail(cleanerId:string,orderId:string){
    const [item]=await db.select({id:orders.id,cleaningType:orders.cleaningType,area:orders.area,status:orders.status,price:orders.price,createdAt:orders.createdAt,completionSubmittedAt:orders.completionSubmittedAt,clientConfirmedAt:orders.clientConfirmedAt,inspectionMethod:orders.inspectionMethod,completionPhotos:orders.completionPhotos,rating:sql<number|null>`CASE WHEN ${orders.reviewVisibility}=\'published\' THEN ${orders.rating} END`,reviewText:sql<string|null>`CASE WHEN ${orders.reviewVisibility}=\'published\' THEN ${orders.reviewText} END`,reviewVisibility:orders.reviewVisibility,reviewReported:sql<boolean>`EXISTS (SELECT 1 FROM order_incidents i WHERE i.order_id=${orders.id} AND i.actor_id=${cleanerId} AND i.kind=\'review_report\')`}).from(orders).where(and(eq(orders.id,orderId),eq(orders.cleanerId,cleanerId),inArray(orders.status,cleanerHistoryStatuses))).limit(1);
    if(item)return item;
    const [former]=await db.select({id:orders.id,cleaningType:orders.cleaningType,area:orders.area,price:orders.price,createdAt:orders.createdAt}).from(orders).where(and(eq(orders.id,orderId),sql`EXISTS (SELECT 1 FROM order_incidents i WHERE i.order_id=${orders.id} AND i.cleaner_id=${cleanerId} AND i.kind='released')`)).limit(1);
    return former?{...former,status:"released"}:null;
  }

  async findOneForClient(orderId: string, clientId: string) {
    const [order] = await db.select().from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.userId, clientId))).limit(1);
    if(!order)return null;
    const [reclean]=order.status==="disputed"?await db.select({id:orderIncidents.id}).from(orderIncidents).where(and(eq(orderIncidents.orderId,orderId),eq(orderIncidents.kind,"reclean_request"))).limit(1):[];
    return {...order,recleanPending:!!reclean};
  }

  async findByUserId(userId: string) {
    return db
      .select()
      .from(orders)
      .where(eq(orders.userId, userId))
      .orderBy(desc(orders.createdAt));
  }
}
