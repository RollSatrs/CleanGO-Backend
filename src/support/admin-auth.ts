import {CanActivate,ExecutionContext,Injectable,UnauthorizedException,ForbiddenException,ServiceUnavailableException,HttpException,HttpStatus,BadRequestException} from "@nestjs/common";
import {createHash,randomBytes,randomInt,timingSafeEqual} from "node:crypto";
import type {Request} from "express";
import {and,eq} from "drizzle-orm";
import {qrDigest,qrSecret,qrValid,qrMatches,qrReady,type QrRequest} from "./admin-qr-rules.js";
import {db} from "../db/index.js";
import {users,adminBiometricDevices} from "../db/schema.js";
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
const equal=(a:string,b:string)=>timingSafeEqual(Buffer.from(digest(a)),Buffer.from(digest(b)));
const denied=()=>new UnauthorizedException("Неверный ключ или код");
type Owner={id:string;name:string;telegramId:bigint};
type Challenge={ownerId:string;codeHash:string;expires:number;attempts:number};
type Session={ownerId:string;expires:number;keyHash:string;method?:"otp"|"qr"};
export type AdminRequest=Request&{admin:Owner;adminToken:string};
@Injectable()
export class AdminAuthService {
 private challenges=new Map<string,Challenge>();
 private qrRequests=new Map<string,QrRequest>();
 private qrStarts:number[]=[];
 private qrApprovals:number[]=[];
 private sessions=new Map<string,Session>();
 private attempts:number[]=[];
 private lastSend=0;
 private key(){
   const key=process.env.CLEANGO_ADMIN_ACCESS_KEY??"";
   if(!/^[a-f0-9]{64}$/i.test(key))throw new ServiceUnavailableException("Вход администратора ещё не настроен");
   return key;
 }
 private async owner():Promise<Owner>{
   const ids=(process.env.CLEANGO_ADMIN_USER_IDS??"").split(",").map(x=>x.trim()).filter(Boolean);
   if(ids.length!==1||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(ids[0]))throw new ServiceUnavailableException("Настройте один аккаунт владельца");
   const [u]=await db.select({id:users.id,firstName:users.firstName,lastName:users.lastName,telegramId:users.telegramId,verified:users.phoneVerifiedAt}).from(users).where(eq(users.id,ids[0])).limit(1);
   if(!u?.verified||!u.telegramId)throw new ForbiddenException("Аккаунт владельца не подтверждён");
   return {id:u.id,name:[u.firstName,u.lastName].filter(Boolean).join(" ")||"Владелец",telegramId:u.telegramId};
 }
 private prune(now:number){
   for(const [k,v] of this.challenges)if(v.expires<=now)this.challenges.delete(k);
   for(const [k,v] of this.sessions)if(v.expires<=now)this.sessions.delete(k);
   for(const [k,v] of this.qrRequests)if(v.expires<=now)this.qrRequests.delete(k);
 }
 async start(key:unknown){
   const expected=this.key(),now=Date.now();this.prune(now);
   this.attempts=this.attempts.filter(t=>t>now-300000);
   if(this.attempts.length>=5)throw new HttpException("Слишком много попыток. Повторите позже.",HttpStatus.TOO_MANY_REQUESTS);
   this.attempts.push(now);
   if(typeof key!=="string"||key.length!==64||!equal(key,expected))throw denied();
   if(now-this.lastSend<60000)throw new HttpException("Повторный код доступен через минуту",HttpStatus.TOO_MANY_REQUESTS);
   this.lastSend=now;
   const owner=await this.owner(),bot=process.env.TELEGRAM_BOT_TOKEN;
   if(!bot)throw new ServiceUnavailableException("Telegram не настроен");
   const challengeId=randomBytes(32).toString("hex"),code=String(randomInt(100000,1000000));
   this.challenges.clear();
   this.challenges.set(challengeId,{ownerId:owner.id,codeHash:digest(code+challengeId),expires:now+300000,attempts:0});
   try{
     const response=await fetch("https://api.telegram.org/bot"+bot+"/sendMessage",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:owner.telegramId.toString(),text:"CleanGo Admin: код входа "+code+". Действует 5 минут. Никому не передавайте код."}),signal:AbortSignal.timeout(10000)});
     const result=await response.json() as {ok?:boolean};
     if(!response.ok||!result.ok)throw Error("delivery");
   }catch{this.challenges.delete(challengeId);throw new ServiceUnavailableException("Не удалось отправить код. Откройте чат с ботом и повторите позже.");}
   return {challengeId};
 }
 async verify(challengeId:unknown,code:unknown){
   const key=this.key(),now=Date.now();this.prune(now);
   if(typeof challengeId!=="string"||typeof code!=="string"||!/^\d{6}$/.test(code))throw denied();
   const c=this.challenges.get(challengeId);
   if(!c)throw denied();
   c.attempts++;
   if(!equal(c.codeHash,digest(code+challengeId))){if(c.attempts>=5)this.challenges.delete(challengeId);throw denied();}
   this.challenges.delete(challengeId);
   const owner=await this.owner();
   if(owner.id!==c.ownerId)throw denied();
   if(this.sessions.size>=10)throw new HttpException("Слишком много сессий. Выйдите из другой сессии.",HttpStatus.TOO_MANY_REQUESTS);
   const token=randomBytes(32).toString("hex");
   this.sessions.set(digest(token),{ownerId:owner.id,expires:now+7200000,keyHash:digest(key),method:"otp"});
   return {token,expiresIn:7200};
 }
 private async phoneOwner(userId:string){
   const owner=await this.owner();if(owner.id!==userId)throw new ForbiddenException("Доступ только для владельца");return owner;
 }
 async phoneAccess(userId:string){const owner=await this.phoneOwner(userId);const [d]=await db.select({ownerId:adminBiometricDevices.ownerId}).from(adminBiometricDevices).where(and(eq(adminBiometricDevices.ownerId,owner.id),eq(adminBiometricDevices.keyHash,digest(this.key())))).limit(1);return {allowed:true,paired:!!d};}
 private newQr(mode:"login"|"pair",ownerId:string|null){
   const now=Date.now();this.prune(now);this.qrStarts=this.qrStarts.filter(t=>t>now-60000);
   if(this.qrStarts.length>=60||this.qrRequests.size>=200)throw new HttpException("Слишком много запросов входа",HttpStatus.TOO_MANY_REQUESTS);
   this.qrStarts.push(now);
   const id=qrSecret(),scan=qrSecret(),browser=qrSecret(),code=String(randomInt(100000,1000000)),expires=now+120000;
   this.qrRequests.set(id,{mode,scanHash:qrDigest(scan),browserHash:qrDigest(browser),ownerId,keyHash:digest(this.key()),expires,code,approved:false});
   return {id,scan,browser,code,expiresAt:expires,mode};
 }
 qrStart(){return this.newQr("login",null);}
 async pairStart(ownerId:string,sessionToken:string){
   await this.phoneOwner(ownerId);
   if(this.sessions.get(digest(sessionToken))?.method!=="otp")throw new ForbiddenException("Для привязки телефона сначала войдите по ключу и коду Telegram");
   return this.newQr("pair",ownerId);
 }
 async phoneInspect(userId:string,id:unknown,scan:unknown){
   await this.phoneOwner(userId);if(!qrValid(id))throw denied();const q=this.qrRequests.get(id);
   if(!q||!qrReady(q,Date.now(),q.mode,digest(this.key()))||!qrMatches(scan,q.scanHash)||(q.ownerId&&q.ownerId!==userId))throw new UnauthorizedException("QR-код истёк или недействителен");
   return {mode:q.mode,code:q.code,expiresAt:q.expires};
 }
 async phoneApprove(userId:string,input:{id?:unknown;scan?:unknown;deviceId?:unknown;token?:unknown}){
   const owner=await this.phoneOwner(userId);const {id,scan,deviceId,token}=input??{};
   if(!qrValid(id)||!qrValid(token)||typeof deviceId!=="string"||!deviceId.length||deviceId.length>512)throw new BadRequestException("Некорректные данные устройства");
   const now=Date.now();this.prune(now);this.qrApprovals=this.qrApprovals.filter(t=>t>now-60000);if(this.qrApprovals.length>=15)throw new HttpException("Слишком много попыток",HttpStatus.TOO_MANY_REQUESTS);this.qrApprovals.push(now);
   const q=this.qrRequests.get(id),keyHash=digest(this.key());
   if(!q||!qrReady(q,now,q.mode,keyHash)||!qrMatches(scan,q.scanHash)||(q.ownerId&&q.ownerId!==owner.id))throw denied();
   const deviceHash=digest(deviceId);
   if(q.mode==="pair"){
     // Pairing is authorized by the already authenticated desktop, not by a phone flag.
     await db.insert(adminBiometricDevices).values({ownerId:owner.id,deviceHash,tokenHash:digest(token),keyHash}).onConflictDoUpdate({target:adminBiometricDevices.ownerId,set:{deviceHash,tokenHash:digest(token),keyHash,createdAt:new Date(),lastUsedAt:null}});
   }else{
     const [device]=await db.select().from(adminBiometricDevices).where(eq(adminBiometricDevices.ownerId,owner.id)).limit(1);
     if(!device||device.keyHash!==keyHash||device.deviceHash!==deviceHash||!qrMatches(token,device.tokenHash))throw new ForbiddenException("Телефон не привязан. Войдите по ключу и привяжите его в настройках Admin.");
     await db.update(adminBiometricDevices).set({lastUsedAt:new Date()}).where(and(eq(adminBiometricDevices.ownerId,owner.id),eq(adminBiometricDevices.tokenHash,device.tokenHash),eq(adminBiometricDevices.keyHash,keyHash)));
   }
   if(this.qrRequests.get(id)!==q||!qrReady(q,Date.now(),q.mode,keyHash))throw denied();
   q.ownerId=owner.id;q.deviceHash=deviceHash;q.approved=true;
   return {ok:true,mode:q.mode};
 }
 async qrConsume(id:unknown,browser:unknown,mode:"login"|"pair",ownerId?:string){
   if(!qrValid(id))throw denied();const q=this.qrRequests.get(id);
   if(!q||q.mode!==mode||q.expires<=Date.now()||q.keyHash!==digest(this.key())||!qrMatches(browser,q.browserHash)||(ownerId&&q.ownerId!==ownerId))throw new UnauthorizedException("QR-код истёк");
   if(!q.approved)return {status:"pending"};
   const owner=await this.owner();
   if(q.ownerId!==owner.id||this.qrRequests.get(id)!==q||q.expires<=Date.now())throw denied();
   const [device]=await db.select({deviceHash:adminBiometricDevices.deviceHash}).from(adminBiometricDevices).where(and(eq(adminBiometricDevices.ownerId,owner.id),eq(adminBiometricDevices.keyHash,q.keyHash))).limit(1);
   if(!device||device.deviceHash!==q.deviceHash||this.qrRequests.get(id)!==q)throw denied();
   this.qrRequests.delete(id);
   if(mode==="pair")return {status:"paired"};
   if(this.sessions.size>=10)throw new HttpException("Слишком много сессий. Выйдите из другой сессии.",HttpStatus.TOO_MANY_REQUESTS);
   const token=qrSecret();this.sessions.set(digest(token),{ownerId:owner.id,expires:Date.now()+7200000,keyHash:q.keyHash,method:"qr"});
   return {status:"approved",token,expiresIn:7200};
 }
 async revokePhone(ownerId:string){
   await this.phoneOwner(ownerId);await db.delete(adminBiometricDevices).where(eq(adminBiometricDevices.ownerId,ownerId));
   this.qrRequests.clear();for(const [key,s] of this.sessions)if(s.ownerId===ownerId&&s.method==="qr")this.sessions.delete(key);return {ok:true};
 }
 async authenticate(token:string){
   const now=Date.now();this.prune(now);
   const s=this.sessions.get(digest(token));
   if(!s||s.keyHash!==digest(this.key()))throw new UnauthorizedException("Войдите в CleanGo Admin");
   const owner=await this.owner();
   if(owner.id!==s.ownerId)throw new UnauthorizedException("Сессия недействительна");
   return owner;
 }
 logout(token:string){this.sessions.delete(digest(token));}
}
@Injectable()
export class AdminGuard implements CanActivate{
 constructor(private readonly auth:AdminAuthService){}
 async canActivate(context:ExecutionContext){
   const req=context.switchToHttp().getRequest<AdminRequest>();
   const m=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization??"");
   if(!m)throw new UnauthorizedException("Войдите в CleanGo Admin");
   req.admin=await this.auth.authenticate(m[1]);req.adminToken=m[1];return true;
 }
}
