import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {summarize} from './archive';
import {computeShowProgress,evaluatePendingSync,filterPosterEvents,filterTimelineEvents,formatSyncDisplay,indexWatches,reconcileArchive,submitManualHistoryWithVerify,type PendingSyncCheck} from './client-archive';
import {isAbortError,timeoutMessage,withFetchTimeout} from './client-fetch';
import type {ManualIntentView} from './catalog-types';
import {ArchiveDashboard} from '../components/archive-dashboard';
import type {ArchiveData} from './archive-data';
Object.assign(globalThis,{React});
function fixture():ArchiveData{return {owner:{username:'fixture',timezone:'Asia/Shanghai',hasAvatar:false},csrf:'fixture-csrf',sync:{status:'complete',mode:'recent',completedPage:0,completedCount:4,expectedCount:4,lastCheckedAt:'2026-01-01T00:00:00.000Z',lastSuccessfulAt:'2026-01-01T00:00:00.000Z',lastReconciledAt:'2026-01-01T00:00:00.000Z',errorCode:null,retryAt:null},works:[{id:'show:1',title:'测试',originalTitle:'Fixture',year:2024,kind:'episode',poster:'/poster-placeholder.svg',runtime:20,rating:null,description:'Fixture'}],events:[{id:'90071992547409931',workId:'show:1',watchedAt:'2025-12-31T16:30:00Z',season:1,episode:2},{id:'90071992547409932',workId:'show:1',watchedAt:null,season:1,episode:2},{id:'90071992547409933',workId:'show:1',watchedAt:'2025-12-30T12:00:00Z',season:1,episode:1},{id:'90071992547409934',workId:'movie:2',watchedAt:null}]};}
test('watch index keeps exact event IDs, input order, unknown dates and repeats',()=>{const d=fixture(),snapshot=JSON.stringify(d.events),i=indexWatches(d.events);assert.equal(i.get('show:1')!.count,3);assert.equal(i.get('show:1')!.uniqueEpisodes,2);assert.deepEqual(i.get('show:1')!.events,d.events.slice(0,3));assert.equal(i.get('movie:2')!.count,1);assert.equal(JSON.stringify(d.events),snapshot);});
test('unchanged polling retains the previous archive without mutating either payload',()=>{const old=fixture(),next=structuredClone(old);Object.freeze(old);Object.freeze(next);assert.equal(reconcileArchive(old,next),old);});
test('sync progress changes retain event and metadata references but update progress',()=>{const old=fixture(),next=structuredClone(old);next.sync.status='running';next.sync.completedCount=2;const result=reconcileArchive(old,next);assert.notEqual(result,old);assert.equal(result.events,old.events);assert.equal(result.works,old.works);assert.equal(result.owner,old.owner);assert.equal(result.sync,next.sync);assert.equal(result.sync.completedCount,2);});
test('date edits, new repeated events and deletion are never hidden by polling reuse',()=>{const old=fixture();for(const change of [(d:ArchiveData)=>{d.events[0].watchedAt='2024-01-02T12:00:00Z';},(d:ArchiveData)=>{d.events.push({...d.events[0],id:'90071992547409935'});},(d:ArchiveData)=>{d.events.pop();}]){const next=structuredClone(old);change(next);const result=reconcileArchive(old,next);assert.equal(result.events,next.events);assert.equal(result.works,old.works);assert.deepEqual(result,next);}});
test('metadata, timezone, avatar and session csrf changes remain observable',()=>{const old=fixture();for(const change of [(d:ArchiveData)=>{d.works[0].title='更新片名';d.works[0].poster='/api/poster?id=updated';d.works[0].runtime=25;},(d:ArchiveData)=>{d.owner.timezone='America/Los_Angeles';},(d:ArchiveData)=>{d.owner.hasAvatar=true;},(d:ArchiveData)=>{d.csrf='rotated-fixture';}]){const next=structuredClone(old);change(next);const result=reconcileArchive(old,next);assert.notEqual(result,old);assert.deepEqual(result,next);}});

test('withFetchTimeout aborts stalled response bodies instead of stopping timer after headers',async()=>{
 const realFetch=globalThis.fetch;
 globalThis.fetch=async(_input,init)=>{
  const signal=init?.signal;
  const stream=new ReadableStream({
   start(controller){
    const timer=setTimeout(()=>{try{controller.enqueue(new TextEncoder().encode('{}'));controller.close();}catch{}},1500);
    signal?.addEventListener('abort',()=>{clearTimeout(timer);controller.error(new DOMException('Aborted','AbortError'));},{once:true});
   }
  });
  return new Response(stream,{status:200,headers:{'Content-Type':'application/json'}});
 };
 try{
  const started=Date.now();
  await assert.rejects(withFetchTimeout('https://cinema.test/api/archive',r=>r.json(),{},20),(err:unknown)=>err instanceof Error&&err.name==='AbortError');
  assert.ok(Date.now()-started<1000,'stalled response body must abort well before 1500ms');
 }finally{
  globalThis.fetch=realFetch;
 }
});

test('timeline, poster wall, and ArchiveDashboard skip orphan events missing Work metadata without crashing',()=>{
 const d=fixture();
 d.events.unshift({id:'orphan-event-1',workId:'movie:missing',watchedAt:'2025-12-31T18:00:00Z'});
 const lookup=new Map(d.works.map(w=>[w.id,w]));
 const dayKeys=new Map(d.events.map(e=>[e.id,'2025-12-31']));
 const index=indexWatches(d.events);
 const tl=filterTimelineEvents(d.events,lookup,dayKeys,{filter:'全部',query:'',fromDate:'',toDate:'',historyOrder:'desc'});
 assert.equal(tl.length,3,'show:1 events remain while orphan movie:missing event is skipped');
 const posters=filterPosterEvents(d.events,lookup,index,{libraryKind:null,query:'',sort:'recent'});
 assert.equal(posters.every(e=>e.workId!=='movie:missing'),true);
 const summary=summarize(d.events,d.works);
 assert.equal(summary.total,3);
 const html=renderToStaticMarkup(createElement(ArchiveDashboard,{initialData:d}));
 assert.ok(html.includes('测试'));
 assert.ok(!html.includes('movie:missing'));
 assert.ok(html.includes('同步最新记录'));
 assert.ok(!html.includes('同步历史'));
});

test('sync progress display and 202 completion gating reflect actual sync phase without premature completion',()=>{
 const d=fixture();
 const fmt=(iso:string)=>iso.slice(0,10);
 assert.equal(formatSyncDisplay(d.sync,'submitting',null,fmt).headline,'正在检查 Trakt');
 const pending:PendingSyncCheck={mode:'latest',baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt,sawActive:false};
 const submittedDisplay=formatSyncDisplay(d.sync,'submitted',pending,fmt);
 assert.equal(submittedDisplay.active,true);
 assert.equal(submittedDisplay.buttonLabel,'已提交');
 assert.ok(submittedDisplay.detail.includes('正在检查 Trakt'));
 // Stale DB complete with unchanged timestamps must NOT resolve as finished.
 assert.equal(evaluatePendingSync(pending,d.sync).done,false);
 // Unchanged check advances lastCheckedAt without changing lastSuccessfulAt -> 已是最新.
 const checkedOnly={...d.sync,lastCheckedAt:'2026-01-02T00:00:00.000Z'};
 assert.deepEqual(evaluatePendingSync(pending,checkedOnly),{done:true,nextPending:null,outcome:'unchanged'});
 assert.equal(formatSyncDisplay(checkedOnly,'unchanged',null,fmt).headline,'已是最新');
 // Incremental running state shows only incremental count.
 const recentDisplay=formatSyncDisplay({...d.sync,status:'running',mode:'recent',completedCount:20,expectedCount:35},'submitted',pending,fmt);
 assert.equal(recentDisplay.headline,'正在同步近期记录');
 assert.equal(recentDisplay.detail,'正在同步近期记录 · 20 / 35');
 assert.equal(recentDisplay.buttonLabel,'正在同步近期记录 · 20 / 35');
 // Resumed running state shows resume label.
 assert.equal(formatSyncDisplay({...d.sync,status:'running',mode:'recent:resumed',completedCount:20,expectedCount:35},'submitted',pending,fmt).headline,'正在继续上次同步');
 // Full running state shows full reconciliation progress.
 const fullDisplay=formatSyncDisplay({...d.sync,status:'running',mode:'full',completedCount:100,expectedCount:885},'submitted',pending,fmt);
 assert.equal(fullDisplay.headline,'正在完整校对');
 assert.equal(fullDisplay.detail,'正在完整校对 · 100 / 885');
 assert.equal(fullDisplay.buttonLabel,'正在完整校对 · 100 / 885');
 // Failure preserves errorCode and counts.
 const failed={...d.sync,status:'failed',errorCode:'RATE_LIMITED',completedCount:100,expectedCount:885,lastCheckedAt:'2026-01-02T00:00:00.000Z'};
 assert.deepEqual(evaluatePendingSync(pending,failed),{done:true,nextPending:null,outcome:'failed'});
 const failedDisplay=formatSyncDisplay(failed,'failed',null,fmt);
 assert.equal(failedDisplay.headline,'同步失败，稍后重试');
 assert.ok(failedDisplay.detail.includes('RATE_LIMITED'));
 assert.ok(failedDisplay.detail.includes('100 / 885'));
 // Manual add follow-up: pending incremental check does not show full reconcile, and HISTORY_CHANGED explains auto-retry clearly.
 const pendingManual=formatSyncDisplay({...d.sync,status:'pending',mode:'recent',pendingManualKind:'movie'},'idle',null,fmt);
 assert.equal(pendingManual.detail,'电影已添加，正在后台校对近期记录');
 assert.ok(!pendingManual.headline.includes('完整校对'));
 const historyChangedManual=formatSyncDisplay({...d.sync,status:'failed',errorCode:'HISTORY_CHANGED',pendingManualKind:'movie'},'failed',null,fmt);
 assert.equal(historyChangedManual.detail,'电影已添加，Trakt 历史正在变化，将自动重试校对');
});

test('manual history write timeout verifies remote state before allowing retry and recovers already-confirmed commits',async()=>{
 const baseIntent:ManualIntentView={id:'11111111-1111-1111-1111-111111111111',kind:'movie',mediaId:'movie:25',title:'Test Film',year:2024,season:null,episode:null,watchedAt:'2026-01-01T12:00:00.000Z',timezone:'Asia/Shanghai',status:'draft',errorCode:null,sent:false,poster:'/poster-placeholder.svg'};
 const abortErr=Object.assign(new Error('The operation was aborted.'),{name:'AbortError'});
 assert.equal(isAbortError(abortErr),true);
 assert.equal(timeoutMessage(abortErr),'请求超时，请稍后重试。');

 // Case 1: confirm timed out on client, but server already committed -> GET/check recovers confirmed without duplicate confirm.
 const actions1:string[]=[];
 const res1=await submitManualHistoryWithVerify(baseIntent,false,true,async opts=>{
  actions1.push(opts.id?'GET':String((opts.body as {action:string}).action));
  if(!opts.id&&(opts.body as {action:string}).action==='confirm')throw abortErr;
  return {intent:{...baseIntent,status:'confirmed',sent:true}};
 });
 assert.equal(res1.confirmed,true);
 assert.equal(res1.intent.status,'confirmed');
 assert.deepEqual(actions1,['confirm','GET']);

 // Case 2: confirm timed out and server marked uncertain -> locks to uncertain without resending confirm.
 const res2=await submitManualHistoryWithVerify(baseIntent,false,true,async opts=>{
  if(!opts.id&&(opts.body as {action:string}).action==='confirm')throw abortErr;
  if(opts.id)return {intent:{...baseIntent,status:'sending',sent:true}};
  return {intent:{...baseIntent,status:'uncertain',sent:true}};
 });
 assert.equal(res2.confirmed,false);
 assert.equal(res2.intent.status,'uncertain');
 assert.equal(res2.error,'');

 // A draft snapshot during preflight is not a terminal result, even on later verification.
 const draftAfterTimeout=await submitManualHistoryWithVerify(baseIntent,false,true,async opts=>{
  if((opts.body as {action?:string}|undefined)?.action==='confirm')throw abortErr;
  return {intent:baseIntent};
 });
 assert.equal(draftAfterTimeout.intent.status,'uncertain');
 const draftAfterCheck=await submitManualHistoryWithVerify(draftAfterTimeout.intent,true,false,async()=>({intent:baseIntent}));
 assert.equal(draftAfterCheck.intent.status,'uncertain');
 const busyRetry=await submitManualHistoryWithVerify(draftAfterTimeout.intent,true,false,async()=>({intent:{...baseIntent,status:'retryable',inProgress:true}}));
 assert.equal(busyRetry.intent.status,'uncertain');

 // Case 3: confirm timed out and check confirms Trakt write was never sent -> safe retryable.
 const res3=await submitManualHistoryWithVerify(baseIntent,false,true,async opts=>{
  if(!opts.id&&(opts.body as {action:string}).action==='confirm')throw abortErr;
  if(opts.id)return {intent:baseIntent};
  return {intent:{...baseIntent,status:'retryable',sent:false}};
 });
 assert.equal(res3.confirmed,false);
 assert.equal(res3.intent.status,'retryable');
 assert.ok(res3.error.includes('未写入'));

 // Case 4: confirm timed out and follow-up verification also fails -> force uncertain so duplicate submit is blocked.
 const res4=await submitManualHistoryWithVerify(baseIntent,false,true,async()=>{throw abortErr;});
 assert.equal(res4.confirmed,false);
 assert.equal(res4.intent.status,'uncertain');
});

test('evaluatePendingSync & watchdog exit spinning on stall/busy/poll failures without falsely reporting 已是最新',async()=>{
 const {evaluateSyncWatchdog,syncProgressKey}=await import('./client-archive');
 const d=fixture();
 const fmt=(iso:string)=>iso.slice(0,10);
 const paused=evaluatePendingSync(
  {mode:'latest',baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt,sawActive:false,startedAt:1000},
  {...d.sync,dateEditPaused:true},
  2000,
 );
 assert.deepEqual(paused,{done:true,nextPending:null,outcome:'failed'});

 // Busy response must NOT resolve as 已是最新 after 6s unless timestamps actually advance; exits as unconfirmed at 15s.
 const busyPending:PendingSyncCheck={mode:'latest',baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt,sawActive:false,startedAt:1000,wasBusy:true,lastProgressAt:1000,progressKey:syncProgressKey(d.sync)};
 assert.equal(evaluatePendingSync(busyPending,d.sync,10000).done,false);
 assert.deepEqual(evaluatePendingSync(busyPending,d.sync,16000),{done:true,nextPending:null,outcome:'unconfirmed'});
 const busyAdvanced=evaluatePendingSync(busyPending,{...d.sync,lastCheckedAt:'2026-01-03T00:00:00.000Z'},10000);
 assert.deepEqual(busyAdvanced,{done:true,nextPending:null,outcome:'unchanged'});

 // Pending exits at 25s; running without progress exits at 45s, whereas running with progress keeps waiting.
 const stuckPending:PendingSyncCheck={mode:'latest',baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt,sawActive:false,startedAt:1000,wasBusy:false};
 assert.equal(evaluatePendingSync(stuckPending,d.sync,25500).done,false);
 assert.deepEqual(evaluatePendingSync(stuckPending,d.sync,26000),{done:true,nextPending:null,outcome:'unconfirmed'});

 const runningSync={...d.sync,status:'running',completedCount:50,expectedCount:500};
 const activePending:PendingSyncCheck={mode:'latest',baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt,sawActive:true,startedAt:1000,lastProgressAt:1000,progressKey:syncProgressKey(runningSync)};
 assert.equal(evaluatePendingSync(activePending,runningSync,40000).done,false);
 assert.deepEqual(evaluatePendingSync(activePending,runningSync,46000),{done:true,nextPending:null,outcome:'unconfirmed'});
 const progressedRunning={...runningSync,completedCount:150};
 const progressedRes=evaluatePendingSync(activePending,progressedRunning,44000);
 assert.equal(progressedRes.done,false);
 assert.equal(progressedRes.nextPending?.lastProgressAt,44000);

 // Watchdog works independently of /api/sync poll responses: 3 consecutive failures or wall-clock stall exits cleanly.
 assert.equal(evaluateSyncWatchdog({pending:busyPending,sync:d.sync,lastProgressAt:1000,pollFailures:2,now:5000}).exitToUnconfirmed,false);
 assert.equal(evaluateSyncWatchdog({pending:busyPending,sync:d.sync,lastProgressAt:1000,pollFailures:3,now:5000}).exitToUnconfirmed,true);
 assert.equal(evaluateSyncWatchdog({pending:null,sync:runningSync,lastProgressAt:1000,pollFailures:0,now:46000}).exitToUnconfirmed,true);

 const unconfirmedDisplay=formatSyncDisplay({...runningSync,completedCount:100,expectedCount:885},'unconfirmed',null,fmt,true);
 assert.equal(unconfirmedDisplay.active,false);
 assert.equal(unconfirmedDisplay.headline,'暂未确认同步结果');
 assert.equal(unconfirmedDisplay.buttonLabel,'重新查询');
 assert.ok(unconfirmedDisplay.detail.includes('100 / 885'));
});

test('computePopoverOffsetX keeps filter calendar popovers inside mobile viewports',async()=>{
 const {computePopoverOffsetX}=await import('../components/date-picker-button');
 for(const vw of [320,375,390]){
  const maxWidth=Math.min(262,vw-24);
  for(const wrapLeft of [16,170,210]){
   const offset=computePopoverOffsetX(wrapLeft,262,vw);
   const left=wrapLeft+offset;
   assert.ok(left>=12,`left=${left} underflow on vw=${vw} wrapLeft=${wrapLeft}`);
   assert.ok(left+maxWidth<=vw-12,`right=${left+maxWidth} overflow on vw=${vw} wrapLeft=${wrapLeft}`);
  }
 }
});

test('reconcileArchive structurally preserves unchanged references and detects mutations',()=>{
 const a=fixture();
 const b=fixture();
 assert.equal(reconcileArchive(a,b),a);
 const mutatedWork={...b,works:[{...b.works[0],title:'Changed Title'}]};
 const reconciled=reconcileArchive(a,mutatedWork);
 assert.notEqual(reconciled,a);
 assert.equal(reconciled.events,a.events);
 assert.equal(reconciled.sync,a.sync);
 assert.notEqual(reconciled.works,a.works);
});

test('isRequerySyncState & resolveUnconfirmedSyncPoll handle idle, running, completed, and failed GET /api/sync requeries safely',async()=>{
 const {isRequerySyncState,resolveUnconfirmedSyncPoll,syncProgressKey}=await import('./client-archive');
 const d=fixture();
 const fmt=(iso:string)=>iso.slice(0,10);
 const baseline={baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt};

 // 1) Requery state matches formatSyncDisplay buttonLabel === '重新查询'.
 assert.equal(isRequerySyncState('idle',false),false);
 assert.equal(isRequerySyncState('submitting',true),false);
 assert.equal(isRequerySyncState('unconfirmed',false),true);
 assert.equal(isRequerySyncState('idle',true),true);
 assert.equal(formatSyncDisplay(d.sync,'unconfirmed',null,fmt,true).buttonLabel,'重新查询');

 // 2) Idle complete with unchanged timestamps stays unconfirmed (never falsely claims 已是最新 / 同步完成).
 const stalledKey=syncProgressKey(d.sync);
 const idleUnchanged=resolveUnconfirmedSyncPoll(baseline,stalledKey,d.sync,5000);
 assert.deepEqual(idleUnchanged,{kind:'unconfirmed',stalledKey});

 // 3) Checked timestamp advanced -> unchanged (已是最新), no archive refresh; successful timestamp advanced -> complete (同步完成) + archive refresh.
 const checkedRes=resolveUnconfirmedSyncPoll(baseline,stalledKey,{...d.sync,lastCheckedAt:'2026-01-03T00:00:00.000Z'},5000);
 assert.deepEqual(checkedRes,{kind:'resolved',phase:'unchanged',refreshArchive:false});
 const completedRes=resolveUnconfirmedSyncPoll(baseline,stalledKey,{...d.sync,lastCheckedAt:'2026-01-03T00:00:00.000Z',lastSuccessfulAt:'2026-01-03T00:00:01.000Z'},5000);
 assert.deepEqual(completedRes,{kind:'resolved',phase:'complete',refreshArchive:true});

 // 4) Running backend resumes live running tracking preserving original baseline & renders real count.
 const runningSync={...d.sync,status:'running',mode:'full',completedCount:120,expectedCount:885};
 const runningRes=resolveUnconfirmedSyncPoll(baseline,stalledKey,runningSync,5000);
 assert.equal(runningRes.kind,'running');
 if(runningRes.kind==='running'){
  assert.equal(runningRes.nextPending.baselineCheckedAt,baseline.baselineCheckedAt);
  assert.equal(runningRes.nextPending.baselineSuccessfulAt,baseline.baselineSuccessfulAt);
  assert.equal(runningRes.nextPending.sawActive,true);
  const runningDisplay=formatSyncDisplay(runningSync,'submitted',runningRes.nextPending,fmt,false);
  assert.equal(runningDisplay.active,true);
  assert.equal(runningDisplay.headline,'正在完整校对');
  assert.equal(runningDisplay.buttonLabel,'正在完整校对 · 120 / 885');
 }

 // 5) Simulated HTTP dispatch confirms: requery when idle OR running uses GET /api/sync only; normal sync uses POST /api/sync; failure keeps unconfirmed & retryable.
 const requests:string[]=[];
 const prevFetch=globalThis.fetch;
 let serverSync:ArchiveData['sync']=d.sync;
 let failGet=false;
 globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const u=new URL(String(input)),m=init?.method||'GET';
  requests.push(`${m} ${u.pathname}${m==='POST'&&init?.body?':'+String(init.body):''}`);
  if(m==='GET'&&u.pathname==='/api/sync'){
   if(failGet)return new Response(null,{status:500});
   return Response.json({sync:serverSync});
  }
  if(m==='POST'&&u.pathname==='/api/sync'){
   return Response.json({queued:true,sync:serverSync},{status:202});
  }
  throw new Error('Unexpected fetch '+m+' '+u.pathname);
 }) as typeof fetch;
 try{
  const dispatch=async(phase:Parameters<typeof isRequerySyncState>[0],stalled:boolean,mode:'latest'|'full')=>{
   if(isRequerySyncState(phase,stalled)){
    const sync=await withFetchTimeout('https://cinema.test/api/sync',async r=>r.ok?((await r.json()) as {sync:ArchiveData['sync']}).sync:null,{cache:'no-store'},8000).catch(()=>null);
    return sync?resolveUnconfirmedSyncPoll(baseline,syncProgressKey(serverSync),sync):{kind:'unconfirmed' as const,stalledKey:syncProgressKey(serverSync)};
   }
   await withFetchTimeout('https://cinema.test/api/sync',async r=>r.json(),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode})},20000);
   return {kind:'posted' as const};
  };

  // Idle server + unconfirmed -> GET only, stays unconfirmed.
  const rIdle=await dispatch('unconfirmed',true,'latest');
  assert.equal(rIdle.kind,'unconfirmed');
  assert.deepEqual(requests,['GET /api/sync']);

  // Running server + unconfirmed -> GET only, picks up running status.
  requests.length=0;
  serverSync=runningSync;
  const rRun=await dispatch('unconfirmed',true,'full');
  assert.equal(rRun.kind,'running');
  assert.deepEqual(requests,['GET /api/sync']);

  // Failing GET + unconfirmed -> GET only, stays unconfirmed & retryable.
  requests.length=0;
  failGet=true;
  const rErr=await dispatch('unconfirmed',true,'latest');
  assert.equal(rErr.kind,'unconfirmed');
  assert.deepEqual(requests,['GET /api/sync']);

  // Normal idle -> POST latest / POST full.
  requests.length=0;
  failGet=false;
  serverSync=d.sync;
  assert.equal((await dispatch('idle',false,'latest')).kind,'posted');
  assert.equal((await dispatch('idle',false,'full')).kind,'posted');
  assert.deepEqual(requests,['POST /api/sync:{"mode":"latest"}','POST /api/sync:{"mode":"full"}']);
 }finally{
  globalThis.fetch=prevFetch;
 }
});

test('manual GET /api/sync requery unlocks idle_unconfirmed without falsely reporting 已是最新 while passive poll stays stalled',async()=>{
 const {isRequerySyncState,resolveUnconfirmedSyncPoll,syncProgressKey}=await import('./client-archive');
 const d=fixture();
 const fmt=(iso:string)=>iso.slice(0,10);
 const baseline={baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt};
 const stalledKey=syncProgressKey(d.sync);

 // Passive poll on idle unchanged keeps stalled unconfirmed state.
 assert.deepEqual(resolveUnconfirmedSyncPoll(baseline,stalledKey,d.sync,5000),{kind:'unconfirmed',stalledKey});

 // Manual requery when backend is idle + no active lease transitions to idle_unconfirmed (unlocks POST buttons, warns unconfirmed).
 const manualIdle=resolveUnconfirmedSyncPoll(baseline,stalledKey,{...d.sync,leaseActive:false},5000,{manualRequery:true});
 assert.deepEqual(manualIdle,{kind:'resolved',phase:'idle_unconfirmed',refreshArchive:false});
 assert.equal(isRequerySyncState('idle_unconfirmed',false),false);
 const disp=formatSyncDisplay(d.sync,'idle_unconfirmed',null,fmt);
 assert.equal(disp.headline,'暂未确认上次同步结果');
 assert.equal(disp.buttonLabel,'同步最新记录');

 // Manual requery when leaseActive is still true stays unconfirmed.
 const leaseHeld=resolveUnconfirmedSyncPoll(baseline,stalledKey,{...d.sync,leaseActive:true},5000,{manualRequery:true});
 assert.equal(leaseHeld.kind,'unconfirmed');
});

test('computeShowProgress excludes Season 0 specials from aired denominator and handles 0 regular watched cleanly',()=>{
 const d=fixture();
 const show={...d.works[0]!,airedEpisodes:12};
 const specialsOnlyEvents=[
  {id:'sp1',workId:'show:1',watchedAt:'2026-01-02T10:00:00Z',season:0,episode:1},
  {id:'sp2',workId:'show:1',watchedAt:'2026-01-02T11:00:00Z',season:0,episode:2},
 ];
 const idxSpecials=indexWatches(specialsOnlyEvents);
 assert.equal(idxSpecials.get('show:1')!.uniqueEpisodes,2);
 assert.equal(idxSpecials.get('show:1')!.regularUniqueEpisodes,0);
 assert.equal(computeShowProgress(show,idxSpecials.get('show:1')).watched,0);
 assert.equal(computeShowProgress(show,idxSpecials.get('show:1')).percent,0);

 const fullRegularPlusSpecials=[
  ...Array.from({length:12},(_,i)=>({id:`ep${i+1}`,workId:'show:1',watchedAt:'2026-01-03T10:00:00Z',season:1,episode:i+1})),
  ...specialsOnlyEvents,
 ];
 const idxMixed=indexWatches(fullRegularPlusSpecials);
 const prog=computeShowProgress(show,idxMixed.get('show:1'));
 assert.equal(prog.watched,12);
 assert.equal(prog.unwatched,0);
 assert.equal(prog.percent,100);
});

test('SYNC_BATCH_LIMIT pending state renders batch continuation and uses 80s stall threshold',async()=>{
 const {syncProgressKey}=await import('./client-archive');
 const d=fixture();
 const fmt=(iso:string)=>iso.slice(0,10);
 const batchSync={...d.sync,status:'pending',errorCode:'SYNC_BATCH_LIMIT',completedCount:100,expectedCount:250};
 const disp=formatSyncDisplay(batchSync,'idle',null,fmt);
 assert.equal(disp.headline,'等待继续同步');
 assert.ok(disp.detail.includes('100 / 250'));
 const pend:PendingSyncCheck={mode:'full',baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt,sawActive:true,startedAt:1000,lastProgressAt:1000,progressKey:syncProgressKey(batchSync)};
 assert.equal(evaluatePendingSync(pend,batchSync,70_000).done,false);
 assert.deepEqual(evaluatePendingSync(pend,batchSync,82_000),{done:true,nextPending:null,outcome:'unconfirmed'});
});

test('ArchiveDashboard SSR renders active date-edit progress, cross-year timeline years, and Home independence cleanly',()=>{
 const d=fixture();
 d.sync={...d.sync,dateEditStatus:'running',dateEditCompleted:3,dateEditTotal:10};
 const html=renderToStaticMarkup(createElement(ArchiveDashboard,{initialData:d}));
 assert.ok(html.includes('正在修改观看日期 · 3 / 10'));
 assert.ok(html.includes('2026年1月1日')&&html.includes('2025年12月30日'));
});

test('manual requery unlocks controls for a stale failed result only when idle', async () => {
 const {resolveUnconfirmedSyncPoll,syncProgressKey}=await import('./client-archive');
 const {sync}=fixture();
 const failed={...sync,status:'failed',errorCode:'TRAKT_NETWORK_FAILED',leaseActive:false};
 const baseline={baselineCheckedAt:sync.lastCheckedAt,baselineSuccessfulAt:sync.lastSuccessfulAt};
 const key=syncProgressKey(failed);
 assert.deepEqual(resolveUnconfirmedSyncPoll(baseline,key,failed,5000,{manualRequery:true}),
  {kind:'resolved',phase:'idle_unconfirmed',refreshArchive:false});
 assert.equal(resolveUnconfirmedSyncPoll(baseline,key,{...failed,leaseActive:true},5000,{manualRequery:true}).kind,'unconfirmed');
});

test('manual GET requery unlocks idle_unconfirmed when stale pending has no active lease, and 25s watchdog does not abort long sync transitioning into pending/SYNC_BATCH_LIMIT',async()=>{
 const {evaluateSyncWatchdog,formatSyncDisplay,resolveUnconfirmedSyncPoll,syncProgressKey}=await import('./client-archive');
 const d=fixture();
 const fmt=(iso:string)=>iso.slice(0,10);
 const baseline={baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt};

 // 1) Stale pending without active lease: passive poll stays unconfirmed, manual requery unlocks idle_unconfirmed.
 const stalePending={...d.sync,status:'pending',mode:'recent',leaseActive:false};
 const key=syncProgressKey(stalePending);
 assert.equal(resolveUnconfirmedSyncPoll(baseline,key,stalePending,5000).kind,'unconfirmed');
 assert.deepEqual(
  resolveUnconfirmedSyncPoll(baseline,key,stalePending,5000,{manualRequery:true}),
  {kind:'resolved',phase:'idle_unconfirmed',refreshArchive:false},
 );
 assert.equal(resolveUnconfirmedSyncPoll(baseline,key,{...stalePending,leaseActive:true},5000,{manualRequery:true}).kind,'unconfirmed');

 // SSR renders unlocked buttons when pending state entered idle_unconfirmed.
 const batchPendingData=fixture();
 batchPendingData.sync={...batchPendingData.sync,status:'pending',errorCode:'SYNC_BATCH_LIMIT',completedCount:100,expectedCount:300};
 const htmlPending=renderToStaticMarkup(createElement(ArchiveDashboard,{initialData:batchPendingData}));
 assert.ok(htmlPending.includes('等待继续同步'));

 // 2) Long sync started at t=1s runs past t=26s, hits SYNC_BATCH_LIMIT at t=30s (updating lastProgressAt=30_000) -> watchdog MUST NOT abort at t=31s!
 const batchSync={...d.sync,status:'pending',errorCode:'SYNC_BATCH_LIMIT',completedCount:100,expectedCount:500};
 const pend:PendingSyncCheck={mode:'full',baselineCheckedAt:d.sync.lastCheckedAt,baselineSuccessfulAt:d.sync.lastSuccessfulAt,sawActive:true,startedAt:1000,lastProgressAt:30_000,progressKey:syncProgressKey(batchSync)};
 assert.equal(evaluateSyncWatchdog({pending:pend,sync:batchSync,lastProgressAt:30_000,pollFailures:0,now:31_000}).exitToUnconfirmed,false);
 assert.equal(evaluateSyncWatchdog({pending:pend,sync:batchSync,lastProgressAt:30_000,pollFailures:0,now:95_000}).exitToUnconfirmed,false);
 assert.equal(evaluateSyncWatchdog({pending:pend,sync:batchSync,lastProgressAt:30_000,pollFailures:0,now:111_000}).exitToUnconfirmed,true);

 // Same for reconcileRequired transitioning to pending/full at t=30s: waits 25s from lastProgressAt (t=55s), not startedAt.
 const reconcilePendingSync={...d.sync,status:'pending',mode:'full',errorCode:null};
 assert.equal(evaluateSyncWatchdog({pending:pend,sync:reconcilePendingSync,lastProgressAt:30_000,pollFailures:0,now:35_000}).exitToUnconfirmed,false);
 assert.equal(evaluateSyncWatchdog({pending:pend,sync:reconcilePendingSync,lastProgressAt:30_000,pollFailures:0,now:56_000}).exitToUnconfirmed,true);

 assert.ok(formatSyncDisplay(stalePending,'idle_unconfirmed',null,fmt).buttonLabel==='同步最新记录');
});
