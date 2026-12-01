import {createHash,timingSafeEqual,randomBytes} from "node:crypto";
export const qrDigest=(v:string)=>createHash("sha256").update(v).digest("hex");
export const qrSecret=()=>randomBytes(32).toString("hex");
export function qrValid(v:unknown):v is string{return typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);}
export function qrMatches(value:unknown,hash:string){return qrValid(value)&&qrValid(hash)&&timingSafeEqual(Buffer.from(qrDigest(value),"hex"),Buffer.from(hash,"hex"));}
export type QrRequest={mode:"login"|"pair";scanHash:string;browserHash:string;ownerId:string|null;keyHash:string;expires:number;code:string;approved:boolean;deviceHash?:string;};
export function qrReady(q:QrRequest|undefined,now:number,mode:"login"|"pair",keyHash:string){return !!q&&q.mode===mode&&q.expires>now&&q.keyHash===keyHash&&!q.approved;}
