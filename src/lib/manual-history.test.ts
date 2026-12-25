import { before,after,test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,readFileSync,readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { watchedUtc,minuteIso } from './manual-time';
const root=mkdtempSync(join(tmpdir(),'cinema-manual-test-'));
process.env.DATABASE_URL='file:'+join(root,'cinema.db');process.env.APP_URL='https://manual.test';process.env.TOKEN_ENCRYPTION_KEY=randomBytes(32).toString('hex');process.env.TRAKT_ALLOWED_USERNAME='fixture-owner';process.env.TRAKT_CLIENT_ID='fixture-client';
let db:typeof import('./server/db').db,ownerId:string;
const oldFetch=globalThis.fetch;
let remote:Record<string,unknown>[]=[],posts=0,mode='ok',lastPayload:Record<string,unknown>={};
const movie={title:'Fixture Cinema',released:'2024-04-16',year:2024,runtime:110,ids:{trakt:25},images:{poster:[]}},show={title:'Fixture Series',year:2020,ids:{trakt:26},images:{poster:[]}},ep={title:'Fixture Episode',first_aired:'2020-04-17T12:42:37Z',season:2,number:3,runtime:45,ids:{trakt:999}};
function mock(){globalThis.fetch=async(input,options)=>{
 const url=new URL(String(input)),path=url.pathname;
 if(options?.method==='POST'){
  assert.equal(url.href,'https://api.trakt.tv/sync/history');posts++;lastPayload=JSON.parse(String(options.body));
  assert.ok(!('shows' in lastPayload)&&!('seasons' in lastPayload));
  if(mode==='reject')return new Response(null,{status:403});
  if(mode==='rate')return new Response(null,{status:429,headers:{'Retry-After':'120'}});
  const isMovie='movies' in lastPayload,list=(lastPayload.movies||lastPayload.episodes) as {ids:{trakt:number};watched_at:string}[],row=list[0];assert.equal(list.length,1);
  if(mode!=='timeout-absent'&&mode!=='server-error')remote.push({id:String(9000+posts),watched_at:row.watched_at,type:isMovie?'movie':'episode',...(isMovie?{movie}:{show,episode:ep})});
  if(mode==='timeout-added'||mode==='timeout-absent')throw new Error('simulated timeout');
  if(mode==='server-error')return new Response(null,{status:503});
  return Response.json({added:{movies:isMovie?1:0,episodes:isMovie?0:1},not_found:{movies:[],episodes:[]}});
 }
 assert.equal(options?.method,'GET');
 if(path==='/users/settings')return Response.json({user:{username:'fixture-owner',ids:{uuid:mode==='wrong-owner'?'other-uuid':'fixture-uuid'}}});
 if(path==='/sync/last_activities')return Response.json({all:'fixture-stable-activity'});
 if(path.startsWith('/sync/history/')){
  if(mode==='lookup-error')return new Response(null,{status:403});
  const movieFilter=path.includes('/movies/'),target=path.split('/').at(-1);
  const list=remote.filter(r=>r.type===(movieFilter?'movie':'episode')&&String(((r[movieFilter?'movie':'episode'] as {ids:{trakt:number}}).ids.trakt))===target);
  const page=Number(url.searchParams.get('page')||1),limit=1;
  return Response.json(list.slice((page-1)*limit,page*limit),{headers:{'X-Pagination-Page':String(page),'X-Pagination-Page-Count':String(Math.ceil(list.length/limit)),'X-Pagination-Item-Count':String(list.length)}});
 }
 if(path==='/movies/25')return Response.json(movie);
 if(path==='/shows/26')return Response.json(show);
 if(path==='/shows/26/seasons/2/episodes/3')return Response.json(ep);
 throw new Error('Unexpected fixture path '+path);
};}
before(async()=>{const sql=new DatabaseSync(join(root,'cinema.db'));for(const dir of readdirSync(join(process.cwd(),'prisma/migrations')).sort()){if(dir==='migration_lock.toml')continue;sql.exec(readFileSync(join(process.cwd(),'prisma/migrations',dir,'migration.sql'),'utf8'));}sql.close();db=(await import('./server/db')).db;const {encrypt}=await import('./server/crypto');const owner=await db.owner.create({data:{traktUserId:'fixture-uuid',username:'fixture-owner',encryptedAccessToken:encrypt('test-access'),encryptedRefreshToken:encrypt('test-refresh'),tokenExpiresAt:new Date(Date.now()+86400000)}});ownerId=owner.id;mock();});
after(async()=>{globalThis.fetch=oldFetch;await db.$disconnect();});
async function draft(time:string,series=false){return (await import('./server/manual-history')).prepareManual(ownerId,{kind:series?'show':'movie',id:series?'26':'25',...(series?{season:2,episode:3}:{}),localTime:time,timezone:'Asia/Shanghai'});}
test('local times convert across year boundaries and ambiguous or missing DST times are rejected',()=>{
 assert.equal(watchedUtc('2026-01-01T00:05','Asia/Shanghai',Date.UTC(2026,1,1)),'2025-12-31T16:05:00.000Z');
 assert.throws(()=>watchedUtc('2026-11-01T01:30','America/Los_Angeles',Date.UTC(2027,0,1)),/AMBIGUOUS/);
 assert.throws(()=>watchedUtc('2026-03-08T02:30','America/Los_Angeles',Date.UTC(2027,0,1)),/NONEXISTENT/);
 assert.throws(()=>watchedUtc('2026-02-30T10:00','UTC'),/INVALID/);assert.throws(()=>watchedUtc('2099-01-01T00:00','UTC'),/FUTURE/);
 assert.equal(minuteIso('2026-01-01T01:02:59Z'),'2026-01-01T01:02:00.000Z');
});
test('preparation is read-only, idempotent, and a whole show without season/episode is rejected',async()=>{
 const a=await draft('2026-01-01T20:00'),b=await draft('2026-01-01T20:00');assert.equal(a.id,b.id);assert.equal(posts,0);assert.equal(await db.watchEvent.count(),0);
 await assert.rejects((await import('./server/manual-history')).prepareManual(ownerId,{kind:'show',id:'26',localTime:'2026-01-01T20:00',timezone:'Asia/Shanghai'}),/EPISODE_REQUIRED/);
});
test('only explicit confirmation can POST; confirmed movie imports actual event and cannot repeat',async()=>{
 const {confirmManual}=await import('./server/manual-history'),intent=await draft('2026-01-01T20:00');
 await confirmManual(ownerId,intent.id,false);assert.equal(posts,0);
 const done=await confirmManual(ownerId,intent.id,true);assert.equal(done.status,'confirmed');assert.equal(posts,1);assert.equal(await db.watchEvent.count(),1);
 await confirmManual(ownerId,intent.id,true);assert.equal(posts,1);assert.equal((lastPayload.movies as {ids:{trakt:number}}[])[0].ids.trakt,25);
});
test('remote matching checks all pages and minute-normalized duplicates do not POST',async()=>{
 remote.push({id:'99001',watched_at:'2026-01-02T12:00:45Z',type:'movie',movie});
 const intent=await draft('2026-01-02T20:00'),before=posts;
 const result=await (await import('./server/manual-history')).confirmManual(ownerId,intent.id,true);assert.equal(result.status,'confirmed');assert.equal(result.errorCode,'ALREADY_EXISTS');assert.equal(posts,before);
});
test('episodes submit a single episode ID and never a series or season payload',async()=>{
 const intent=await draft('2026-01-03T20:00',true),before=posts;const result=await (await import('./server/manual-history')).confirmManual(ownerId,intent.id,true);
 assert.equal(result.status,'confirmed');assert.equal(posts,before+1);assert.deepEqual((lastPayload.episodes as {ids:unknown}[])[0].ids,{trakt:999});assert.ok(!lastPayload.movies&&!lastPayload.shows&&!lastPayload.seasons);
 const event=await db.watchEvent.findFirstOrThrow({where:{episodeId:'999'}});assert.equal(event.mediaId,'show:26');
});
test('a timed out POST that committed is resolved by GET without retransmission',async()=>{
 mode='timeout-added';const intent=await draft('2026-01-04T20:00'),before=posts;const result=await (await import('./server/manual-history')).confirmManual(ownerId,intent.id,true);assert.equal(result.status,'confirmed');assert.equal(posts,before+1);mode='ok';
});
test('an ambiguous timeout with no visible event remains pending even across new confirmations',async()=>{
 mode='timeout-absent';const intent=await draft('2026-01-05T20:00'),before=posts;const service=await import('./server/manual-history');let result=await service.confirmManual(ownerId,intent.id,true);assert.equal(result.status,'uncertain');assert.equal(posts,before+1);
 result=await service.confirmManual(ownerId,intent.id,true);assert.equal(result.status,'uncertain');assert.equal(posts,before+1);
 remote.push({id:'99002',watched_at:'2026-01-05T12:00:00Z',type:'movie',movie});result=await service.confirmManual(ownerId,intent.id,false);assert.equal(result.status,'confirmed');assert.equal(posts,before+1);mode='ok';
});
test('concurrent confirmations serialize and only one write is sent',async()=>{
 const intent=await draft('2026-01-06T20:00'),before=posts;const {confirmManual}=await import('./server/manual-history');await Promise.allSettled([confirmManual(ownerId,intent.id,true),confirmManual(ownerId,intent.id,true)]);assert.equal(posts,before+1);assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({where:{id:intent.id}})).status,'confirmed');
});
test('a failed preflight or mismatched account never writes',async()=>{
 mode='lookup-error';const intent=await draft('2026-01-07T20:00'),before=posts;const {confirmManual}=await import('./server/manual-history');let result=await confirmManual(ownerId,intent.id,true);assert.equal(result.status,'retryable');assert.equal(posts,before);
 mode='wrong-owner';result=await confirmManual(ownerId,intent.id,true);assert.equal(result.errorCode,'ACCOUNT_NOT_ALLOWED');assert.equal(posts,before);mode='ok';
});
test('429 rejection honors Retry-After and requires a fresh confirmation after the delay',async()=>{
 mode='rate';const intent=await draft('2026-01-08T20:00'),before=posts;const {confirmManual}=await import('./server/manual-history');let result=await confirmManual(ownerId,intent.id,true);assert.equal(result.status,'retryable');assert.equal(posts,before+1);
 result=await confirmManual(ownerId,intent.id,true);assert.equal(posts,before+1);mode='ok';
});
test('manual endpoint rejects anonymous requests, missing CSRF and absent explicit confirmation',async()=>{
 const route=await import('../app/api/manual-history/route');let response=await route.POST(new Request('https://manual.test/api/manual-history',{method:'POST'}));assert.equal(response.status,401);
 const session=await (await import('./server/session')).createSession(ownerId),headers={origin:'https://manual.test',cookie:`cinema_session=${session.token}`,'Content-Type':'application/json'};
 response=await route.POST(new Request('https://manual.test/api/manual-history',{method:'POST',headers,body:'{}'}));assert.equal(response.status,403);
 const intent=await draft('2026-01-09T20:00'),before=posts;
 response=await route.POST(new Request('https://manual.test/api/manual-history',{method:'POST',headers:{...headers,'x-csrf-token':session.csrf},body:JSON.stringify({action:'confirm',id:intent.id})}));assert.equal(response.status,400);assert.equal(posts,before);
});

test('deleted records can be re-prepared and re-added at the same original timestamp',async()=>{
 const {confirmManual}=await import('./server/manual-history');
 const first=await draft('2026-01-10T20:00'),before=posts;
 const done=await confirmManual(ownerId,first.id,true);assert.equal(done.status,'confirmed');assert.equal(posts,before+1);
 const event=await db.watchEvent.findFirstOrThrow({where:{ownerId,mediaId:'movie:25',watchedAt:new Date('2026-01-10T12:00:00.000Z')}});
 remote=remote.filter(r=>r.id!==event.id);
 await db.watchEvent.delete({where:{id:event.id}});
 const rePrepared=await draft('2026-01-10T20:00');
 assert.equal(rePrepared.status,'draft');
 const reConfirmed=await confirmManual(ownerId,rePrepared.id,true);
 assert.equal(reConfirmed.status,'confirmed');assert.equal(posts,before+2);
});

test('drafts older than 30 minutes fail with DRAFT_EXPIRED instead of having lock acquisition refresh updatedAt',async()=>{
 const {confirmManual}=await import('./server/manual-history');
 const intent=await draft('2026-01-11T20:00'),before=posts;
 await db.$executeRawUnsafe(`UPDATE "ManualHistoryIntent" SET "updatedAt" = ${Date.now()-31*60000} WHERE "id" = '${intent.id}'`);
 await assert.rejects(confirmManual(ownerId,intent.id,true),/DRAFT_EXPIRED/);
 assert.equal(posts,before);
 // Repeating confirm should still reject with DRAFT_EXPIRED without silently renewing expiry.
 await assert.rejects(confirmManual(ownerId,intent.id,true),/DRAFT_EXPIRED/);
});

test('confirmed manual addition preserves lastReconciledAt and schedules incremental recent check',async()=>{
 const {confirmManual}=await import('./server/manual-history');
 const reconciledAt=new Date('2026-11-16T10:00:00.000Z');
 await db.syncState.upsert({
  where:{ownerId},
  create:{ownerId,status:'failed',mode:'full',runId:'stale-run',completedPage:3,completedCount:300,expectedCount:885,lastReconciledAt:reconciledAt,lastCheckedAt:new Date(),errorCode:'TRAKT_HTTP_500'},
  update:{status:'failed',mode:'full',runId:'stale-run',completedPage:3,completedCount:300,expectedCount:885,lastReconciledAt:reconciledAt,lastCheckedAt:new Date(),errorCode:'TRAKT_HTTP_500'},
 });
 const intent=await draft('2026-01-12T20:00');
 const res=await confirmManual(ownerId,intent.id,true);
 assert.equal(res.status,'confirmed');
 const sync=await db.syncState.findUniqueOrThrow({where:{ownerId}});
 assert.equal(sync.lastReconciledAt?.getTime(),reconciledAt.getTime(),'lastReconciledAt must remain intact');
 assert.equal(sync.status,'pending');
 assert.equal(sync.mode,'recent');
 assert.equal(sync.runId,null);
 assert.equal(sync.completedPage,0);
 assert.equal(sync.completedCount,0);
 assert.equal(sync.expectedCount,null);
 assert.equal(sync.lastCheckedAt,null);
 assert.equal(sync.errorCode,null);
});

test('season backfill preserves premiere times, skips watched or undated episodes and does not resend a lost write',async()=>{
 const { previewSeason, confirmSeason }=await import('./server/season-history');
 const baseFetch=globalThis.fetch;
 const firstAired='2020-01-02T12:30:00.000Z';
 const target={showId:'26',season:19};
 const original={season:19,number:1,ids:{trakt:19001},first_aired:firstAired};
 let writes=0,rejectEpisode=false;
 globalThis.fetch=async(input,options)=>{
  const path=new URL(String(input)).pathname;
  if(path==='/shows/26/seasons')return Response.json([
   {number:0,episodes:[{...original,season:0,ids:{trakt:19000}}]},
   {number:19,episodes:[original]},
   {number:20,episodes:[{...original,season:20,ids:{trakt:20001}}]},
  ]);
  if(path==='/shows/26/seasons/19')return Response.json([
   original,{...original,number:2,ids:{trakt:19002}},
   {...original,number:3,ids:{trakt:19003},first_aired:null},
  ]);
  if(path==='/shows/26/progress/watched')return Response.json({
   seasons:[{number:19,episodes:[{number:2,completed:true}]}],
  });
  if(options?.method==='POST'){
   writes++;
   if(rejectEpisode)return Response.json({added:{episodes:0},not_found:{episodes:[{ids:{trakt:20001}}]}});
   assert.deepEqual(JSON.parse(String(options.body)),{
    episodes:[{ids:{trakt:19001},watched_at:firstAired}],
   });
   throw new Error('lost response');
  }
  return baseFetch(input,options);
 };
 try {
  mode='ok';
  const preview=await previewSeason(ownerId,target);
  assert.deepEqual(preview.plan,[{id:'19001',season:19,number:1,watchedAt:firstAired}]);
  assert.equal(preview.alreadyWatched,1);
  assert.equal(preview.unavailable,1);
  assert.equal(writes,0);
  assert.deepEqual(await confirmSeason(ownerId,target,preview.token),{
   accepted:0,uncertain:1,rejected:0,unsent:0,errorCode:'WRITE_OUTCOME_UNKNOWN',
  });
  const whole=await previewSeason(ownerId,{showId:'26',season:'all'});
  assert.deepEqual(whole.plan,[{id:'20001',season:20,number:1,watchedAt:firstAired}]);
  assert.equal(whole.pending,1);
  const review=await previewSeason(ownerId,target);
  assert.equal(review.plan.length,0);
  assert.equal(review.pending,1);
  await assert.rejects(confirmSeason(ownerId,target,preview.token),/SEASON_PLAN_CHANGED/);
  assert.equal(writes,1);
  rejectEpisode=true;
  assert.deepEqual(await confirmSeason(ownerId,{showId:'26',season:'all'},whole.token),{
   accepted:0,uncertain:0,rejected:1,unsent:0,errorCode:'ITEM_NOT_FOUND',
  });
  assert.equal((await previewSeason(ownerId,{showId:'26',season:'all'})).plan.length,1);
 } finally {globalThis.fetch=baseFetch;}
});

test('batch reconciliation confirms only exact synced episodes and saves the event id',async()=>{
 const {reconcileBatchHistory}=await import('./server/batch-history-state');
 const watchedAt=new Date('2020-01-02T12:30:00.000Z');
 const mediaId='show:34000';
 await db.media.create({data:{id:mediaId,kind:'episode',originalTitle:'Batch fixture'}});
 await db.episode.create({data:{id:'34001',showId:mediaId,season:1,number:1}});
 await db.watchEvent.create({data:{id:'340001',ownerId,mediaId,episodeId:'34001',watchedAt}});
 const common={ownerId,kind:'episode',targetTraktId:'34001',showTraktId:'34000',
  season:1,episode:1,timezone:'UTC',title:'Batch fixture',status:'batch_pending',sentAt:new Date()};
 const exact=await db.manualHistoryIntent.create({data:{...common,watchedAt}});
 const different=await db.manualHistoryIntent.create({data:{...common,watchedAt:new Date(watchedAt.getTime()+60000)}});
 assert.equal(await reconcileBatchHistory(db,ownerId),1);
 assert.equal(await reconcileBatchHistory(db,ownerId),0);
 const row=await db.manualHistoryIntent.findUniqueOrThrow({where:{id:exact.id}});
 assert.equal(row.status,'confirmed');
 assert.equal(row.remoteEventId,'340001');
 assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({where:{id:different.id}})).status,'batch_pending');
});

test('single manual timeout preserves anti-duplicate protection even across identical last_activities, allows hiding prompt/adding other works, and closes delayed writes without duplicates',async()=>{
 const {confirmManual,dismissUncertainManual}=await import('./server/manual-history');
 const {createSession}=await import('./server/session');
 const route=await import('../app/api/manual-history/route');
 await db.syncState.upsert({where:{ownerId},create:{ownerId},update:{leaseExpiresAt:null}});

 // 1) First request times out and hasn't landed in Trakt yet ("第一次请求超时，之后才落库").
 mode='timeout-absent';
 const u1=await draft('2026-01-13T20:00');
 assert.equal((await confirmManual(ownerId,u1.id,true)).status,'uncertain');
 const postsAfterFirst=posts;

 // Even with identical last_activities and empty GET check, anti-duplicate lock stays active across check, confirm, re-prepare, and dismiss.
 assert.equal((await confirmManual(ownerId,u1.id,false)).status,'uncertain');
 assert.equal((await confirmManual(ownerId,u1.id,true)).status,'uncertain');
 const rePrepared=await draft('2026-01-13T20:00');
 assert.equal(rePrepared.id,u1.id);
 assert.equal(rePrepared.status,'uncertain');
 assert.equal(rePrepared.sent,true);

 const dismissed=await dismissUncertainManual(ownerId,u1.id);
 assert.equal(dismissed.status,'uncertain');
 assert.equal(dismissed.sent,true);
 assert.equal(posts,postsAfterFirst,'identical last_activities + absent record must never trigger resend');

 const session=await createSession(ownerId);
 const cookie={origin:'https://manual.test',cookie:`cinema_session=${session.token}`,'x-csrf-token':session.csrf,'Content-Type':'application/json'};
 assert.equal((await route.POST(new Request('https://manual.test/api/manual-history',{method:'POST',headers:cookie,body:JSON.stringify({action:'unlock_uncertain',id:u1.id,confirmed:true})}))).status,400);
 const pendingJson=await (await route.GET(new Request('https://manual.test/api/manual-history',{headers:{cookie:cookie.cookie}}))).json() as {pending:{id:string}[]};
 assert.ok(!pendingJson.pending.some(x=>x.id===u1.id),'dismissed uncertain banner stays hidden from pending list while lock remains');

 // User can still add another work (different timestamp/movie) cleanly while u1 remains protected.
 mode='ok';
 const other=await draft('2026-01-14T20:00');
 assert.equal((await confirmManual(ownerId,other.id,true)).status,'confirmed');
 assert.equal(posts,postsAfterFirst+1);

 // Delayed write now appears on Trakt -> verification closes u1 cleanly with 0 extra POSTs.
 remote.push({id:'99113',watched_at:'2026-01-13T12:00:00.000Z',type:'movie',movie});
 const closed=await confirmManual(ownerId,u1.id,false);
 assert.equal(closed.status,'confirmed');
 assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({where:{id:u1.id}})).remoteEventId,'99113');
 assert.equal(posts,postsAfterFirst+1,'delayed commit must resolve without resending u1');
});

test('planSeason allows >400 total show episodes when <=400 remain unwatched and enforces cap on plan length',async()=>{
 const {planSeason}=await import('./server/season-history');
 const raw=Array.from({length:420},(_,i)=>({
  season:Math.floor(i/100)+1,
  number:(i%100)+1,
  ids:{trakt:72000+i},
  first_aired:'2020-01-02T12:30:45.000Z',
 }));
 const watched=new Set(raw.slice(0,50).map(e=>`${e.season}:${e.number}`));
 const res=planSeason(raw,'all',watched,new Set(),Date.UTC(2026,0,1));
 assert.equal(res.alreadyWatched,50);
 assert.equal(res.plan.length,370);
 assert.equal(res.plan[0]?.watchedAt,'2020-01-02T12:30:00.000Z');
 assert.throws(()=>planSeason(raw,'all',new Set(),new Set(),Date.UTC(2026,0,1)),/SEASON_TOO_LARGE/);
});

test('batch confirmSeason timeout preserves batch_pending lock without unsafe release and resolves delayed commit once on verify',async()=>{
 const {previewSeason,confirmSeason,verifySeasonPending}=await import('./server/season-history');
 const {createSession}=await import('./server/session');
 const route=await import('../app/api/season-history/route');
 const baseFetch=globalThis.fetch;
 const aired1='2020-02-01T10:00:00.000Z',aired2='2020-02-02T10:00:00.000Z';
 const show75={title:'Batch Timeout Show 75',ids:{trakt:75}};
 const showEpisodes=[
  {season:1,number:1,ids:{trakt:7501},first_aired:aired1,runtime:40},
  {season:1,number:2,ids:{trakt:7502},first_aired:aired2,runtime:40},
 ];
 let writes=0,delayedRows:unknown[]=[];
 globalThis.fetch=async(input,options)=>{
  const url=new URL(String(input)),path=url.pathname;
  if(path==='/users/settings')return Response.json({user:{username:'fixture-owner',ids:{uuid:'fixture-uuid'}}});
  if(path==='/sync/last_activities')return Response.json({all:'fixture-stable-75'});
  if(path==='/shows/75/seasons/1')return Response.json(showEpisodes);
  if(path==='/shows/75/progress/watched')return Response.json({seasons:[{number:1,episodes:[]}]});
  if(options?.method==='POST'&&path==='/sync/history'){
   writes++;
   throw new Error('simulated timeout');
  }
  if(path==='/sync/history/shows/75'){
   return Response.json(delayedRows,{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':String(Math.max(1,Math.ceil(delayedRows.length/100))),'X-Pagination-Item-Count':String(delayedRows.length)}});
  }
  return baseFetch(input,options);
 };
 try{
  const pre=await previewSeason(ownerId,{showId:'75',season:1});
  assert.equal(pre.plan.length,2);
  const done=await confirmSeason(ownerId,{showId:'75',season:1},pre.token);
  assert.equal(done.uncertain,2);
  assert.equal(writes,1);

  // Remote check still sees empty history & identical last_activities -> lock stays enforced, release_uncertain does not exist, and plan is 0.
  const v1=await verifySeasonPending(ownerId,{showId:'75',season:1});
  assert.equal(v1.confirmedCount,0);
  assert.equal(v1.preview.batchPending,2);
  assert.equal(v1.preview.plan.length,0);
  assert.equal(writes,1);

  const session=await createSession(ownerId);
  const relRes=await route.POST(new Request('https://manual.test/api/season-history',{
   method:'POST',
   headers:{origin:'https://manual.test',cookie:`cinema_session=${session.token}`,'x-csrf-token':session.csrf,'Content-Type':'application/json'},
   body:JSON.stringify({action:'release_uncertain',showId:'75',season:1,confirmed:true}),
  }));
  assert.equal(relRes.status,400);

  // Now the delayed Trakt write lands remotely -> verify imports episodes & closes lock without duplicate POST.
  delayedRows=[
   {id:'87501',watched_at:aired1,type:'episode',show:show75,episode:showEpisodes[0]},
   {id:'87502',watched_at:aired2,type:'episode',show:show75,episode:showEpisodes[1]},
  ];
  const v2=await verifySeasonPending(ownerId,{showId:'75',season:1});
  assert.equal(v2.confirmedCount,2);
  assert.equal(v2.preview.batchPending,0);
  assert.equal(v2.preview.alreadyWatched,2);
  assert.equal(writes,1,'delayed batch commit must never resend');
 }finally{
  globalThis.fetch=baseFetch;
 }
});

test('whole-show confirmSeason imports immediately and subsequent sync verifies via show history without full rescan',async()=>{
 const {previewSeason,confirmSeason}=await import('./server/season-history');
 const {syncOwner}=await import('./server/sync');
 const baseFetch=globalThis.fetch;
 const aired1='2020-03-01T12:00:00.000Z',aired2='2020-03-02T12:00:00.000Z';
 const reconciledAt=new Date(Date.now()-60_000);
 const prevSuccessAt=new Date(Date.now()-10_000);
 await db.manualHistoryIntent.updateMany({where:{ownerId,status:'confirmed'},data:{confirmedAt:new Date(Date.now()-3600_000)}});
 await db.syncState.upsert({
  where:{ownerId},
  create:{ownerId,status:'complete',mode:'recent',lastActivityAt:prevSuccessAt,capturedActivity:'act-before-76',lastSuccessfulAt:prevSuccessAt,lastCheckedAt:prevSuccessAt,lastReconciledAt:reconciledAt,snapshotAt:prevSuccessAt,leaseExpiresAt:null,retryAt:null,errorCode:null,runId:null},
  update:{status:'complete',mode:'recent',lastActivityAt:prevSuccessAt,capturedActivity:'act-before-76',lastSuccessfulAt:prevSuccessAt,lastCheckedAt:prevSuccessAt,lastReconciledAt:reconciledAt,snapshotAt:prevSuccessAt,leaseExpiresAt:null,retryAt:null,errorCode:null,runId:null},
 });
 const show76={title:'Whole Show 76',ids:{trakt:76}};
 const ep1={season:1,number:1,ids:{trakt:7601},first_aired:aired1,runtime:40};
 const ep2={season:2,number:1,ids:{trakt:7602},first_aired:aired2,runtime:42};
 const showHistoryRows:unknown[]=[];
 const requestedPaths:string[]=[];
 globalThis.fetch=async(input,options)=>{
  const url=new URL(String(input)),path=url.pathname;
  requestedPaths.push(path);
  if(path==='/users/settings')return Response.json({user:{username:'fixture-owner',ids:{uuid:'fixture-uuid'}}});
  if(path==='/sync/last_activities')return Response.json({all:'2026-11-16T06:05:00.000Z'});
  if(path==='/shows/76/seasons')return Response.json([{number:1,episodes:[ep1]},{number:2,episodes:[ep2]}]);
  if(path==='/shows/76/progress/watched')return Response.json({seasons:[{number:1,episodes:[]},{number:2,episodes:[]}]});
  if(options?.method==='POST'&&path==='/sync/history'){
   showHistoryRows.push(
    {id:'87601',watched_at:aired1,type:'episode',show:show76,episode:ep1},
    {id:'87602',watched_at:aired2,type:'episode',show:show76,episode:ep2},
   );
   return Response.json({added:{episodes:2},not_found:{episodes:[]}});
  }
  if(path==='/sync/history/shows/76'){
   return Response.json(showHistoryRows,{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':'1','X-Pagination-Item-Count':String(showHistoryRows.length)}});
  }
  if(path==='/sync/history'){
   if(url.searchParams.has('start_at')){
    return Response.json([],{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':'0','X-Pagination-Item-Count':'0'}});
   }
   const totalEvents=await db.watchEvent.count({where:{ownerId}});
   return Response.json([{id:'87601',watched_at:aired1,type:'episode',show:show76,episode:ep1}].slice(0,1),{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':String(totalEvents),'X-Pagination-Item-Count':String(totalEvents)}});
  }
  return baseFetch(input,options);
 };
 try{
  const preview=await previewSeason(ownerId,{showId:'76',season:'all'});
  assert.equal(preview.plan.length,2);
  const done=await confirmSeason(ownerId,{showId:'76',season:'all'},preview.token);
  assert.equal(done.accepted,2);
  assert.ok(await db.watchEvent.findFirst({where:{ownerId,id:'87601'}}));
  assert.ok(await db.watchEvent.findFirst({where:{ownerId,id:'87602'}}));
  const afterConfirm=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(afterConfirm.mode,'recent');
  assert.equal(afterConfirm.status,'pending');
  assert.equal(afterConfirm.lastReconciledAt?.getTime(),reconciledAt.getTime(),'confirmSeason must preserve lastReconciledAt');

  const synced=await syncOwner(ownerId);
  assert.deepEqual(synced,{complete:true,total:0},'incremental sync should verify whole-show backfill via show endpoint without full rescan');
  assert.ok(requestedPaths.includes('/sync/history/shows/76'));
  const finalState=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(finalState.mode,'recent');
 }finally{
  globalThis.fetch=baseFetch;
 }
});

test('targeted show verification checks watchedAt, syncs remote timestamp drift, and falls back to full reconcile on mismatch',async()=>{
 const {previewSeason,confirmSeason}=await import('./server/season-history');
 const {syncOwner}=await import('./server/sync');
 const baseFetch=globalThis.fetch;
 const aired1='2020-04-01T12:00:00.000Z',aired2='2020-04-02T12:00:00.000Z';
 const editedAired1='2020-04-01T15:30:00.000Z';
 const reconciledAt=new Date(Date.now()-60_000);
 const prevSuccessAt=new Date(Date.now()-10_000);
 await db.manualHistoryIntent.updateMany({where:{ownerId,status:'confirmed'},data:{confirmedAt:new Date(Date.now()-3600_000)}});
 await db.syncState.upsert({
  where:{ownerId},
  create:{ownerId,status:'complete',mode:'recent',lastActivityAt:prevSuccessAt,capturedActivity:'act-before-77',lastSuccessfulAt:prevSuccessAt,lastCheckedAt:prevSuccessAt,lastReconciledAt:reconciledAt,snapshotAt:prevSuccessAt,leaseExpiresAt:null,retryAt:null,errorCode:null,runId:null},
  update:{status:'complete',mode:'recent',lastActivityAt:prevSuccessAt,capturedActivity:'act-before-77',lastSuccessfulAt:prevSuccessAt,lastCheckedAt:prevSuccessAt,lastReconciledAt:reconciledAt,snapshotAt:prevSuccessAt,leaseExpiresAt:null,retryAt:null,errorCode:null,runId:null},
 });
 const show77={title:'Targeted Show 77',ids:{trakt:77}};
 const ep1={season:1,number:1,ids:{trakt:7701},first_aired:aired1,runtime:40};
 const ep2={season:2,number:1,ids:{trakt:7702},first_aired:aired2,runtime:42};
 let activityStamp='2026-11-16T07:01:00.000Z';
 let showRows:{id:string;watched_at:string;type:string;show:typeof show77;episode:typeof ep1}[]=[];
 globalThis.fetch=async(input,options)=>{
  const url=new URL(String(input)),path=url.pathname;
  if(path==='/users/settings')return Response.json({user:{username:'fixture-owner',ids:{uuid:'fixture-uuid'}}});
  if(path==='/sync/last_activities')return Response.json({all:activityStamp});
  if(path==='/shows/77/seasons')return Response.json([{number:1,episodes:[ep1]},{number:2,episodes:[ep2]}]);
  if(path==='/shows/77/progress/watched')return Response.json({seasons:[{number:1,episodes:[]},{number:2,episodes:[]}]});
  if(options?.method==='POST'&&path==='/sync/history'){
   showRows=[
    {id:'87701',watched_at:aired1,type:'episode',show:show77,episode:ep1},
    {id:'87702',watched_at:aired2,type:'episode',show:show77,episode:ep2},
   ];
   return Response.json({added:{episodes:2},not_found:{episodes:[]}});
  }
  if(path==='/sync/history/shows/77'){
   return Response.json(showRows,{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':'1','X-Pagination-Item-Count':String(showRows.length)}});
  }
  if(path==='/sync/history'){
   if(url.searchParams.has('start_at')){
    return Response.json([],{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':'0','X-Pagination-Item-Count':'0'}});
   }
   const totalEvents=await db.watchEvent.count({where:{ownerId}});
   return Response.json(showRows.slice(0,1),{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':String(totalEvents),'X-Pagination-Item-Count':String(totalEvents)}});
  }
  return baseFetch(input,options);
 };
 try{
  const pre=await previewSeason(ownerId,{showId:'77',season:'all'});
  assert.equal((await confirmSeason(ownerId,{showId:'77',season:'all'},pre.token)).accepted,2);

  // Remote timestamp edited on old event 87701 (keeps same ID + episode ID) -> syncOwner detects watchedAt drift, updates local WatchEvent, and marks intent DATE_CHANGED.
  showRows[0]={...showRows[0]!,watched_at:editedAired1};
  const res1=await syncOwner(ownerId);
  assert.deepEqual(res1,{complete:true,total:0});
  assert.equal((await db.watchEvent.findUniqueOrThrow({where:{id:'87701'}})).watchedAt?.toISOString(),editedAired1);
  assert.equal((await db.manualHistoryIntent.findFirstOrThrow({where:{ownerId,remoteEventId:'87701'}})).errorCode,'DATE_CHANGED');

  // Re-confirm intent timestamp match and break episodeId remotely -> must reject targeted verify and fall back to safe full reconciliation.
  await db.manualHistoryIntent.updateMany({where:{ownerId,remoteEventId:'87702'},data:{confirmedAt:new Date(Date.now()+60_000)}});
  await db.syncState.update({where:{ownerId},data:{lastCheckedAt:null,status:'pending',mode:'recent'}});
  activityStamp='2026-11-16T07:02:00.000Z';
  showRows[1]={...showRows[1]!,episode:{...ep2,ids:{trakt:99999}}};
  const res2=await syncOwner(ownerId);
  assert.equal(res2.reconcileRequired,true,'episode mismatch in show verify must fall back to full reconciliation');
 }finally{
  globalThis.fetch=baseFetch;
 }
});

test('superseded batch intent does not block previewSeason or collide on confirmSeason while active uncertain intent stays protected',async()=>{
 const {previewSeason,confirmSeason}=await import('./server/season-history');
 const baseFetch=globalThis.fetch;
 const ep1Aired='2021-03-01T12:00:00.000Z',ep2Aired='2021-03-02T12:00:00.000Z';
 const showRows:{id:string;watched_at:string;type:string;action:string;show:unknown;episode:unknown}[]=[];
 const ep1={ids:{trakt:8801},season:1,number:1,first_aired:ep1Aired,runtime:30,title:'Ep1'};
 const ep2={ids:{trakt:8802},season:1,number:2,first_aired:ep2Aired,runtime:30,title:'Ep2'};
 const s78={title:'Superseded Test Show',year:2021,ids:{trakt:78},images:{poster:[]}};
 await db.manualHistoryIntent.createMany({data:[
  {ownerId,kind:'episode',targetTraktId:'8801',showTraktId:'78',season:1,episode:1,title:'Superseded Test Show',watchedAt:new Date('2021-03-01T12:00:00.000Z'),timezone:'UTC',status:'superseded'},
  {ownerId,kind:'episode',targetTraktId:'8802',showTraktId:'78',season:1,episode:2,title:'Superseded Test Show',watchedAt:new Date('2021-03-02T12:00:00.000Z'),timezone:'UTC',status:'uncertain'},
 ]});
 globalThis.fetch=async(input,options)=>{
  const url=new URL(String(input)),path=url.pathname;
  if(path==='/users/settings')return Response.json({user:{username:'fixture-owner',ids:{uuid:'fixture-uuid'}}});
  if(path==='/shows/78')return Response.json(s78);
  if(path==='/shows/78/seasons')return Response.json([{number:1,title:'Season 1',episodes:[ep1,ep2]}]);
  if(path==='/shows/78/seasons/1')return Response.json([ep1,ep2]);
  if(path==='/shows/78/progress/watched')return Response.json({aired:2,completed:0,seasons:[]});
  if(path==='/sync/history/shows/78')return Response.json(showRows,{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':'1','X-Pagination-Item-Count':String(showRows.length)}});
  if(path==='/sync/history'&&options?.method==='POST'){
   const body=JSON.parse(String(options.body)) as {episodes:{ids:{trakt:number};watched_at:string}[]};
   for(const item of body.episodes){
    showRows.push({id:String(88000+item.ids.trakt),watched_at:item.watched_at,type:'episode',action:'watch',show:s78,episode:ep1});
   }
   return Response.json({added:{movies:0,episodes:body.episodes.length},not_found:{movies:[],episodes:[]}});
  }
  return baseFetch(input,options);
 };
 try{
  const pre=await previewSeason(ownerId,{showId:'78',season:'all'});
  assert.equal(pre.plan.length,1);
  assert.equal(pre.plan[0]!.number,1);
  assert.equal(pre.pending,1);
  const done=await confirmSeason(ownerId,{showId:'78',season:'all'},pre.token);
  assert.equal(done.accepted,1);
  const intents=await db.manualHistoryIntent.findMany({where:{ownerId,showTraktId:'78'}});
  assert.equal(intents.find(i=>i.targetTraktId==='8801')!.status,'confirmed');
  assert.equal(intents.find(i=>i.targetTraktId==='8802')!.status,'uncertain');
 }finally{
  globalThis.fetch=baseFetch;
 }
});

test('CAS lease protection prevents slow confirmManual from releasing a newer owner lease',async()=>{
 const {confirmManual}=await import('./server/manual-history');
 const {acquireOwnerLease,releaseOwnerLease}=await import('./server/lease');
 const intent=await draft('2026-01-18T20:00');
 const baseFetch=globalThis.fetch;
 let competingLease:Date|null=null;
 let hijacked=false;
 globalThis.fetch=async(input,options)=>{
  const path=new URL(String(input)).pathname;
  if(path==='/sync/history'&&options?.method==='POST'&&!hijacked){
   hijacked=true;
   await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:new Date(Date.now()-1000)}});
   competingLease=await acquireOwnerLease(ownerId,60_000);
   assert.ok(competingLease);
  }
  return baseFetch(input,options);
 };
 const postsBefore=posts;
 try{
  const res=await confirmManual(ownerId,intent.id,true);
  assert.equal(res.status,'uncertain');
  assert.equal(res.errorCode,'SYNC_BUSY');
  const after=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(after.leaseExpiresAt?.getTime(),competingLease!.getTime(),'slow confirmManual must never clear newer lease');
 }finally{
  globalThis.fetch=baseFetch;
  await releaseOwnerLease(ownerId,competingLease);
 }
 // Once newer lease finishes, read-only verify confirms the delayed commit without resending POST.
 const verified=await confirmManual(ownerId,intent.id,false);
 assert.equal(verified.status,'confirmed');
 assert.equal(posts,postsBefore+1);
});

test('prepareManual reports ALREADY_EXISTS for duplicate local WatchEvent minute and GET /api/manual-history refreshes status',async()=>{
 const {createSession}=await import('./server/session');
 const route=await import('../app/api/manual-history/route');
 const dupTime='2026-02-01T12:00:00.000Z';
 await db.media.upsert({where:{id:'movie:25'},update:{},create:{id:'movie:25',kind:'movie',originalTitle:'Fixture Cinema'}});
 await db.watchEvent.create({data:{id:'889901',ownerId,mediaId:'movie:25',watchedAt:new Date(dupTime),action:'watch'}});
 const beforePosts=posts;
 const res=await draft('2026-02-01T20:00');
 assert.equal(res.status,'confirmed');
 assert.equal(res.errorCode,'ALREADY_EXISTS');
 assert.equal(res.sent,false);
 assert.equal(posts,beforePosts);

 const {confirmManual}=await import('./server/manual-history');
 const realIntent=await draft('2026-02-02T20:00');
 assert.equal(realIntent.status,'draft');
 const session=await createSession(ownerId);
 const getDraft=await route.GET(new Request(`https://manual.test/api/manual-history?id=${encodeURIComponent(realIntent.id)}`,{headers:{cookie:`cinema_session=${session.token}`}}));
 assert.equal(getDraft.status,200);
 assert.equal(((await getDraft.json()) as {intent:{status:string}}).intent.status,'draft');
 await confirmManual(ownerId,realIntent.id,true);
 const getDone=await route.GET(new Request(`https://manual.test/api/manual-history?id=${encodeURIComponent(realIntent.id)}`,{headers:{cookie:`cinema_session=${session.token}`}}));
 assert.equal(getDone.status,200);
 const json=await getDone.json() as {intent:{id:string;status:string}};
 assert.equal(json.intent.id,realIntent.id);
 assert.equal(json.intent.status,'confirmed');
});

test('release-date preparation uses user timezone midnight for movies, preserves episode premieres, and only rejects truly unreleased dates',async()=>{
 const {prepareManual}=await import('./server/manual-history');
 const {localDateMidnightUtc}=await import('./manual-time');
 const beforePosts=posts;
 const input={kind:'movie',id:'25',dateSource:'release'};
 // Default owner timezone in schema is Asia/Shanghai
 const movieIntentSh=await prepareManual(ownerId,input);
 assert.equal(movieIntentSh.watchedAt,'2024-04-15T16:00:00.000Z');
 assert.equal(movieIntentSh.timezone,'Asia/Shanghai');
 assert.equal(movieIntentSh.status,'draft');
 const movieIntentUtc=await prepareManual(ownerId,{...input,timezone:'UTC'});
 assert.equal(movieIntentUtc.watchedAt,'2024-04-16T00:00:00.000Z');
 assert.equal(movieIntentUtc.timezone,'UTC');
 assert.notEqual(movieIntentUtc.id,movieIntentSh.id);

 // Same-day CST 02:00 (18:00Z previous day) allows release date in Asia/Shanghai while rejecting in America/Los_Angeles (09:00 prev day)
 assert.equal(localDateMidnightUtc('2026-11-21','Asia/Shanghai',Date.parse('2026-11-20T18:00:00Z')),'2026-11-20T16:00:00.000Z');
 assert.throws(()=>localDateMidnightUtc('2026-11-21','America/Los_Angeles',Date.parse('2026-11-20T18:00:00Z')),/RELEASE_DATE_UNAVAILABLE/);
 // Spring-forward DST where 00:00 is skipped locally (America/Sao_Paulo 2018-11-04) resolves to 01:00 local (03:00Z)
 assert.equal(localDateMidnightUtc('2018-11-04','America/Sao_Paulo',Date.parse('2020-01-01T00:00:00Z')),'2018-11-04T03:00:00.000Z');
 await assert.rejects(prepareManual(ownerId,{...input,timezone:'Invalid/Zone'}),/INVALID_TIMEZONE/);

 const episodeIntent=await prepareManual(ownerId,{kind:'show',id:'26',season:2,episode:3,dateSource:'release',timezone:'Asia/Shanghai'});
 assert.equal(episodeIntent.watchedAt,'2020-04-17T12:42:00.000Z');
 assert.equal(episodeIntent.timezone,'Asia/Shanghai');
 assert.equal(episodeIntent.status,'draft');
 assert.equal(posts,beforePosts);
 const baseFetch=globalThis.fetch;
 try{
  for(const released of [null,'2024-02-30','2099-01-01']){
   globalThis.fetch=async(url,init)=>new URL(String(url)).pathname==='/movies/25'
    ?Response.json({...movie,released}):baseFetch(url,init);
   await assert.rejects(prepareManual(ownerId,input),/RELEASE_DATE_UNAVAILABLE/);
  }
  assert.equal(posts,beforePosts);
 }finally{globalThis.fetch=baseFetch;}
});

test('season-history releases expired unsent drafts, tolerates empty upcoming seasons cleanly, enforces CAS lease, and exposes batchPendingShows',async()=>{
 const {previewSeason,confirmSeason}=await import('./server/season-history');
 const {acquireOwnerLease,releaseOwnerLease}=await import('./server/lease');
 const {createSession}=await import('./server/session');
 const manualRoute=await import('../app/api/manual-history/route');

 const showMeta={title:'Season Audit Show',year:2025,ids:{trakt:79}};
 const ep1={title:'Ep 1',first_aired:'2025-01-01T12:00:00Z',season:1,number:1,runtime:40,ids:{trakt:7901}};
 const ep2={title:'Ep 2',first_aired:'2025-01-02T12:00:00Z',season:1,number:2,runtime:40,ids:{trakt:7902}};
 const showRows:Record<string,unknown>[]=[];

 await db.media.upsert({where:{id:'show:79'},update:{chineseTitle:'审计测试剧集'},create:{id:'show:79',kind:'episode',originalTitle:'Season Audit Show',chineseTitle:'审计测试剧集'}});
 // Insert an expired unsent draft (>30 min old) for ep1, plus an active recent draft (<30 min) for ep2:
 const oldUpdated=new Date(Date.now()-35*60_000);
 await db.manualHistoryIntent.create({
  data:{ownerId,kind:'episode',targetTraktId:'7901',showTraktId:'79',season:1,episode:1,title:'Season Audit Show',watchedAt:new Date('2025-01-01T12:00:00.000Z'),timezone:'UTC',status:'draft',sentAt:null,createdAt:oldUpdated,updatedAt:oldUpdated},
 });
 // Use raw SQLite update to preserve old updatedAt past Prisma @updatedAt
 const rawDb=new DatabaseSync(join(root,'cinema.db'));
 rawDb.prepare("UPDATE ManualHistoryIntent SET updatedAt=? WHERE ownerId=? AND targetTraktId='7901'").run(oldUpdated.getTime(),ownerId);
 rawDb.close();
 await db.manualHistoryIntent.create({
  data:{ownerId,kind:'episode',targetTraktId:'7902',showTraktId:'79',season:1,episode:2,title:'Season Audit Show',watchedAt:new Date('2025-01-02T12:00:00.000Z'),timezone:'UTC',status:'draft',sentAt:null},
 });

 const baseFetch=globalThis.fetch;
 let seasonsPayload:unknown[]=[
  {number:1,episode_count:2,episodes:[ep1,ep2]},
  {number:2,episode_count:0},
 ];
 globalThis.fetch=async(input,options)=>{
  const url=new URL(String(input)),path=url.pathname;
  if(path==='/users/settings')return Response.json({user:{username:'fixture-owner',ids:{uuid:'fixture-uuid'}}});
  if(path==='/shows/79/seasons')return Response.json(seasonsPayload);
  if(path==='/shows/79/progress/watched')return Response.json({aired:2,completed:0,seasons:[]});
  if(path==='/sync/history/shows/79')return Response.json(showRows,{headers:{'X-Pagination-Page':'1','X-Pagination-Page-Count':'1','X-Pagination-Item-Count':String(showRows.length)}});
  if(path==='/sync/history'&&options?.method==='POST'){
   const body=JSON.parse(String(options.body)) as {episodes:{ids:{trakt:number};watched_at:string}[]};
   for(const item of body.episodes)showRows.push({id:String(79000+item.ids.trakt),watched_at:item.watched_at,type:'episode',action:'watch',show:showMeta,episode:ep1});
   return Response.json({added:{movies:0,episodes:body.episodes.length},not_found:{movies:[],episodes:[]}});
  }
  return baseFetch(input,options);
 };
 try{
  // Empty upcoming Season 2 (episode_count=0, no episodes array) is skipped safely; expired ep1 draft unblocked; active ep2 draft remains blocked.
  const pre=await previewSeason(ownerId,{showId:'79',season:'all'});
  assert.equal(pre.plan.length,1);
  assert.equal(pre.plan[0]!.id,'7901');
  assert.equal(pre.pending,1);

  // Non-empty Season 2 missing episodes array still rejects with CATALOG_UNAVAILABLE.
  seasonsPayload=[{number:1,episode_count:2,episodes:[ep1,ep2]},{number:2,episode_count:5}];
  await assert.rejects(previewSeason(ownerId,{showId:'79',season:'all'}),/CATALOG_UNAVAILABLE/);
  seasonsPayload=[{number:1,episode_count:2,episodes:[ep1,ep2]},{number:2,episode_count:0}];

  // Hijacking owner lease during confirmSeason's fetch stops SyncState clobber and preserves newer holder's lease.
  let competingLease:Date|null=null;
  const hijackFetch=globalThis.fetch;
  globalThis.fetch=async(input,options)=>{
   const url=new URL(String(input));
   if(url.pathname==='/sync/history'&&options?.method==='POST'){
    await db.syncState.update({where:{ownerId},data:{leaseExpiresAt:new Date(Date.now()-1000)}});
    competingLease=await acquireOwnerLease(ownerId,60_000);
    await db.syncState.update({where:{ownerId},data:{status:'complete',errorCode:null}});
   }
   return hijackFetch(input,options);
  };
  const pre2=await previewSeason(ownerId,{showId:'79',season:'all'});
  await confirmSeason(ownerId,{showId:'79',season:'all'},pre2.token);
  const stAfter=await db.syncState.findUniqueOrThrow({where:{ownerId}});
  assert.equal(stAfter.leaseExpiresAt?.getTime(),competingLease!.getTime(),'confirmSeason must not release newer lease');
  assert.equal(stAfter.status,'complete','confirmSeason must not overwrite newer SyncState after losing lease');
  await releaseOwnerLease(ownerId,competingLease);

  // GET /api/manual-history returns batchPendingShows when batch_pending rows exist.
  await db.manualHistoryIntent.updateMany({where:{ownerId,showTraktId:'79',targetTraktId:'7901'},data:{status:'batch_pending'}});
  const session=await createSession(ownerId);
  const res=await manualRoute.GET(new Request('https://manual.test/api/manual-history',{headers:{cookie:`cinema_session=${session.token}`}}));
  assert.equal(res.status,200);
  const json=await res.json() as {batchPendingShows:{showId:string;title:string;count:number}[]};
  const found=json.batchPendingShows.find(b=>b.showId==='79');
  assert.ok(found);
  assert.equal(found.title,'审计测试剧集');
  assert.equal(found.count,1);
 }finally{
  globalThis.fetch=baseFetch;
 }
});
