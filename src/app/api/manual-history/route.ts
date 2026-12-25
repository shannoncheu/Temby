import { after } from 'next/server';
import { db } from '@/lib/server/db';
import { requireSession,checkMutation,privateJson,apiFailure } from '@/lib/server/session';
import { boundedBody } from '@/lib/server/files';
import { prepareManual,confirmManual,dismissUncertainManual,intentView } from '@/lib/server/manual-history';
import { object } from '@/lib/server/history';
import { hydrateMetadata } from '@/lib/server/metadata';
import { executeManualSync } from '@/lib/server/sync';
export const runtime='nodejs';
export async function GET(request:Request){try{
 const session=await requireSession(request),id=new URL(request.url).searchParams.get('id');
 if(id){const row=await db.manualHistoryIntent.findFirst({where:{id,ownerId:session.ownerId}});if(!row)throw new Error('INVALID_INPUT');return privateJson({intent:intentView(row)});}
 const [rows,batchGroups]=await Promise.all([
  db.manualHistoryIntent.findMany({where:{ownerId:session.ownerId,status:{in:['sending','checking','uncertain','retryable']},OR:[{errorCode:null},{NOT:{errorCode:'UNCERTAIN_DISMISSED'}}]},orderBy:{createdAt:'desc'},take:10}),
  db.manualHistoryIntent.groupBy({by:['showTraktId'],where:{ownerId:session.ownerId,status:'batch_pending',showTraktId:{not:null}},_count:{_all:true}}),
 ]);
 const showIds=batchGroups.map(g=>g.showTraktId).filter((v):v is string=>!!v);
 const mediaRows=showIds.length?await db.media.findMany({where:{id:{in:showIds.map(s=>`show:${s}`)}},select:{id:true,chineseTitle:true,originalTitle:true}}):[];
 const mediaTitle=new Map(mediaRows.map(m=>[m.id.slice(5),m.chineseTitle||m.originalTitle]));
 const batchPendingShows=batchGroups.filter(g=>!!g.showTraktId).map(g=>({showId:g.showTraktId!,title:mediaTitle.get(g.showTraktId!)||`剧集 #${g.showTraktId}`,count:g._count._all}));
 return privateJson({pending:rows.map(intentView),batchPendingShows});
}catch(error){return apiFailure(error);}}
export async function POST(request:Request){try{
 const session=await requireSession(request);checkMutation(request,session);
 const body=object(JSON.parse((await boundedBody(request,16384)).toString('utf8')));
 if(body.action==='prepare')return privateJson({intent:await prepareManual(session.ownerId,body)});
 const uuidOk=typeof body.id==='string'&&/^[a-f0-9-]{36}$/.test(body.id);
 if((body.action==='confirm'||body.action==='check')&&uuidOk){
  if(body.action==='confirm'&&body.confirmed!==true)throw new Error('CONFIRMATION_REQUIRED');
  const intent=await confirmManual(session.ownerId,body.id as string,body.action==='confirm');
  if(intent.status==='confirmed'){
   after(async()=>{
    const res=await executeManualSync(session.ownerId,'latest');
    if(res.error&&res.error!=='RATE_LIMITED'&&res.error!=='REAUTHORIZE_REQUIRED'){
     await hydrateMetadata(session.ownerId).catch(()=>{});
    }
   });
  }
  return privateJson({intent});
 }
 if(body.action==='dismiss_uncertain'&&uuidOk){
  const intent=await dismissUncertainManual(session.ownerId,body.id as string);
  if(intent.status==='confirmed'){
   after(async()=>{
    const res=await executeManualSync(session.ownerId,'latest');
    if(res.error&&res.error!=='RATE_LIMITED'&&res.error!=='REAUTHORIZE_REQUIRED'){
     await hydrateMetadata(session.ownerId).catch(()=>{});
    }
   });
  }
  return privateJson({intent});
 }
 throw new Error('INVALID_INPUT');
}catch(error){
 const code=error instanceof Error?error.message:'';
 const known=['CONFIRMATION_REQUIRED','INVALID_TIME','INVALID_TIMEZONE','NONEXISTENT_LOCAL_TIME','AMBIGUOUS_LOCAL_TIME','FUTURE_TIME','EPISODE_REQUIRED','DRAFT_EXPIRED','RELEASE_DATE_UNAVAILABLE'];
 return known.includes(code)?privateJson({error:code},400):apiFailure(error);
}}
