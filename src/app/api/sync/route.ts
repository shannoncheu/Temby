import { after } from 'next/server';
import { db } from '@/lib/server/db';
import { boundedBody } from '@/lib/server/files';
import { apiFailure, requireSession, checkMutation, privateJson } from '@/lib/server/session';
import { SYNC_STATE_SELECT, activeDateEditSummary, beginManualSyncQueue, clearManualSyncQueue, executeManualSync, isOwnerSyncQueued, pendingManualKindForSync, serializeSyncState } from '@/lib/server/sync';
export const runtime='nodejs';
export async function GET(request:Request){try{
 const session=await requireSession(request);
 const sync=await db.syncState.findUnique({where:{ownerId:session.ownerId},select:{...SYNC_STATE_SELECT,leaseExpiresAt:true}});
 const [manualKind,editSummary]=await Promise.all([
  pendingManualKindForSync(db,session.ownerId,sync?.lastSuccessfulAt),
  activeDateEditSummary(db,session.ownerId),
 ]);
 const leaseActive=Boolean((sync?.leaseExpiresAt&&sync.leaseExpiresAt.getTime()>Date.now())||isOwnerSyncQueued(session.ownerId));
 return privateJson({sync:{...serializeSyncState(sync,manualKind),leaseActive,...editSummary}});
}catch(error){return apiFailure(error);}}
export async function POST(request:Request){try{
 const session=await requireSession(request);checkMutation(request,session);
 let mode:'latest'|'full'='latest';
 const len=request.headers.get('content-length');
 if(len!==null&&Number(len)>4096)throw new Error('FILE_TOO_LARGE');
 const raw=request.body!==null?(await boundedBody(request,4096)).toString('utf8'):'';
 if(raw.trim()){
  let parsed:unknown;
  try{parsed=JSON.parse(raw);}catch{return privateJson({error:'INVALID_INPUT'},400);}
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return privateJson({error:'INVALID_INPUT'},400);
  const requestedMode=(parsed as Record<string,unknown>).mode;
  if(requestedMode!==undefined){
   if(requestedMode!=='latest'&&requestedMode!=='full')return privateJson({error:'INVALID_INPUT'},400);
   mode=requestedMode;
  }
 }
 const editSummary=await activeDateEditSummary(db,session.ownerId);
 const state=await db.syncState.findUnique({where:{ownerId:session.ownerId},select:{...SYNC_STATE_SELECT,leaseExpiresAt:true}});
 const manualKind=await pendingManualKindForSync(db,session.ownerId,state?.lastSuccessfulAt);
 const leaseActive=Boolean((state?.leaseExpiresAt&&state.leaseExpiresAt.getTime()>Date.now())||isOwnerSyncQueued(session.ownerId));
 const snapshot={...serializeSyncState(state,manualKind),leaseActive,...editSummary};
 if(editSummary.dateEditStatus)return privateJson({error:editSummary.dateEditPaused?'DATE_EDIT_PAUSED':'DATE_EDIT_BUSY',sync:snapshot},409);
 if(leaseActive)return privateJson({busy:true,mode,sync:snapshot},202);
 if(state?.retryAt&&state.retryAt.getTime()>Date.now()){
  const rateLimited=state.errorCode==='RATE_LIMITED'||state.errorCode==='TRAKT_HTTP_429';
  if(rateLimited)return privateJson({error:'RATE_LIMITED',retryAt:state.retryAt.toISOString(),sync:snapshot},429);
  if(mode==='latest')return privateJson({error:'SYNC_RETRY_COOLDOWN',reason:state.errorCode||'REQUEST_FAILED',retryAt:state.retryAt.toISOString(),sync:snapshot},503);
 }
 const queueToken=beginManualSyncQueue(session.ownerId);
 if(!queueToken)return privateJson({busy:true,mode,sync:snapshot},202);
 try{
  after(()=>executeManualSync(session.ownerId,mode,queueToken));
 }catch(error){
  if(error instanceof Error&&/outside a request scope/i.test(error.message)){
   void executeManualSync(session.ownerId,mode,queueToken).catch(()=>{clearManualSyncQueue(session.ownerId,queueToken);});
  }else{
   clearManualSyncQueue(session.ownerId,queueToken);
   throw error;
  }
 }
 return privateJson({queued:true,mode,sync:snapshot},202);
}catch(error){return apiFailure(error);}}
