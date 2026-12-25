import { stat } from 'node:fs/promises';
import { authReady, safeError, sqliteFilePath } from './config';
import { db } from './db';
import { syncOwner } from './sync';
import { hydrateMetadata } from './metadata';
import { dailyBackup } from './backup';
import { drainDateEdit } from './history-date-edit';
import { cleanupArtwork } from './artwork-cleanup';
const state=globalThis as unknown as {cinemaWorker?:ReturnType<typeof setInterval>};
let active=false,lastArtworkCleanup=0,lastWalCheck=0,backupFailures=0,backupRetryAt=0,artworkRetryAt=0,walRetryAt=0;
const WAL_THRESHOLD_BYTES=2*1024*1024;
const WAL_TRUNCATE_BYTES=8*1024*1024;
const isArchiveMode=()=>process.env.SOURCE_ARCHIVE_MODE==='true';
// Log only stable error codes and timestamps: never credentials, response bodies or watch history.
function report(step:string,error:unknown){console.error(`[worker] ${new Date().toISOString()} ${step} failed: ${safeError(error)}${error instanceof Error&&safeError(error)==='REQUEST_FAILED'?` (${error.name})`:''}`);}

/** Checkpoints SQLite WAL cleanly, reserving blocking TRUNCATE for forced/oversize maintenance. */
export async function maybeCheckpointWal(force=false){
 const dbPath=sqliteFilePath();
 if(!dbPath)return;
 const walPath=dbPath+'-wal';
 const info=await stat(walPath).catch(()=>null);
 if(!info||(!force&&info.size<WAL_THRESHOLD_BYTES))return;
 const busy=await db.syncState.findFirst({where:{leaseExpiresAt:{gt:new Date()}},select:{ownerId:true}});
 if(busy)return;
 const mode=force||info.size>=WAL_TRUNCATE_BYTES?'TRUNCATE':'PASSIVE';
 await db.$queryRawUnsafe(`PRAGMA wal_checkpoint(${mode})`);
}

/**
 * Runs one background maintenance cycle: Trakt sync runs only when auth config is ready,
 * while daily backup and local housekeeping run independently whenever local data exists.
 */
export async function runWorkerTick(){
 if(active||isArchiveMode())return;active=true;
 try{
  if(authReady()){
   let owners:{id:string}[]=[];
   try{owners=await db.owner.findMany({where:{encryptedAccessToken:{not:null}},select:{id:true}});}catch(error){report('owner lookup',error);}
   for(const owner of owners){
    try{
     const edit=await db.historyDateEdit.findUnique({where:{activeOwnerKey:owner.id},select:{status:true}});
     if(edit){if(edit.status==='queued'||edit.status==='running'){const drained=await drainDateEdit(owner.id);if(!drained.completed)continue;}else{continue;}}
     const sync=await db.syncState.findUnique({where:{ownerId:owner.id}});
     const retryDue=!sync?.retryAt||sync.retryAt.getTime()<=Date.now();
     if(!sync?.lastCheckedAt||Date.now()-sync.lastCheckedAt.getTime()>15*60*1000||sync.status==='pending'||(sync.status==='failed'&&retryDue)){
      const result=await syncOwner(owner.id);
      if(result.error)console.warn(`[worker] ${new Date().toISOString()} sync: ${result.error}`);
      if(!result.error&&!result.busy&&!result.deferred&&!result.paused)await hydrateMetadata(owner.id);
     }
    }catch(error){report('sync',error);}
   }
  }
  let backedUp=false;
  if(Date.now()>=backupRetryAt){
   try{
    if((await db.owner.count({take:1}))>0){backedUp=await dailyBackup();}
    backupFailures=0;
    backupRetryAt=0;
   }catch(error){
    backupFailures++;
    const delayMs=Math.min(60,5*2**Math.min(backupFailures-1,4))*60*1000;
    backupRetryAt=Date.now()+delayMs;
    report('backup',error);
   }
  }
  if(Date.now()>=artworkRetryAt&&Date.now()-lastArtworkCleanup>86400000){
   try{
    const r=await cleanupArtwork();
    lastArtworkCleanup=Date.now();
    artworkRetryAt=0;
    if(r.mediaRemoved||r.episodesRemoved||r.intentsRemoved||r.dateEditsRemoved||r.filesRemoved)console.log(`[worker] ${new Date().toISOString()} artwork cleanup: ${r.mediaRemoved} media, ${r.episodesRemoved} episodes, ${r.intentsRemoved} intents, ${r.dateEditsRemoved} date edits, ${r.filesRemoved} files`);
   }catch(error){
    artworkRetryAt=Date.now()+10*60*1000;
    report('artwork cleanup',error);
   }
  }
  try{await db.session.deleteMany({where:{expiresAt:{lt:new Date()}}});await db.oAuthAttempt.deleteMany({where:{expiresAt:{lt:new Date()}}});}catch(error){report('session cleanup',error);}
  if(Date.now()>=walRetryAt&&(backedUp||Date.now()-lastWalCheck>3600000)){
   try{
    await maybeCheckpointWal(backedUp);
    lastWalCheck=Date.now();
    walRetryAt=0;
   }catch(error){
    walRetryAt=Date.now()+10*60*1000;
    report('wal checkpoint',error);
   }
  }
 }finally{active=false;}
}

export function startWorker(){
 if(state.cinemaWorker||process.env.DISABLE_BACKGROUND_WORKER==='true'||isArchiveMode())return;
 state.cinemaWorker=setInterval(()=>void runWorkerTick(),60000);state.cinemaWorker.unref();void runWorkerTick();
}
