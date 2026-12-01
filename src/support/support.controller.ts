import {Controller,ForbiddenException,Get,Query,Req,UseGuards,BadRequestException,Post,Param,ParseUUIDPipe,Body} from "@nestjs/common";
import type {Request} from "express";
import {AuthGuard,type AuthenticatedRequest} from "../auth/auth.guard.js";
import {SupportService} from "./support.service.js";
@Controller("support")
@UseGuards(AuthGuard)
export class SupportController{
 constructor(private readonly service:SupportService){}
 @Get("mine") mine(@Req() req:Request,@Query("page") p="1"){const u=(req as AuthenticatedRequest).user;if(!u.phoneVerifiedAt)throw new ForbiddenException("Подтвердите телефон");const n=Number(p);if(!Number.isInteger(n)||n<1||n>10000)throw new BadRequestException("Некорректная страница");return this.service.mine(u.id,n);}
 @Get("cases/:id/messages") thread(@Req() req:Request,@Param("id",ParseUUIDPipe) id:string,@Query("before") before?:string){const u=(req as AuthenticatedRequest).user;if(!u.phoneVerifiedAt||!["client","cleaner"].includes(u.role))throw new ForbiddenException("Подтвердите профиль");return this.service.thread(id,u.id,u.role,before);}
 @Post("cases/:id/messages") message(@Req() req:Request,@Param("id",ParseUUIDPipe) id:string,@Body() body:{body?:unknown;photos?:unknown}){const u=(req as AuthenticatedRequest).user;if(!u.phoneVerifiedAt||(u.role!=="client"&&u.role!=="cleaner"))throw new ForbiddenException("Подтвердите профиль");return this.service.message(id,u.id,u.role,body);}
 @Get("access") access(){return {staff:false};}
}
