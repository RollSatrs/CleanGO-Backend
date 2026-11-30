
export const DEPARTURE_MS=15*60_000;
export const DEPARTURE_REMINDER_MS=10*60_000;
export const FREE_WAIT_MS=10*60_000;
export const MAX_WAIT_MS=30*60_000;
export const ARRIVAL_RADIUS_M=150;
export const MAX_ACCURACY_M=75;
export const MAX_POSITION_AGE_MS=30_000;
export function distanceMeters(a:{latitude:number;longitude:number},b:{latitude:number;longitude:number}){
 const rad=Math.PI/180;
 const h=Math.sin((a.latitude-b.latitude)*rad/2)**2+Math.cos(a.latitude*rad)*Math.cos(b.latitude*rad)*Math.sin((a.longitude-b.longitude)*rad/2)**2;
 return 6371000*2*Math.asin(Math.sqrt(Math.max(0,Math.min(1,h))));
}
export function checkArrival(input:unknown,target:{latitude:number;longitude:number},now=Date.now()){
 const p=input as {latitude:number;longitude:number;accuracy:number;capturedAt:number}|null;
 if(!p||!Number.isFinite(p.latitude)||!Number.isFinite(p.longitude)||Math.abs(p.latitude)>90||Math.abs(p.longitude)>180||!Number.isFinite(target.latitude)||!Number.isFinite(target.longitude)||Math.abs(target.latitude)>90||Math.abs(target.longitude)>180)return {ok:false,message:"Не удалось определить координаты заказа или клинера"};
 if(!Number.isFinite(p.accuracy)||p.accuracy<=0||p.accuracy>MAX_ACCURACY_M)return {ok:false,message:"Недостаточная точность GPS. Включите точную геолокацию и повторите проверку."};
 if(!Number.isFinite(p.capturedAt)||p.capturedAt>now+5000||now-p.capturedAt>MAX_POSITION_AGE_MS)return {ok:false,message:"Геопозиция устарела. Повторите проверку."};
 const distance=distanceMeters(p,target);
 if(distance+p.accuracy>ARRIVAL_RADIUS_M)return {ok:false,message:"Приблизьтесь к адресу и повторите проверку."};
 return {ok:true,message:"Прибытие подтверждено"};
}
export function deadlineReached(start:Date,ms:number,now:Date){return now.getTime()-start.getTime()>=ms;}
