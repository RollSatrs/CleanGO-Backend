import {Body,Controller,Get,Post,Patch,Req,Param,Query,UseGuards,ParseUUIDPipe,BadRequestException,Header} from "@nestjs/common";
import {AuthGuard,type AuthenticatedRequest} from "../auth/auth.guard.js";
import {AdminAuthService,AdminGuard,type AdminRequest} from "./admin-auth.js";
import {AdminDataService} from "./admin-data.service.js";
import {SupportService} from "./support.service.js";
import {supportActions,type SupportAction} from "./support-rules.js";
function page(v:string){const n=Number(v);if(!Number.isInteger(n)||n<1||n>10000)throw new BadRequestException("Некорректная страница");return n;}
@Controller("admin")
export class AdminController{
 constructor(private readonly auth:AdminAuthService,private readonly data:AdminDataService,private readonly support:SupportService){}
 @Header("Cache-Control","no-store") @Post("session/start") start(@Body() body:{key?:unknown}){return this.auth.start(body?.key);}
 @Header("Cache-Control","no-store") @Post("session/verify") verify(@Body() body:{challengeId?:unknown;code?:unknown}){return this.auth.verify(body?.challengeId,body?.code);}
 @Header("Cache-Control","no-store") @Post("qr/start") qrStart(){return this.auth.qrStart();}
 @Header("Cache-Control","no-store") @Post("qr/consume") qrConsume(@Body() body:{id?:unknown;browser?:unknown}){return this.auth.qrConsume(body?.id,body?.browser,"login");}
 @Header("Cache-Control","no-store") @UseGuards(AdminGuard) @Post("qr/pair") pair(@Req() req:AdminRequest){return this.auth.pairStart(req.admin.id,req.adminToken);}
 @Header("Cache-Control","no-store") @UseGuards(AdminGuard) @Post("qr/pair-consume") pairConsume(@Req() req:AdminRequest,@Body() body:{id?:unknown;browser?:unknown}){return this.auth.qrConsume(body?.id,body?.browser,"pair",req.admin.id);}
 @UseGuards(AdminGuard) @Post("qr/revoke") revoke(@Req() req:AdminRequest){return this.auth.revokePhone(req.admin.id);}
 @Header("Cache-Control","no-store") @UseGuards(AuthGuard) @Get("phone/access") phoneAccess(@Req() req:AuthenticatedRequest){return this.auth.phoneAccess(req.user.id);}
 @Header("Cache-Control","no-store") @UseGuards(AuthGuard) @Post("phone/inspect") inspect(@Req() req:AuthenticatedRequest,@Body() body:{id?:unknown;scan?:unknown}){return this.auth.phoneInspect(req.user.id,body?.id,body?.scan);}
 @UseGuards(AuthGuard) @Post("phone/approve") approve(@Req() req:AuthenticatedRequest,@Body() body:{id?:unknown;scan?:unknown;deviceId?:unknown;token?:unknown}){return this.auth.phoneApprove(req.user.id,body);}
 @UseGuards(AdminGuard) @Get("session/me") me(@Req() req:AdminRequest){return {id:req.admin.id,name:req.admin.name};}
 @UseGuards(AdminGuard) @Post("session/logout") logout(@Req() req:AdminRequest){this.auth.logout(req.adminToken);return {ok:true};}
 @UseGuards(AdminGuard) @Get("dashboard") async dashboard(@Query("days") value="14"){const days=Number(value);if(!Number.isInteger(days)||days<1||days>90)throw new BadRequestException("Период: от 1 до 90 дней");return {...await this.support.overview(),...await this.data.dashboard(days)};}
 @UseGuards(AdminGuard) @Get("orders") orders(@Query("page") p="1",@Query("status") status?:string,@Query("q") q?:string,@Query("userId") userId?:string){if(userId&&!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(userId))throw new BadRequestException("Некорректный ID");return this.data.ordersPage(page(p),status,q,userId);}
 @UseGuards(AdminGuard) @Get("orders/:id") order(@Param("id",ParseUUIDPipe) id:string){return this.data.order(id);}
 @UseGuards(AdminGuard) @Patch("orders/:id/arrival-test") arrivalTest(@Req() req:AdminRequest,@Param("id",ParseUUIDPipe) id:string,@Body() body:{enabled?:unknown}){if(typeof body?.enabled!=="boolean")throw new BadRequestException("Укажите состояние тестового режима");return this.data.setArrivalTest(id,req.admin.id,body.enabled);}
 @UseGuards(AdminGuard) @Get("users") users(@Query("page") p="1",@Query("role") role?:string,@Query("q") q?:string){return this.data.usersPage(page(p),role,q);}
 @Header("Cache-Control","no-store") @UseGuards(AdminGuard) @Get("users/:id/avatar") avatar(@Param("id",ParseUUIDPipe) id:string){return this.data.avatar(id);}
 @Header("Cache-Control","no-store") @UseGuards(AdminGuard) @Get("orders/:id/photos/:index") photo(@Param("id",ParseUUIDPipe) id:string,@Param("index") index:string){if(!/^\d{1,2}$/.test(index))throw new BadRequestException("Некорректное фото");return this.data.completionPhoto(id,Number(index));}
 @UseGuards(AdminGuard) @Get("users/:id") user(@Param("id",ParseUUIDPipe) id:string){return this.data.user(id);}
 @UseGuards(AdminGuard) @Get("reviews") reviews(@Query("page") p="1",@Query("userId") userId?:string){if(userId&&!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(userId))throw new BadRequestException("Некорректный ID");return this.data.reviews(page(p),userId);}
 @UseGuards(AdminGuard) @Get("cases") cases(@Query("page") p="1",@Query("status") status="open"){if(!["open","in_review","resolved","all","waiting","reclean"].includes(status))throw new BadRequestException("Некорректный статус");return this.support.queue(status,page(p));}
 @UseGuards(AdminGuard) @Get("cases/:id") detail(@Param("id",ParseUUIDPipe) id:string){return this.support.detail(id);}
 @Header("Cache-Control","no-store") @UseGuards(AdminGuard) @Get("cases/:id/messages") thread(@Req() req:AdminRequest,@Param("id",ParseUUIDPipe) id:string,@Query("before") before?:string){return this.support.thread(id,req.admin.id,"admin",before);}
 @UseGuards(AdminGuard) @Post("cases/:id/messages") message(@Req() req:AdminRequest,@Param("id",ParseUUIDPipe) id:string,@Body() body:{body?:unknown;photos?:unknown}){return this.support.message(id,req.admin.id,"admin",body);}
 @UseGuards(AdminGuard) @Patch("cases/:id") act(@Req() req:AdminRequest,@Param("id",ParseUUIDPipe) id:string,@Body() body:{action:SupportAction;note?:string}){if(!body||!supportActions.includes(body.action)||(body.note!==undefined&&typeof body.note!=="string"))throw new BadRequestException("Некорректное действие");return this.support.act(id,req.admin.id,body.action,body.note??"");}
}
