import { randomUUID } from 'node:crypto';
import { reconcileBatchHistory } from './batch-history-state';
import { db } from './db';
import { ownerRead, TraktError } from './trakt';
import { normalizeHistory, object, string } from './history';
import { safeError } from './config';
import { hydrateMetadata } from './metadata';
import { verifyRemoteHistoryEventId } from './manual-history';
import { importShowHistory } from './season-history';
import { minuteIso } from '../manual-time';
import { acquireOwnerLease, makeLeaseToken, releaseOwnerLease, stillHoldsOwnerLease, withOwnerLease } from './lease';
const DAY=86400000;
export const MAX_PAGES_PER_RUN=100;
export const MAX_SYNC_RUN_MS=5*60*1000;
// Cover the worst-case bounded network retries and token refresh before a page heartbeat.
const SYNC_LEASE_MS=10*60*1000;
const queuedSyncOwners=((globalThis as unknown as {cinemaQueuedSyncOwners?:Map<string,{token:string;expiresAt:number}>}).cinemaQueuedSyncOwners??=new Map());
export function isOwnerSyncQueued(ownerId:string){
 const entry=queuedSyncOwners.get(ownerId);
 if(!entry)return false;
 if(entry.expiresAt<=Date.now()){queuedSyncOwners.delete(ownerId);return false;}
 return true;
}
export function beginManualSyncQueue(ownerId:string):string|null{
 if(isOwnerSyncQueued(ownerId))return null;
 const token=randomUUID();
 queuedSyncOwners.set(ownerId,{token,expiresAt:Date.now()+SYNC_LEASE_MS});
 return token;
}
export function clearManualSyncQueue(ownerId:string,token?:string){
 if(!token){queuedSyncOwners.delete(ownerId);return;}
 if(queuedSyncOwners.get(ownerId)?.token===token)queuedSyncOwners.delete(ownerId);
}
export async function executeManualSync(ownerId:string,mode:'latest'|'full'='latest',queueToken?:string){
 let ownedToken:string|null=null;
 if(queueToken){
  const cur=queuedSyncOwners.get(ownerId);
  if(!cur||cur.token===queueToken||cur.expiresAt<=Date.now()){
   queuedSyncOwners.set(ownerId,{token:queueToken,expiresAt:Date.now()+SYNC_LEASE_MS});
   ownedToken=queueToken;
  }
 }else{
  ownedToken=beginManualSyncQueue(ownerId);
 }
 let result:Awaited<ReturnType<typeof syncOwner>>;
 try{
  result=await syncOwner(ownerId,mode==='full');
  if(result.reconcileRequired)result=await syncOwner(ownerId);
 }finally{if(ownedToken)clearManualSyncQueue(ownerId,ownedToken);}
 if(!result.error&&!result.busy&&!result.deferred&&!result.paused){
  try{await hydrateMetadata(ownerId,12,mode==='full');}
  catch(error){console.warn(`[sync] ${new Date().toISOString()} metadata hydration failed: ${safeError(error)}`);}
 }
 return result;
}
function activityStamp(data:unknown){const v=object(data),mw=string(object(v.movies).watched_at),ew=string(object(v.episodes).watched_at),all=string(v.all);if(mw||ew)return `${all}|${mw}|${ew}`;return all||JSON.stringify(v);}
function historyPart(stamp:string|null|undefined){if(!stamp)return null;const idx=stamp.indexOf('|');return idx>=0?stamp.slice(idx+1):stamp;}
function isFullMode(mode:string|null|undefined){return mode==='full'||(!!mode&&mode.startsWith('full:'));}
function isVerifyingMode(mode:string|null|undefined){return mode==='full:verifying'||mode==='recent:verifying'||mode==='full:verifying:resumed'||mode==='recent:verifying:resumed';}
function toResumedMode(mode:string|null|undefined){return `${isFullMode(mode)?'full':'recent'}${isVerifyingMode(mode)?':verifying':''}:resumed`;}
export const SYNC_STATE_SELECT={status:true,mode:true,completedPage:true,completedCount:true,expectedCount:true,lastCheckedAt:true,lastSuccessfulAt:true,lastReconciledAt:true,errorCode:true,retryAt:true} as const;
export async function activeDateEditSummary(
 queryDb:{
  historyDateEdit:{findUnique:typeof db.historyDateEdit.findUnique};
  historyDateEditItem:{count:typeof db.historyDateEditItem.count};
 },
 ownerId:string,
):Promise<{dateEditPaused:boolean;dateEditStatus:'queued'|'running'|'paused'|null;dateEditCompleted:number;dateEditTotal:number}>{
 const edit=await queryDb.historyDateEdit.findUnique({where:{activeOwnerKey:ownerId},select:{id:true,status:true}});
 if(!edit||!['queued','running','paused'].includes(edit.status)){
  return {dateEditPaused:false,dateEditStatus:null,dateEditCompleted:0,dateEditTotal:0};
 }
 const [dateEditTotal,dateEditCompleted]=await Promise.all([
  queryDb.historyDateEditItem.count({where:{operationId:edit.id}}),
  queryDb.historyDateEditItem.count({where:{operationId:edit.id,status:'confirmed'}}),
 ]);
 return {
  dateEditPaused:edit.status==='paused',
  dateEditStatus:edit.status as 'queued'|'running'|'paused',
  dateEditCompleted,
  dateEditTotal,
 };
}
export async function pendingManualKindForSync(
 queryDb:{manualHistoryIntent:{findFirst:typeof db.manualHistoryIntent.findFirst}},
 ownerId:string,
 lastSuccessfulAt:Date|null|undefined,
):Promise<'movie'|'episode'|null>{
 const row=await queryDb.manualHistoryIntent.findFirst({
  where:{ownerId,status:'confirmed',...(lastSuccessfulAt?{confirmedAt:{gte:lastSuccessfulAt}}:{})},
  orderBy:{confirmedAt:'desc'},
  select:{kind:true},
 });
 return row?.kind==='episode'?'episode':row?.kind==='movie'?'movie':null;
}
export function serializeSyncState(
 sync:{status:string;mode:string|null;completedPage:number;completedCount:number;expectedCount:number|null;lastCheckedAt:Date|null;lastSuccessfulAt:Date|null;lastReconciledAt:Date|null;errorCode:string|null;retryAt:Date|null}|null,
 pendingManualKind:'movie'|'episode'|null=null,
){
 return {
  status:sync?.status||'pending',
  mode:sync?.mode??null,
  completedPage:sync?.completedPage??0,
  completedCount:sync?.completedCount||0,
  expectedCount:sync?.expectedCount??null,
  lastCheckedAt:sync?.lastCheckedAt?.toISOString()??null,
  lastSuccessfulAt:sync?.lastSuccessfulAt?.toISOString()??null,
  lastReconciledAt:sync?.lastReconciledAt?.toISOString()??null,
  errorCode:sync?.errorCode||null,
  retryAt:sync?.retryAt?.toISOString()??null,
  pendingManualKind,
 };
}
async function verifyEpisodeGroupInShow(
 ownerId:string,
 showTraktId:string,
 items:{intentId:string;targetTraktId:string;intentWatchedAt:Date;localWatchedAt:Date|null;remoteEventId:string;isDateEdit?:boolean}[],
 windowCutoff:Date|null,
):Promise<{verified:boolean;dateUpdates:{eventId:string;intentId:string;watchedAt:Date|null;watchedAtChanged:boolean;minuteChanged:boolean;isDateEdit?:boolean}[]}>{
 if(!/^\d+$/.test(showTraktId))return {verified:false,dateUpdates:[]};
 try{
  const expectedMediaId=`show:${showTraktId}`;
  let pages=1,total:number|null=null;
  const seen=new Set<string>();
  const remoteMap=new Map<string,{mediaId:string;episodeId:string|null;watchedAt:Date|null}>();
  const remaining=new Set(items.map(i=>i.remoteEventId));
  for(let page=1;page<=pages;page++){
   const r=await ownerRead(ownerId,`/sync/history/shows/${showTraktId}`,{page:String(page),limit:'100',extended:'full'});
   const count=Number(r.headers.get('X-Pagination-Item-Count')),pageCount=Number(r.headers.get('X-Pagination-Page-Count'));
   if(!Array.isArray(r.data)||!r.headers.has('X-Pagination-Item-Count')||!Number.isSafeInteger(count)||count<0||!Number.isSafeInteger(pageCount)||pageCount<0||pageCount>500||Number(r.headers.get('X-Pagination-Page'))!==page||(total!==null&&total!==count)){
    return {verified:false,dateUpdates:[]};
   }
   total=count;pages=Math.max(1,pageCount);
   for(const raw of r.data){
    const normalized=normalizeHistory(raw);
    if(seen.has(normalized.event.id))return {verified:false,dateUpdates:[]};
    seen.add(normalized.event.id);
    remoteMap.set(normalized.event.id,{mediaId:normalized.event.mediaId,episodeId:normalized.event.episodeId,watchedAt:normalized.event.watchedAt});
    remaining.delete(normalized.event.id);
   }
   if(remaining.size===0)break;
  }
  if(remaining.size>0&&seen.size!==(total??0))return {verified:false,dateUpdates:[]};
  const dateUpdates:{eventId:string;intentId:string;watchedAt:Date|null;watchedAtChanged:boolean;minuteChanged:boolean;isDateEdit?:boolean}[]=[];
  for(const item of items){
   const remote=remoteMap.get(item.remoteEventId);
   if(!remote||remote.mediaId!==expectedMediaId||remote.episodeId!==item.targetTraktId){
    return {verified:false,dateUpdates:[]};
   }
   const remoteMs=remote.watchedAt?.getTime()??null;
   const localMs=item.localWatchedAt?.getTime()??null;
   const remoteMin=remote.watchedAt?minuteIso(remote.watchedAt.toISOString()):null;
   const intentMin=minuteIso(item.intentWatchedAt.toISOString());
   if(item.isDateEdit&&remoteMin!==intentMin){
    return {verified:false,dateUpdates:[]};
   }
   if(remoteMs!==localMs||remoteMin!==intentMin){
    if(windowCutoff&&remote.watchedAt&&remote.watchedAt.getTime()>=windowCutoff.getTime()){
     // Moved into the recent sync window yet wasn't seen in the recent scan: escalate to safe full reconciliation.
     return {verified:false,dateUpdates:[]};
    }
    dateUpdates.push({eventId:item.remoteEventId,intentId:item.intentId,watchedAt:remote.watchedAt,watchedAtChanged:remoteMs!==localMs,minuteChanged:remoteMin!==intentMin,isDateEdit:item.isDateEdit});
   }
  }
  return {verified:true,dateUpdates};
 }catch{return {verified:false,dateUpdates:[]};}
}
export async function syncOwner(ownerId:string,forceFull=false,opts?:{maxPagesPerRun?:number;maxRunMs?:number}){
 if(await db.historyDateEdit.findFirst({where:{activeOwnerKey:ownerId}}))return {busy:true};
 let leaseToken=await acquireOwnerLease(ownerId,SYNC_LEASE_MS);
 if(!leaseToken)return {busy:true};
 let runId='';
 let prevCheckedMs=0;
 let prevFailures=0;
 try {
  let state=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  prevCheckedMs=state.lastCheckedAt?.getTime()??0;
  prevFailures=state.consecutiveFailures??0;
  if(!forceFull&&state.retryAt&&state.retryAt.getTime()>Date.now())return {deferred:true};
  const activity=activityStamp((await ownerRead(ownerId,'/sync/last_activities')).data);
  const checkedAt=new Date(Math.max(Date.now(),prevCheckedMs+1));
  const prevCapturedActivity=state.capturedActivity;
  const resume=!!state.runId&&state.capturedActivity===activity&&state.status!=='complete'&&(!forceFull||isFullMode(state.mode));
  if(!resume){
   const full=forceFull||!state.lastSuccessfulAt||!state.lastReconciledAt||Date.now()-state.lastReconciledAt.getTime()>DAY;
   if(!full&&state.status==='complete'&&state.capturedActivity===activity){
    await withOwnerLease(ownerId,leaseToken,async tx=>{
     await tx.syncState.update({where:{ownerId},data:{lastCheckedAt:checkedAt,...(state.errorCode||state.retryAt||prevFailures?{errorCode:null,retryAt:null,consecutiveFailures:0}:{})}});
     await reconcileBatchHistory(tx,ownerId);
    });
    prevCheckedMs=checkedAt.getTime();
    return {unchanged:true};
   }
   runId=randomUUID();
   const runSnapshotAt=new Date(Math.max(Date.now(),(state.lastSuccessfulAt?.getTime()??0)+1));
   const historyChanged=historyPart(prevCapturedActivity)!==historyPart(activity);
   state=await withOwnerLease(ownerId,leaseToken,tx=>tx.syncState.update({where:{ownerId},data:{status:'running',lastCheckedAt:checkedAt,runId,completedPage:0,completedCount:0,expectedCount:null,mode:full?'full':'recent',rangeStart:full?null:new Date(state.lastSuccessfulAt!.getTime()-7*DAY).toISOString().slice(0,10),snapshotAt:runSnapshotAt,lastActivityAt:historyChanged?runSnapshotAt:null,capturedActivity:activity,errorCode:null,retryAt:null}}));
   prevCheckedMs=checkedAt.getTime();
  }else{
   runId=state.runId!;
   state=await withOwnerLease(ownerId,leaseToken,tx=>tx.syncState.update({where:{ownerId},data:{status:'running',lastCheckedAt:checkedAt,errorCode:null,mode:toResumedMode(state.mode)}}));
   prevCheckedMs=checkedAt.getTime();
  }
  const full=isFullMode(state.mode);
  const verifying=isVerifyingMode(state.mode);
  const wasResumed=!!state.mode?.endsWith(':resumed');
  const maxPagesPerRun=Math.max(1,opts?.maxPagesPerRun??MAX_PAGES_PER_RUN);
  const maxRunMs=Math.max(0,opts?.maxRunMs??MAX_SYNC_RUN_MS);
  const runStartedAt=Date.now();
  let page=state.completedPage+1,total=state.expectedCount??0,pages=1,expectedPages:number|null=null,pagesFetched=0,newInWindow=0;
  // Skip fetching pages when all pages were already stored and only final verification failed.
  if(!verifying){
   // Each transaction commits one page. A crash resumes only if the activity stamp is unchanged.
   do {
    const query:Record<string,string>={page:String(page),limit:'100',extended:'full'};
    if(!full&&state.rangeStart)query.start_at=state.rangeStart;
    const response=await ownerRead(ownerId,'/sync/history',query);
    const current=Number(response.headers.get('X-Pagination-Page')),pageCount=Number(response.headers.get('X-Pagination-Page-Count')),itemCount=Number(response.headers.get('X-Pagination-Item-Count'));
    const limitHeader=response.headers.get('X-Pagination-Limit');
    const headerLimit=limitHeader!==null?Number(limitHeader):null;
    if(!Array.isArray(response.data)||!Number.isSafeInteger(itemCount)||itemCount<0||!response.headers.has('X-Pagination-Item-Count')||!Number.isSafeInteger(pageCount)||pageCount<0||current!==page)throw new Error('PAGINATION_INVALID');
    if(headerLimit!==null&&(!Number.isSafeInteger(headerLimit)||headerLimit<1||headerLimit>100||response.data.length>headerLimit))throw new Error('PAGINATION_INVALID');
    if(response.data.length>100)throw new Error('PAGINATION_INVALID');
    if(page>1&&state.expectedCount!==null&&state.expectedCount!==itemCount)throw new Error('HISTORY_CHANGED');
    if(expectedPages!==null&&expectedPages!==pageCount)throw new Error('HISTORY_CHANGED');
    total=itemCount;pages=Math.max(pageCount,1);expectedPages=pageCount;
    if(total===0){
     if(pageCount>1||response.data.length>0)throw new Error('PAGINATION_INVALID');
    }else{
     const rowCount=response.data.length;
     if(pageCount<1||pageCount>total||rowCount>total)throw new Error('PAGINATION_INVALID');
     if(!rowCount)throw new Error('PAGINATION_INCOMPLETE');
     if(headerLimit!==null&&Math.ceil(total/headerLimit)!==pageCount)throw new Error('PAGINATION_INVALID');
     if(page<pageCount){
      if(state.completedCount+rowCount>=total)throw new Error('PAGINATION_INVALID');
      if(page===1&&Math.ceil(total/rowCount)!==pageCount)throw new Error('PAGINATION_INVALID');
     }else{
      if(state.completedCount+rowCount>total)throw new Error('PAGINATION_INVALID');
      if(state.completedCount+rowCount<total)throw new Error('PAGINATION_INCOMPLETE');
     }
    }
    const rows=response.data.map(normalizeHistory);
    const nextLease=makeLeaseToken(SYNC_LEASE_MS,leaseToken.getTime());
    await db.$transaction(async tx=>{
     if(!(await stillHoldsOwnerLease(ownerId,leaseToken,tx)))throw new Error('SYNC_BUSY');
     const mediaMap=new Map<string,(typeof rows)[number]['media']>();
     const episodeMap=new Map<string,NonNullable<(typeof rows)[number]['episode']>>();
     const eventById=new Map<string,(typeof rows)[number]['event']>();
     for(const row of rows){
      if(!mediaMap.has(row.media.id))mediaMap.set(row.media.id,row.media);
      if(row.episode)episodeMap.set(row.episode.id,row.episode);
      eventById.set(row.event.id,row.event);
     }
     const [existingMediaIds,existingEpisodes,existingEvents]=await Promise.all([
      mediaMap.size?tx.media.findMany({where:{id:{in:[...mediaMap.keys()]}},select:{id:true}}).then(list=>new Set(list.map(r=>r.id))):Promise.resolve(new Set<string>()),
      episodeMap.size?tx.episode.findMany({where:{id:{in:[...episodeMap.keys()]}},select:{id:true,showId:true,season:true,number:true,title:true,runtime:true}}).then(list=>new Map(list.map(e=>[e.id,e]))):Promise.resolve(new Map<string,{id:string;showId:string;season:number;number:number;title:string|null;runtime:number|null}>()),
      eventById.size?tx.watchEvent.findMany({where:{id:{in:[...eventById.keys()]}},select:{id:true,ownerId:true,mediaId:true,episodeId:true,watchedAt:true,action:true}}).then(list=>new Map(list.map(e=>[e.id,e]))):Promise.resolve(new Map<string,{id:string;ownerId:string;mediaId:string;episodeId:string|null;watchedAt:Date|null;action:string}>()),
     ]);
     // History snapshots must not overwrite hydrated translations, artwork or current metadata.
     const newMedia=[...mediaMap.values()].filter(m=>!existingMediaIds.has(m.id));
     if(newMedia.length)await tx.media.createMany({data:newMedia});
     const newEpisodes:NonNullable<(typeof rows)[number]['episode']>[]=[];
     const changedEpisodes:NonNullable<(typeof rows)[number]['episode']>[]=[];
     let epArchiveMutated=false;
     for(const ep of episodeMap.values()){
      const ex=existingEpisodes.get(ep.id);
      if(!ex){newEpisodes.push(ep);epArchiveMutated=true;continue;}
      const archiveDiff=ex.showId!==ep.showId||ex.season!==ep.season||ex.number!==ep.number||(ep.runtime!=null&&ep.runtime!==ex.runtime);
      const titleDiff=ep.title!=null&&ep.title!==ex.title;
      if(archiveDiff)epArchiveMutated=true;
      if(archiveDiff||titleDiff){
       changedEpisodes.push(ep);
      }
     }
     if(newEpisodes.length)await tx.episode.createMany({data:newEpisodes});
     for(const ep of changedEpisodes){
      await tx.episode.update({where:{id:ep.id},data:{...ep,runtime:ep.runtime??undefined,title:ep.title??undefined}});
     }
     if(!full){
      for(const row of rows){
       const ex=existingEvents.get(row.event.id);
       if(!ex||ex.ownerId!==ownerId)newInWindow++;
      }
     }
     const newEvents:(typeof rows)[number]['event'][]=[];
     const unchangedEventIds:string[]=[];
     const changedEvents:(typeof rows)[number]['event'][]=[];
     let eventArchiveMutated=false;
     for(const ev of eventById.values()){
      const ex=existingEvents.get(ev.id);
      if(!ex){newEvents.push(ev);eventArchiveMutated=true;continue;}
      const prevMs=ex.watchedAt?.getTime()??null;
      const nextMs=ev.watchedAt?.getTime()??null;
      const archiveDiff=ex.mediaId!==ev.mediaId||ex.episodeId!==ev.episodeId||prevMs!==nextMs;
      if(archiveDiff)eventArchiveMutated=true;
      if(!archiveDiff&&ex.action===ev.action){
       unchangedEventIds.push(ev.id);
      }else{
       changedEvents.push(ev);
      }
     }
     if(newEvents.length){
      await tx.watchEvent.createMany({data:newEvents.map(ev=>({...ev,ownerId,seenRun:runId,...(state.snapshotAt?{importedAt:state.snapshotAt}:{})}))});
     }
     if(unchangedEventIds.length){
      await tx.watchEvent.updateMany({where:{id:{in:unchangedEventIds}},data:{seenRun:runId}});
     }
     for(const ev of changedEvents){
      await tx.watchEvent.update({where:{id:ev.id},data:{...ev,seenRun:runId}});
     }
     const pageMutated=newMedia.length>0||epArchiveMutated||eventArchiveMutated;
     const renewed=await tx.syncState.updateMany({where:{AND:[{ownerId},{leaseExpiresAt:leaseToken},{leaseExpiresAt:{gt:new Date()}}]},data:{completedPage:page,expectedCount:total,completedCount:{increment:rows.length},leaseExpiresAt:nextLease,...(pageMutated?{dataVersion:{increment:1}}:{})}});
     if(!renewed.count)throw new Error('SYNC_BUSY');
    },{timeout:30000,maxWait:10000});
    leaseToken=nextLease;
    state=await db.syncState.findUniqueOrThrow({where:{ownerId}});
    pagesFetched++;
    page++;
    if(page<=pages&&(pagesFetched>=maxPagesPerRun||Date.now()-runStartedAt>=maxRunMs)){
     const pausedCheckedAt=new Date(Math.max(Date.now(),prevCheckedMs+1));
     await withOwnerLease(ownerId,leaseToken,tx=>tx.syncState.update({where:{ownerId},data:{status:'pending',lastCheckedAt:pausedCheckedAt,errorCode:'SYNC_BATCH_LIMIT',retryAt:null}}));
     prevCheckedMs=pausedCheckedAt.getTime();
     return {paused:true,completedPage:page-1,total};
    }
   }while(page<=pages);
   await withOwnerLease(ownerId,leaseToken,tx=>tx.syncState.update({where:{ownerId},data:{mode:`${full?'full':'recent'}:verifying${wasResumed?':resumed':''}`}}));
  }
  const after=activityStamp((await ownerRead(ownerId,'/sync/last_activities')).data);
  if(after!==activity)throw new Error('HISTORY_CHANGED');
  const seen=await db.watchEvent.count({where:{ownerId,seenRun:runId}});
  if(seen!==total)throw new Error('PAGINATION_INCOMPLETE');
  if(full){
   await withOwnerLease(ownerId,leaseToken,async tx=>{
    const deleted=await tx.watchEvent.deleteMany({where:{ownerId,OR:[{seenRun:null},{seenRun:{not:runId}}]}});
    await tx.syncState.update({where:{ownerId},data:{lastReconciledAt:new Date(),...(deleted.count>0?{dataVersion:{increment:1}}:{})}});
   },{timeout:30000,maxWait:10000});
  }else{
   // Prefer targeted single-show import for pending batch backfills before deciding on a full account rescan.
   const batchShows=await db.manualHistoryIntent.findMany({
    where:{ownerId,status:'batch_pending',showTraktId:{not:null}},
    distinct:['showTraktId'],
    select:{showTraktId:true},
    take:5,
   });
   for(const {showTraktId} of batchShows){
    if(showTraktId){
     try{await importShowHistory(ownerId,showTraktId,AbortSignal.timeout(30_000),(state.lastSuccessfulAt?.getTime()??0)+1,leaseToken);}catch(err){if(err instanceof Error&&err.message==='SYNC_BUSY')throw err;}
    }
   }
   const check=await ownerRead(ownerId,'/sync/history',{limit:'1',page:'1'});
   const serverCount=Number(check.headers.get('X-Pagination-Item-Count'));
   if(!check.headers.has('X-Pagination-Item-Count')||!Number.isSafeInteger(serverCount))throw new Error('PAGINATION_INVALID');
   const countMismatch=serverCount!==await db.watchEvent.count({where:{ownerId}});
   const windowCutoff=state.rangeStart?new Date(Date.parse(`${state.rangeStart}T00:00:00.000Z`)+DAY):null;
   const deletedInWindow=windowCutoff?await db.watchEvent.count({where:{ownerId,watchedAt:{gte:windowCutoff},OR:[{seenRun:null},{seenRun:{not:runId}}]}}):0;
   // Evaluate across the entire run (including resumed attempts) so crashed deltas still detect off-window balanced swaps.
   const newInRun=state.snapshotAt?await db.watchEvent.count({where:{ownerId,importedAt:{gte:state.snapshotAt}}}):newInWindow;
   const offWindowSuspicious=!!state.lastActivityAt&&newInRun===0;
   let explainedByManual=false;
   if(!countMismatch&&deletedInWindow===0&&offWindowSuspicious&&state.lastSuccessfulAt){
    const [confirmedManuals,confirmedDateEdits]=await Promise.all([
     db.manualHistoryIntent.findMany({
      where:{ownerId,status:'confirmed',remoteEventId:{not:null},confirmedAt:{gte:state.lastSuccessfulAt}},
      select:{id:true,kind:true,targetTraktId:true,showTraktId:true,season:true,episode:true,watchedAt:true,remoteEventId:true},
     }),
     db.historyDateEditItem.findMany({
      where:{status:'confirmed',newEventId:{not:null},operation:{ownerId,status:'confirmed',updatedAt:{gte:state.lastSuccessfulAt}}},
      select:{id:true,mediaId:true,episodeId:true,targetId:true,oldEventId:true,newEventId:true,newWatchedAt:true},
     }),
    ]);
    if(confirmedManuals.length>0||confirmedDateEdits.length>0){
     let allVerified=true,usedRemoteLookup=false;
     const unSeenShowGroups=new Map<string,{intentId:string;targetTraktId:string;intentWatchedAt:Date;localWatchedAt:Date|null;remoteEventId:string;isDateEdit?:boolean}[]>();
     const unSeenSingles:{kind:string;targetTraktId:string;watchedAt:Date;localWatchedAt:Date|null;remoteEventId:string}[]=[];
     const pendingDateUpdates:{eventId:string;intentId:string;watchedAt:Date|null;watchedAtChanged:boolean;minuteChanged:boolean;isDateEdit?:boolean}[]=[];
     for(const manual of confirmedManuals){
      const event=await db.watchEvent.findFirst({where:{id:manual.remoteEventId!,ownerId},select:{id:true,mediaId:true,episodeId:true,watchedAt:true,seenRun:true,episode:{select:{season:true,number:true}}}});
      if(!event){allVerified=false;break;}
      if(manual.kind==='episode'){
       const expectedMediaId=manual.showTraktId?`show:${manual.showTraktId}`:null;
       const exactMatch=event.episodeId===manual.targetTraktId&&(!expectedMediaId||event.mediaId===expectedMediaId);
       const slotMatch=expectedMediaId!==null&&event.mediaId===expectedMediaId&&manual.season!==null&&manual.episode!==null&&event.episode?.season===manual.season&&event.episode?.number===manual.episode;
       if(!exactMatch&&!slotMatch){allVerified=false;break;}
      }
      if(event.seenRun===runId){
       const eventMin=event.watchedAt?minuteIso(event.watchedAt.toISOString()):null;
       if(eventMin!==minuteIso(manual.watchedAt.toISOString())){
        await withOwnerLease(ownerId,leaseToken,tx=>tx.manualHistoryIntent.updateMany({where:{id:manual.id,ownerId,status:'confirmed'},data:{status:'superseded',errorCode:'DATE_CHANGED'}}));
       }
       continue;
      }
      if(manual.kind==='episode'&&manual.showTraktId){
       const list=unSeenShowGroups.get(manual.showTraktId)??[];
       list.push({intentId:manual.id,targetTraktId:event.episodeId??manual.targetTraktId,intentWatchedAt:manual.watchedAt,localWatchedAt:event.watchedAt,remoteEventId:manual.remoteEventId!});
       unSeenShowGroups.set(manual.showTraktId,list);
      }else{
       unSeenSingles.push({kind:manual.kind,targetTraktId:manual.targetTraktId,watchedAt:manual.watchedAt,localWatchedAt:event.watchedAt,remoteEventId:manual.remoteEventId!});
      }
     }
     if(allVerified){
      for(const editItem of confirmedDateEdits){
       const staleOld=editItem.oldEventId!==editItem.newEventId?await db.watchEvent.findFirst({where:{id:editItem.oldEventId,ownerId},select:{id:true}}):null;
       if(staleOld){allVerified=false;break;}
       const event=await db.watchEvent.findFirst({where:{id:editItem.newEventId!,ownerId},select:{id:true,mediaId:true,episodeId:true,watchedAt:true,seenRun:true}});
       if(!event||event.mediaId!==editItem.mediaId||event.episodeId!==editItem.episodeId||!event.watchedAt||minuteIso(event.watchedAt.toISOString())!==minuteIso(editItem.newWatchedAt.toISOString())){
        allVerified=false;break;
       }
       if(event.seenRun===runId)continue;
       if(editItem.episodeId&&editItem.mediaId.startsWith('show:')){
        const showId=editItem.mediaId.slice(5);
        const list=unSeenShowGroups.get(showId)??[];
        list.push({intentId:editItem.id,targetTraktId:editItem.episodeId,intentWatchedAt:editItem.newWatchedAt,localWatchedAt:event.watchedAt,remoteEventId:editItem.newEventId!,isDateEdit:true});
        unSeenShowGroups.set(showId,list);
       }else{
        unSeenSingles.push({kind:'movie',targetTraktId:editItem.targetId,watchedAt:editItem.newWatchedAt,localWatchedAt:event.watchedAt,remoteEventId:editItem.newEventId!});
       }
      }
     }
     if(allVerified){
      for(const [showId,group] of unSeenShowGroups){
       usedRemoteLookup=true;
       const verified=await verifyEpisodeGroupInShow(ownerId,showId,group,windowCutoff);
       if(!verified.verified){allVerified=false;break;}
       pendingDateUpdates.push(...verified.dateUpdates);
      }
     }
     if(allVerified){
      for(const single of unSeenSingles){
       usedRemoteLookup=true;
       if(!await verifyRemoteHistoryEventId(ownerId,single)){allVerified=false;break;}
      }
     }
     if(allVerified&&usedRemoteLookup){
      const afterManualCheck=activityStamp((await ownerRead(ownerId,'/sync/last_activities')).data);
      if(afterManualCheck!==activity)throw new Error('HISTORY_CHANGED');
     }
     if(allVerified&&pendingDateUpdates.length>0){
      await withOwnerLease(ownerId,leaseToken,async tx=>{
       let eventUpdated=false;
       for(const u of pendingDateUpdates){
        if(u.watchedAtChanged){
         const res=await tx.watchEvent.updateMany({where:{id:u.eventId,ownerId},data:{watchedAt:u.watchedAt}});
         if(res.count>0)eventUpdated=true;
        }
        if(u.minuteChanged&&!u.isDateEdit){
         await tx.manualHistoryIntent.updateMany({where:{id:u.intentId,ownerId,status:'confirmed'},data:{status:'superseded',errorCode:'DATE_CHANGED'}});
        }
       }
       if(eventUpdated){
        await tx.syncState.update({where:{ownerId},data:{dataVersion:{increment:1}}});
       }
      });
     }
     explainedByManual=allVerified;
    }
   }
   if(countMismatch||deletedInWindow>0||(offWindowSuspicious&&!explainedByManual)){
    // Force a full reconciliation on the next tick; lease stays held until finally so overlapping callers cannot enter early.
    await withOwnerLease(ownerId,leaseToken,tx=>tx.syncState.update({where:{ownerId},data:{status:'pending',runId:null,lastReconciledAt:null,mode:'full',completedPage:0,completedCount:0,expectedCount:null,retryAt:null}}));
    return {reconcileRequired:true};
   }
  }
  await withOwnerLease(ownerId,leaseToken,async tx=>{
   await reconcileBatchHistory(tx,ownerId);
   const [confirmedAgg,editAgg]=await Promise.all([
    tx.manualHistoryIntent.aggregate({where:{ownerId,status:'confirmed'},_max:{confirmedAt:true}}),
    tx.historyDateEdit.aggregate({where:{ownerId,status:'confirmed'},_max:{updatedAt:true}}),
   ]);
   const maxConfirmedAt=confirmedAgg._max.confirmedAt?.getTime()??0;
   const maxEditUpdatedAt=editAgg._max.updatedAt?.getTime()??0;
   await tx.syncState.update({where:{ownerId},data:{status:'complete',mode:full?'full':'recent',runId:null,lastSuccessfulAt:new Date(Math.max(Date.now(),state.snapshotAt?.getTime()??0,(state.lastSuccessfulAt?.getTime()??0)+1,maxConfirmedAt?maxConfirmedAt+1:0,maxEditUpdatedAt?maxEditUpdatedAt+1:0)),errorCode:null,retryAt:null,consecutiveFailures:0}});
  });
  return {complete:true,total};
 }catch(error){
  const code=safeError(error);
  if(code==='SYNC_BUSY')return {busy:true};
  const nextFailures=prevFailures+1;
  let retry:number;
  if(error instanceof TraktError&&error.status===429){
   const rawRetry=Number.isFinite(error.retryAfter)?error.retryAfter:60;
   retry=Math.min(86400,Math.max(60,Math.ceil(rawRetry)));
  }else if(code==='HISTORY_CHANGED'){
   retry=Math.min(600,60*2**Math.min(nextFailures-1,3));
  }else{
   retry=Math.min(3600,60*2**Math.min(nextFailures-1,6));
  }
  try{
   await withOwnerLease(ownerId,leaseToken,tx=>tx.syncState.update({where:{ownerId},data:{status:'failed',lastCheckedAt:new Date(Math.max(Date.now(),prevCheckedMs+1)),errorCode:code,consecutiveFailures:nextFailures,retryAt:new Date(Date.now()+retry*1000),...(['HISTORY_CHANGED','PAGINATION_INCOMPLETE','PAGINATION_INVALID'].includes(code)?{runId:null}:{})}}));
  }catch(leaseError){
   if(leaseError instanceof Error&&leaseError.message==='SYNC_BUSY')return {busy:true};
   throw leaseError;
  }
  return {error:code};
 }finally{await releaseOwnerLease(ownerId,leaseToken);}
}
