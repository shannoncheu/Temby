import type { ManualHistoryIntent } from '@prisma/client';
import type { ManualIntentView } from '../catalog-types';
import { watchedUtc,minuteIso,releasedMinuteIso,localDateMidnightUtc } from '../manual-time';
import { db } from './db';
import { accessToken,ownerRead,parseRetryAfter,parseTrakt,traktUserAgent } from './trakt';
import { normalizeHistory,object,string,id } from './history';
import { catalogItem,numericId } from './catalog';
import { randomInt } from 'node:crypto';
import { posterUrl } from './config';
import { acquireOwnerLease, releaseOwnerLease, withOwnerLease } from './lease';
const LEASE=10*60*1000;
export function intentView(row:ManualHistoryIntent):ManualIntentView{const mediaId=row.kind==='movie'?`movie:${row.targetTraktId}`:`show:${row.showTraktId}`;return {id:row.id,kind:row.kind,mediaId,title:row.title,year:row.year,season:row.season,episode:row.episode,watchedAt:row.watchedAt.toISOString(),timezone:row.timezone,status:row.status==='batch_pending'?'uncertain':row.status,errorCode:row.errorCode,sent:!!row.sentAt,poster:posterUrl(mediaId,row.posterPath)};}
export async function prepareManual(ownerId:string,input:Record<string,unknown>){
 if(input.kind!=='movie'&&input.kind!=='show')throw new Error('INVALID_INPUT');
 const kind=input.kind,target=numericId(input.id),useRelease=input.dateSource==='release';
 if(input.dateSource!==undefined&&!useRelease)throw new Error('INVALID_INPUT');
 let timezone:string;
 if(useRelease){
  if(input.timezone!==undefined){
   timezone=string(input.timezone);
   try{new Intl.DateTimeFormat('en',{timeZone:timezone}).format();}catch{throw new Error('INVALID_TIMEZONE');}
  }else{
   const owner=await db.owner.findUnique({where:{id:ownerId},select:{timezone:true}});
   timezone=owner?.timezone||'UTC';
  }
 }else{
  timezone=string(input.timezone);
 }
 let watchedAt=useRelease?null:new Date(watchedUtc(string(input.localTime),timezone));
 const summary=object((await ownerRead(ownerId,`/${kind==='movie'?'movies':'shows'}/${target}`,{extended:'full'})).data);
 if(numericId(object(summary.ids).trakt)!==target)throw new Error('INVALID_INPUT');
 let release=summary.released;
 let episodeId:string|null=null,season:number|null=null,episode:number|null=null;
 if(kind==='show'){
  if(!Number.isInteger(input.season)||!Number.isInteger(input.episode)||Number(input.season)<0||Number(input.season)>999||Number(input.episode)<0||Number(input.episode)>9999)throw new Error('EPISODE_REQUIRED');
  season=Number(input.season);episode=Number(input.episode);
  const ep=object((await ownerRead(ownerId,`/shows/${target}/seasons/${season}/episodes/${episode}`,{extended:'full'})).data);
  if(ep.season!==season||ep.number!==episode)throw new Error('EPISODE_REQUIRED');episodeId=numericId(object(ep.ids).trakt);
  release=ep.first_aired;
 }
 if(useRelease){
  let released:string|null=null;
  if(kind==='movie'){
   if(typeof release==='string'){
    released=localDateMidnightUtc(release,timezone);
   }
  }else{
   released=releasedMinuteIso(release);
  }
  if(!released)throw new Error('RELEASE_DATE_UNAVAILABLE');
  watchedAt=new Date(released);
 }
 if(!watchedAt)throw new Error('RELEASE_DATE_UNAVAILABLE');
 const item=await catalogItem(kind,summary);
 const mediaId=`${kind}:${target}`;
 const media=await db.media.findUniqueOrThrow({where:{id:mediaId}});
 const key={ownerId,kind:kind==='movie'?'movie':'episode',targetTraktId:episodeId||target,watchedAt};
 const existing=await db.manualHistoryIntent.findUnique({where:{ownerId_kind_targetTraktId_watchedAt:key}});
 const targetMin=minuteIso(watchedAt.toISOString());
 const minStart=new Date(targetMin),minEnd=new Date(minStart.getTime()+60000);
 let canReset=!existing||['draft','superseded','rejected'].includes(existing.status)||(existing.status==='retryable'&&!existing.sentAt&&existing.updatedAt.getTime()<Date.now()-30*60000);
 if(existing?.status==='confirmed'){
  const bound=existing.remoteEventId?await db.watchEvent.findFirst({where:{id:existing.remoteEventId,ownerId},select:{id:true,watchedAt:true}}):null;
  const boundSameMinute=!!(bound?.watchedAt&&minuteIso(bound.watchedAt.toISOString())===targetMin);
  if(boundSameMinute)return {...intentView(existing),sent:false,errorCode:'ALREADY_EXISTS'};
  canReset=true;
 }else if(existing&&!canReset){
  return intentView(existing);
 }
 const duplicateEvent=await db.watchEvent.findFirst({
  where:{
   ownerId,
   mediaId,
   watchedAt:{gte:minStart,lt:minEnd},
   ...(kind==='show'?{OR:[{episodeId},{episode:{showId:mediaId,season:season!,number:episode!}}]}:{episodeId:null}),
  },
  select:{id:true},
 });
 if(duplicateEvent){
  return {id:duplicateEvent.id,kind:key.kind,mediaId,title:item.title,year:item.year,season,episode,watchedAt:watchedAt.toISOString(),timezone,status:'confirmed',errorCode:'ALREADY_EXISTS',sent:false,poster:posterUrl(mediaId,media.posterPath)};
 }
 const fields={...key,showTraktId:kind==='show'?target:null,season,episode,timezone,title:item.title,year:item.year,posterPath:media.posterPath};
 const row=await db.manualHistoryIntent.upsert({where:{ownerId_kind_targetTraktId_watchedAt:key},create:fields,update:existing&&canReset?{title:item.title,timezone,posterPath:media.posterPath,status:'draft',sentAt:null,remoteEventId:null,confirmedAt:null,errorCode:null}:{}});
 return intentView(row);
}
function historyPath(kind:string,targetTraktId:string){return `/sync/history/${kind==='movie'?'movies':'episodes'}/${numericId(targetTraktId)}`;}
async function findInItemHistory(
 ownerId:string,
 item:{kind:string;targetTraktId:string;watchedAt:Date},
 matchRow:(row:Record<string,unknown>,raw:unknown)=>boolean,
 onPage?:()=>Promise<void>,
){
 const date=item.watchedAt.getTime(),query={start_at:new Date(date-86400000).toISOString().slice(0,10),end_at:new Date(date+86400000).toISOString().slice(0,10),extended:'full'};
 let pages=1,total:number|null=null;const seen=new Set<string>();
 for(let page=1;page<=pages;page++){
  const response=await ownerRead(ownerId,historyPath(item.kind,item.targetTraktId),{...query,page:String(page),limit:'100'});
  const count=Number(response.headers.get('X-Pagination-Item-Count')),pageCount=Number(response.headers.get('X-Pagination-Page-Count'));
  if(!Array.isArray(response.data)||!response.headers.has('X-Pagination-Item-Count')||!Number.isSafeInteger(count)||count<0||!Number.isSafeInteger(pageCount)||pageCount<0||pageCount>500||Number(response.headers.get('X-Pagination-Page'))!==page||(total!==null&&total!==count))throw new Error('REMOTE_CHECK_FAILED');
  total=count;pages=Math.max(1,pageCount);
  if(onPage)await onPage();
  for(const value of response.data){
   const row=object(value);seen.add(id(row.id));
   if(matchRow(row,value))return value;
  }
 }
 if(seen.size!==total)throw new Error('REMOTE_CHECK_FAILED');
 return null;
}
function matchesTargetRow(row:Record<string,unknown>,item:{kind:string;targetTraktId:string}){
 const ids=object(object(item.kind==='movie'?row.movie:row.episode).ids);
 return row.type===item.kind&&String(ids.trakt)===item.targetTraktId;
}
/**
 * Verifies a confirmed manual history event ID still exists remotely for its specific work,
 * allowing incremental sync to validate backdated manual entries outside the recent window.
 */
export async function verifyRemoteHistoryEventId(ownerId:string,item:{kind:string;targetTraktId:string;watchedAt:Date;localWatchedAt?:Date|null;remoteEventId:string}){
 try{
  const targetLocal=item.localWatchedAt??item.watchedAt;
  const found=await findInItemHistory(
   ownerId,
   {...item,watchedAt:targetLocal},
   row=>id(row.id)===item.remoteEventId&&matchesTargetRow(row,item)&&typeof row.watched_at==='string'&&new Date(row.watched_at).getTime()===targetLocal.getTime()&&minuteIso(row.watched_at)===minuteIso(item.watchedAt.toISOString()),
  );
  return !!found;
 }catch(error){
  if(error instanceof Error&&error.message==='REMOTE_CHECK_FAILED')return false;
  throw error;
 }
}
async function remoteMatch(
 ownerId:string,
 intent:ManualHistoryIntent,
 leases?:{getOwnerLease:()=>Date|null;setOwnerLease:(d:Date)=>void;getIntentLease:()=>Date|null;setIntentLease:(d:Date)=>void},
){
 const before=string(object((await ownerRead(ownerId,'/sync/last_activities')).data).all);
 if(!before)throw new Error('REMOTE_CHECK_FAILED');
 const found=await findInItemHistory(
  ownerId,
  intent,
  row=>matchesTargetRow(row,intent)&&typeof row.watched_at==='string'&&minuteIso(row.watched_at)===intent.watchedAt.toISOString(),
  leases?async()=>{
   const curOwner=leases.getOwnerLease(),curIntent=leases.getIntentLease();
   if(!curOwner||!curIntent)throw new Error('SYNC_BUSY');
   const now=new Date();
   const nextOwner=new Date(Math.max(Date.now()+LEASE+randomInt(1000,10000),curOwner.getTime()+1));
   const nextIntent=new Date(Math.max(Date.now()+LEASE+randomInt(1000,10000),curIntent.getTime()+1));
   await db.$transaction(async tx=>{
    const o=await tx.syncState.updateMany({where:{AND:[{ownerId},{leaseExpiresAt:curOwner},{leaseExpiresAt:{gt:now}}]},data:{leaseExpiresAt:nextOwner}});
    if(o.count===0)throw new Error('SYNC_BUSY');
    const i=await tx.manualHistoryIntent.updateMany({where:{AND:[{id:intent.id},{leaseExpiresAt:curIntent},{leaseExpiresAt:{gt:now}}]},data:{leaseExpiresAt:nextIntent}});
    if(i.count===0)throw new Error('SYNC_BUSY');
   });
   leases.setOwnerLease(nextOwner);
   leases.setIntentLease(nextIntent);
  }:undefined,
 );
 if(found)return found;
 const after=string(object((await ownerRead(ownerId,'/sync/last_activities')).data).all);
 if(before!==after)throw new Error('REMOTE_CHECK_FAILED');
 return null;
}
async function commitRemote(intent:ManualHistoryIntent,value:unknown,lease:Date|null){
 const row=normalizeHistory(value);
 if(row.event.episodeId!==null&&intent.kind==='movie')throw new Error('REMOTE_CHECK_FAILED');
 await withOwnerLease(intent.ownerId,lease,async tx=>{
  await tx.media.upsert({where:{id:row.media.id},create:row.media,update:{}});
  if(row.episode)await tx.episode.upsert({where:{id:row.episode.id},create:row.episode,update:{...row.episode,runtime:row.episode.runtime??undefined,title:row.episode.title??undefined}});
  await tx.watchEvent.upsert({where:{id:row.event.id},create:{...row.event,ownerId:intent.ownerId},update:row.event});
  await tx.manualHistoryIntent.update({where:{id:intent.id},data:{status:'confirmed',remoteEventId:row.event.id,confirmedAt:new Date(),errorCode:intent.sentAt?null:'ALREADY_EXISTS',leaseExpiresAt:null}});
  // Preserve lastReconciledAt; clear stale pagination checkpoints and schedule an incremental check.
  await tx.syncState.update({where:{ownerId:intent.ownerId},data:{lastCheckedAt:null,runId:null,completedPage:0,completedCount:0,expectedCount:null,mode:'recent',errorCode:null,status:'pending',dataVersion:{increment:1}}});
 });
}
// The only business POST. There is no caller-controlled URL, method, collection or arbitrary payload.
async function sendOne(intent:ManualHistoryIntent,token:string){
 const item={ids:{trakt:Number(numericId(intent.targetTraktId))},watched_at:intent.watchedAt.toISOString()};
 const payload=intent.kind==='movie'?{movies:[item]}:intent.kind==='episode'?{episodes:[item]}:null;
 if(!payload)throw new Error('INVALID_INPUT');
 return fetch('https://api.trakt.tv/sync/history',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json','User-Agent':traktUserAgent(),'trakt-api-key':process.env.TRAKT_CLIENT_ID||'','trakt-api-version':'2',Authorization:`Bearer ${token}`},body:JSON.stringify(payload),redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000)});
}
export async function confirmManual(ownerId:string,intentId:string,allowSend:boolean){
 if(await db.historyDateEdit.findFirst({where:{activeOwnerKey:ownerId}}))throw new Error('SYNC_BUSY');
 let intent=await db.manualHistoryIntent.findFirst({where:{id:intentId,ownerId}});if(!intent)throw new Error('INVALID_INPUT');
 if(intent.status==='confirmed')return intentView(intent);
 if(intent.leaseExpiresAt&&intent.leaseExpiresAt.getTime()>Date.now()){
  if(intent.status==='retryable'&&!intent.sentAt&&intent.errorCode==='TRAKT_HTTP_429')return intentView(intent);
  return {...intentView(intent),inProgress:true};
 }
 const preLockUpdatedAt=intent.updatedAt.getTime();
 if(allowSend&&!intent.sentAt&&['draft','retryable'].includes(intent.status)&&preLockUpdatedAt<Date.now()-30*60000)throw new Error('DRAFT_EXPIRED');
 let ownerLease=await acquireOwnerLease(ownerId,LEASE);
 if(!ownerLease)throw new Error('SYNC_BUSY');
 let sent=!!intent.sentAt,intentLease:Date|null=null,retryDelay=0,initialStatus=intent.status;
 const leaseCtrl={
  getOwnerLease:()=>ownerLease,
  setOwnerLease:(d:Date)=>{ownerLease=d;},
  getIntentLease:()=>intentLease,
  setIntentLease:(d:Date)=>{intentLease=d;},
 };
 try{
  const newIntentLease=new Date(Date.now()+LEASE+randomInt(1000,10000));
  const acquired=await db.manualHistoryIntent.updateMany({where:{id:intentId,OR:[{leaseExpiresAt:null},{leaseExpiresAt:{lt:new Date()}}]},data:{leaseExpiresAt:newIntentLease}});
  if(!acquired.count){
   const current=await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}});
   if(current.status==='retryable'&&!current.sentAt&&current.errorCode==='TRAKT_HTTP_429')return intentView(current);
   return {...intentView(current),inProgress:true};
  }
  intentLease=newIntentLease;
  intent=await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}});
  initialStatus=intent.status;
  sent=!!intent.sentAt;
  if(['rejected','superseded'].includes(intent.status))return intentView(intent);
  const profile=object(object((await ownerRead(ownerId,'/users/settings')).data).user),owner=await db.owner.findUniqueOrThrow({where:{id:ownerId}});
  if((string(object(profile.ids).uuid)||string(profile.uuid))!==owner.traktUserId)throw new Error('ACCOUNT_NOT_ALLOWED');
  // Check the remote item even when a previous response was lost or a draft was opened twice.
  const found=await remoteMatch(ownerId,intent,leaseCtrl);
  if(found){await commitRemote(intent,found,ownerLease);return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));}
  if(sent||['sending','uncertain','checking'].includes(intent.status)){
   await withOwnerLease(ownerId,ownerLease,tx=>tx.manualHistoryIntent.update({where:{id:intentId},data:{status:'uncertain',errorCode:'AWAITING_REMOTE_CONFIRMATION'}}));
   return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));
  }
  if(!allowSend)return intentView(intent);
  if(process.env.DISABLE_MANUAL_WRITES==='true')throw new Error('WRITES_DISABLED');
  if(!['draft','retryable'].includes(intent.status))throw new Error('MANUAL_REJECTED');
  if(preLockUpdatedAt<Date.now()-30*60000)throw new Error('DRAFT_EXPIRED');
  const token=await accessToken(ownerId);
  await withOwnerLease(ownerId,ownerLease,tx=>tx.manualHistoryIntent.update({where:{id:intentId},data:{status:'sending',sentAt:new Date(),errorCode:null}}));sent=true;
  let response:Response;
  try{response=await sendOne(intent,token);}catch{throw new Error('WRITE_OUTCOME_UNKNOWN');}
  if(!response.ok){
   // Only explicit rejection responses can become retryable, and still require another user confirmation.
   if([400,401,403,404,420,429].includes(response.status)){
    const retryable=[401,403,429].includes(response.status);
    if(response.status===429)retryDelay=parseRetryAfter(response.headers.get('Retry-After'),60)*1000;
    await withOwnerLease(ownerId,ownerLease,tx=>tx.manualHistoryIntent.update({where:{id:intentId},data:{status:retryable?'retryable':'rejected',sentAt:null,errorCode:response.status===401?'REAUTHORIZE_REQUIRED':`TRAKT_HTTP_${response.status}`}}));
    return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));
   }
   throw new Error('WRITE_OUTCOME_UNKNOWN');
  }
  const body=object(parseTrakt(await response.text())),added=object(body.added),notFound=object(body.not_found);
  if((Array.isArray(notFound.movies)&&notFound.movies.length)||(Array.isArray(notFound.episodes)&&notFound.episodes.length)){
   await withOwnerLease(ownerId,ownerLease,tx=>tx.manualHistoryIntent.update({where:{id:intentId},data:{status:'rejected',sentAt:null,errorCode:'ITEM_NOT_FOUND'}}));
   return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));
  }
  if(added[intent.kind==='movie'?'movies':'episodes']!==1)throw new Error('WRITE_OUTCOME_UNKNOWN');
  // Acknowledgement alone is not enough for the local timeline: retrieve the actual event ID.
  intent=await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}});
  const confirmed=await remoteMatch(ownerId,intent,leaseCtrl);
  if(confirmed){await commitRemote(intent,confirmed,ownerLease);}else throw new Error('AWAITING_REMOTE_CONFIRMATION');
 }catch(error){
  if(error instanceof Error&&(error.message==='DRAFT_EXPIRED'||error.message==='WRITES_DISABLED'))throw error;
  if(error instanceof Error&&error.message==='SYNC_BUSY'){
   if(!sent)throw error;
   const current=await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}});
   // Report an uncertain result without mutating state owned by the next lease holder.
   if(current.status==='sending'||current.status==='checking'||current.status==='uncertain'){
    return {...intentView(current),status:'uncertain',errorCode:'SYNC_BUSY'};
   }
   return intentView(current);
  }
  const raw=error instanceof Error?error.message:'MANUAL_FAILED';
  if(sent&&raw!=='SYNC_BUSY'){try{const current=await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}});const found=await remoteMatch(ownerId,current,leaseCtrl);if(found){await commitRemote(current,found,ownerLease);return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));}}catch{}}
  const safe=/^[A-Z][A-Z0-9_]{2,60}$/.test(raw)?raw:'MANUAL_FAILED';
  if(!sent&&['rejected','superseded','confirmed'].includes(initialStatus)){
   return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));
  }
  const nextStatus=sent?'uncertain':(raw==='MANUAL_REJECTED'?'rejected':raw==='ACCOUNT_NOT_ALLOWED'&&initialStatus==='draft'?'draft':'retryable');
  try{
   await withOwnerLease(ownerId,ownerLease,tx=>tx.manualHistoryIntent.updateMany({where:{id:intentId,status:{notIn:['confirmed','rejected','superseded']}},data:{status:nextStatus,errorCode:safe}}));
  }catch(leaseError){
   if(leaseError instanceof Error&&leaseError.message==='SYNC_BUSY'){
    if(!sent)throw leaseError;
    const current=await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}});
    return {...intentView(current),status:'uncertain',errorCode:'SYNC_BUSY'};
   }
   throw leaseError;
  }
 }finally{
  if(intentLease)await db.manualHistoryIntent.updateMany({where:{id:intentId,leaseExpiresAt:intentLease},data:{leaseExpiresAt:retryDelay?new Date(Date.now()+retryDelay):null}});
  await releaseOwnerLease(ownerId,ownerLease);
 }
 return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));
}

/**
 * Safely hides an unresolved UI banner while strictly preserving duplicate-write protection whenever
 * a write request may have reached Trakt (sentAt !== null). Checks Trakt first so delayed commits resolve.
 */
export async function dismissUncertainManual(ownerId:string,intentId:string){
 const initial=await db.manualHistoryIntent.findFirst({where:{id:intentId,ownerId}});
 if(!initial)throw new Error('INVALID_INPUT');
 if(initial.status==='confirmed')return intentView(initial);
 const isRateCooldown=initial.status==='retryable'&&!initial.sentAt&&initial.errorCode==='TRAKT_HTTP_429';
 if(!isRateCooldown&&initial.leaseExpiresAt&&initial.leaseExpiresAt.getTime()>Date.now())return {...intentView(initial),inProgress:true};
 if(!isRateCooldown){
  try{
   const checked=await confirmManual(ownerId,intentId,false);
   if(checked.status==='confirmed'||checked.inProgress)return checked;
  }catch{}
 }
 const now=new Date();
 const unsentUpdated=await db.manualHistoryIntent.updateMany({
  where:{id:intentId,ownerId,sentAt:null,status:{in:['draft','retryable']},...(isRateCooldown?{}:{OR:[{leaseExpiresAt:null},{leaseExpiresAt:{lt:now}}]})},
  data:{status:'rejected',errorCode:'ABANDONED_BY_USER',leaseExpiresAt:null},
 });
 if(unsentUpdated.count>0)return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));
 const uncertainUpdated=await db.manualHistoryIntent.updateMany({
  where:{id:intentId,ownerId,status:{in:['sending','checking','uncertain']},OR:[{leaseExpiresAt:null},{leaseExpiresAt:{lt:now}}]},
  data:{status:'uncertain',errorCode:'UNCERTAIN_DISMISSED'},
 });
 if(uncertainUpdated.count>0)return intentView(await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intentId}}));
 return intentView(await db.manualHistoryIntent.findFirstOrThrow({where:{id:intentId,ownerId}}));
}
