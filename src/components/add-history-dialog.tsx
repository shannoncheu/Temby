'use client';
import { useEffect,useState } from 'react';
import { Search,Plus,Check,LoaderCircle } from 'lucide-react';
import { Dialog } from './dialog';
import { TicketUploader } from './ticket-uploader';
import { WatchDatePicker } from './watch-date-picker';
import { localMinute, watchedUtc } from '@/lib/manual-time';
import { submitManualHistoryWithVerify } from '@/lib/client-archive';
import { isAbortError, timeoutMessage, withFetchTimeout } from '@/lib/client-fetch';
import type { ArchiveData } from '@/lib/archive-data';
import type { CatalogItem,EpisodeOption,ManualIntentView } from '@/lib/catalog-types';
type ReleaseFollowUp={movieTicket?:{id:string;title:string;year:number|null;poster:string}};
type BatchPendingShow={showId:string;title:string;count:number};
const messages:Record<string,string>={TRAKT_NETWORK_FAILED:'连接 Trakt 时出现网络波动，请稍后重试。',TRAKT_SECURITY_CHECK:'Trakt 暂时拦截了请求，请稍后重试。',TRAKT_HTTP_500:'Trakt 服务暂时异常，请稍后重试。',TRAKT_HTTP_502:'Trakt 网关暂时无响应，请稍后重试。',TRAKT_HTTP_503:'Trakt 服务暂时不可用，请稍后重试。',TRAKT_HTTP_504:'Trakt 响应超时，请稍后重试。',INVALID_INPUT:'提交参数无效或记录异常。',RELEASE_DATE_UNAVAILABLE:'Trakt 暂无可用的发行日期，或所选内容尚未发行。',SEASON_DEADLINE:'Trakt 响应超时，本轮已停止，请重新预览。',SEASON_PLAN_CHANGED:'剧集记录已变化，请重新预览。',SEASON_TOO_LARGE:'这次选择超过 400 集，请缩小范围后再补录。',CATALOG_UNAVAILABLE:'暂时无法读取 Trakt 的剧集或观看进度。',SYNC_BUSY:'历史正在同步，请稍后重试。',CONFIRMATION_REQUIRED:'请先核对记录并勾选确认。',EPISODE_REQUIRED:'请选择具体季和集。',FUTURE_TIME:'不能提交未来的观看时间。',INVALID_TIME:'观看时间无效。',INVALID_TIMEZONE:'时区无效。',AMBIGUOUS_LOCAL_TIME:'该时间位于夏令时重复时段，请切换 UTC 后明确填写。',NONEXISTENT_LOCAL_TIME:'该时间因夏令时切换不存在，请调整时间。',UNAUTHORIZED:'登录已过期，请重新登录。',CSRF_REJECTED:'会话校验未通过，请刷新页面。',DRAFT_EXPIRED:'确认信息已过期，请重新预览记录。',REAUTHORIZE_REQUIRED:'Trakt 授权已过期，请重新登录授权。',ITEM_NOT_FOUND:'Trakt 未找到所选作品或单集。',WRITES_DISABLED:'手动写入暂时关闭。',ACCOUNT_NOT_ALLOWED:'当前登录的 Trakt 账号与本站绑定账号不一致。',ABANDONED_BY_USER:'已放弃该条待核验草稿。',UNCERTAIN_DISMISSED:'该条待核验记录已隐藏提示，仍保留防重发保护。',REMOTE_CHECK_FAILED:'核验 Trakt 历史时发生网络波动或记录变化，请稍后重试。',TRAKT_HTTP_403:'Trakt 拒绝写入，请核对授权或稍后重试。',TRAKT_HTTP_429:'Trakt 已限流，请稍后重试。',TRAKT_HTTP_420:'Trakt 账号额度已达限制，请检查账号。'};
async function api(path:string,csrf:string,body?:unknown,timeoutMs=20000){return withFetchTimeout(path,async response=>{if(response.status===401){window.location.href='/login';throw new Error(messages.UNAUTHORIZED);}const data=(await response.json().catch(()=>({}))) as Record<string,any>;if(!response.ok){const err=new Error(messages[data.error]||'操作失败，请稍后重试。') as Error&{httpStatus?:number};err.httpStatus=response.status;throw err;}return data;},{method:body?'POST':'GET',cache:'no-store',headers:body?{'Content-Type':'application/json','x-csrf-token':csrf}:{},...(body?{body:JSON.stringify(body)}:{})},timeoutMs);}
export function AddHistoryDialog({open,onOpenChange,csrf,timezone,sync,resolveTicketUrl,onUpdated,onReleaseAdded}:{open:boolean;onOpenChange:(open:boolean)=>void;csrf:string;timezone:string;sync?:ArchiveData['sync'];resolveTicketUrl?:(mediaId:string)=>string|null;onUpdated:()=>Promise<void>;onReleaseAdded:(message:string,followUp?:ReleaseFollowUp)=>void}){
 const [query,setQuery]=useState(''),[results,setResults]=useState<CatalogItem[]>([]),[selected,setSelected]=useState<CatalogItem|null>(null),[seasons,setSeasons]=useState<{number:number;title:string}[]>([]),[season,setSeason]=useState(''),[episodes,setEpisodes]=useState<EpisodeOption[]>([]),[episode,setEpisode]=useState(''),[time,setTime]=useState(''),[tz,setTz]=useState(timezone),[nowIso,setNowIso]=useState(()=>new Date().toISOString()),[intent,setIntent]=useState<ManualIntentView|null>(null),[pendingList,setPendingList]=useState<ManualIntentView[]>([]),[batchPendingShows,setBatchPendingShows]=useState<BatchPendingShow[]>([]),[hiddenBatchShows,setHiddenBatchShows]=useState<string[]>([]),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[checkNotice,setCheckNotice]=useState(''),[uploadedTicket,setUploadedTicket]=useState<string|null|undefined>(undefined);
 const [releaseIntentId,setReleaseIntentId]=useState<string|null>(null);
 function refreshPending(){
  api('/api/manual-history',csrf).then(data=>{setPendingList(Array.isArray(data.pending)?data.pending:[]);setBatchPendingShows(Array.isArray(data.batchPendingShows)?data.batchPendingShows:[]);}).catch(()=>{});
 }
 useEffect(()=>{
  if(!open)return;
  const now=new Date().toISOString();
  setNowIso(now);
  const timer=setInterval(()=>setNowIso(new Date().toISOString()),15000);
  return()=>clearInterval(timer);
 },[open]);
 useEffect(()=>{
  if(!open)return;
  let cancelled=false;
  setError('');
  setCheckNotice('');
  setHiddenBatchShows([]);
  setUploadedTicket(undefined);
  if(!intent||intent.status==='confirmed'||intent.status==='rejected'||intent.status==='superseded'){
   setIntent(null);
   setReleaseIntentId(null);
   setConfirmed(false);
   setSelected(null);
   setSeason('');
   setEpisode('');
   setResults([]);
   setQuery('');
   setTz(timezone);
   setTime(localMinute(new Date().toISOString(),timezone));
  }else{
   const currentId=intent.id;
   api(`/api/manual-history?id=${encodeURIComponent(currentId)}`,csrf).then(async data=>{
    if(cancelled)return;
    const latest=data.intent as ManualIntentView|undefined;
    if(!latest)return;
    if(latest.status==='superseded'){
     setIntent(prev=>prev?.id===currentId?null:prev);
     return;
    }
    setIntent(prev=>prev?.id===currentId?latest:prev);
    if(latest.status==='confirmed')await onUpdated();
   }).catch(()=>{});
  }
  api('/api/manual-history',csrf).then(data=>{
   if(cancelled)return;
   setPendingList(Array.isArray(data.pending)?data.pending:[]);
   setBatchPendingShows(Array.isArray(data.batchPendingShows)?data.batchPendingShows:[]);
  }).catch(()=>{});
  return()=>{cancelled=true;};
 },[open]);
 function reset(){setIntent(null);setReleaseIntentId(null);setConfirmed(false);setSelected(null);setSeason('');setEpisode('');setResults([]);setError('');setCheckNotice('');setQuery('');setUploadedTicket(undefined);setTz(timezone);setTime(localMinute(new Date().toISOString(),timezone));}
 function changeTimezone(nextTz:string){
  const nowLocal=localMinute(new Date().toISOString(),nextTz);
  if(time){
   try{
    const instant=watchedUtc(time,tz,Date.now()+86400000*365);
    const converted=localMinute(instant,nextTz);
    setTime(converted>nowLocal?nowLocal:converted);
   }catch{
    setTime(nowLocal);
   }
  }else{
   setTime(nowLocal);
  }
  setTz(nextTz);
 }
 async function search(){if(busy)return;setBusy(true);setError('');setSelected(null);setResults([]);try{const data=await api(`/api/catalog?action=search&query=${encodeURIComponent(query)}`,csrf);setResults(data.items);if(!data.items.length)setError('没有找到作品，试试原名或英文名。');}catch(e){setError(timeoutMessage(e));}finally{setBusy(false);}}
 async function choose(item:CatalogItem){if(busy)return;setSelected(item);setSeason('');setEpisode('');setEpisodes([]);setSeasons([]);if(item.kind!=='show')return;setBusy(true);setError('');try{setSeasons((await api(`/api/catalog?action=seasons&id=${item.id}`,csrf)).seasons);}catch(e){setError(timeoutMessage(e));}finally{setBusy(false);}}
 async function chooseSeason(value:string){if(busy)return;setSeason(value);setEpisode('');setEpisodes([]);if(!value||!selected)return;setBusy(true);setError('');try{setEpisodes((await api(`/api/catalog?action=episodes&id=${selected.id}&season=${value}`,csrf)).episodes);}catch(e){setError(timeoutMessage(e));}finally{setBusy(false);}}
 async function prepare(useReleaseDate=false){
  if(!selected||busy)return;
  setBusy(true);setError('');setCheckNotice('');
  try{
   const {intent:next}=await api('/api/manual-history',csrf,{
    action:'prepare',kind:selected.kind,id:selected.id,season:season===''?null:Number(season),
    episode:episode===''?null:Number(episode),
    ...(useReleaseDate?{dateSource:'release',timezone:tz}:{localTime:time,timezone:tz}),
   },30000) as {intent:ManualIntentView};
   setIntent(next);
   setReleaseIntentId(useReleaseDate?next.id:null);
   setConfirmed(false);
   if(useReleaseDate&&next.status==='confirmed'){
    onReleaseAdded('已有这条观看记录，无需重复添加。',next.kind==='movie'?{movieTicket:{id:next.mediaId,title:next.title,year:next.year,poster:next.poster}}:undefined);
    return;
   }
   refreshPending();
   if(next.status==='confirmed')await onUpdated();
  }catch(e){setError(isAbortError(e)?'核对请求超时，请稍后重试。':timeoutMessage(e));}
  finally{setBusy(false);}
 }
 async function submit(checkOnly=false){if(!intent||busy)return;setBusy(true);setError('');setCheckNotice('');try{const outcome=await submitManualHistoryWithVerify(intent,checkOnly,confirmed,opts=>api('/api/manual-history'+(opts.id?'?id='+encodeURIComponent(opts.id):''),csrf,opts.body,opts.timeoutMs) as Promise<{intent:ManualIntentView}>);setIntent(outcome.intent);if(outcome.intent.status==='retryable')setConfirmed(false);if(outcome.error)setError(outcome.error);else if(checkOnly&&!outcome.confirmed&&outcome.intent.status==='uncertain')setCheckNotice('暂未在 Trakt 查到匹配记录，已保留防重发保护；若稍后落库将自动结案。');if(outcome.confirmed&&outcome.intent.id===releaseIntentId){onReleaseAdded(outcome.intent.errorCode==='ALREADY_EXISTS'?'已有这条观看记录，无需重复添加。':'已按发布日期添加观看记录。',outcome.intent.kind==='movie'?{movieTicket:{id:outcome.intent.mediaId,title:outcome.intent.title,year:outcome.intent.year,poster:outcome.intent.poster}}:undefined);return;}refreshPending();if(outcome.confirmed)await onUpdated();}finally{setBusy(false);}}
 async function verifyBatchShowItem(showId:string){if(busy)return;setBusy(true);setError('');setCheckNotice('');try{const res=await api('/api/season-history',csrf,{action:'verify',showId,season:'all',includePreview:false},80000) as {confirmedCount:number};refreshPending();if(res.confirmedCount>0){setCheckNotice(`已从 Trakt 核实确认 ${res.confirmedCount} 集并更新本地记录。`);await onUpdated();}else{setCheckNotice('暂未在 Trakt 查到该剧集的待核验剧集，已继续保留防重发保护；你可隐藏提示并继续添加其他作品。');}}catch(e){setError(timeoutMessage(e));}finally{setBusy(false);}}
 const visibleBatchShows=batchPendingShows.filter(item=>!hiddenBatchShows.includes(item.showId));
 async function dismissPendingItem(targetId:string){if(busy)return;setBusy(true);setError('');setCheckNotice('');try{const data=await api('/api/manual-history',csrf,{action:'dismiss_uncertain',id:targetId},30000);const next=data.intent as ManualIntentView;refreshPending();if(next.status==='confirmed'){if(intent?.id===targetId)setIntent(next);await onUpdated();}else if(intent?.id===targetId){setIntent(null);}}catch(e){setError(timeoutMessage(e));}finally{setBusy(false);}}
 const uncertain=!!intent&&(!!intent.inProgress||['sending','checking','uncertain'].includes(intent.status)),success=intent?.status==='confirmed',alreadyExistedOnPrepare=success&&intent.errorCode==='ALREADY_EXISTS'&&!intent.sent;
 const followUpSyncNote=success&&!alreadyExistedOnPrepare&&sync?(sync.status==='failed'&&sync.errorCode==='HISTORY_CHANGED'?`${intent.kind==='episode'?'记录':'电影'}已添加，Trakt 历史正在变化，将自动重试校对`:sync.status==='pending'||sync.status==='running'?'后续增量校对正在后台进行，不会重复添加。':sync.status==='failed'?`后续校对暂未完成（${sync.errorCode||'SYNC_FAILED'}），将自动重试，无需重新添加。`:!sync.pendingManualKind?'近期记录增量校对已完成。':''):'';
 return <Dialog open={open} onOpenChange={value=>{if(!busy)onOpenChange(value);}} title="添加观影记录"><div className="add-history-form">
 {!intent?<>{(pendingList.length>0||visibleBatchShows.length>0)&&<div className="manual-pending" role="status"><p style={{margin:'0 0 8px'}}>有待核验记录（已保留原记录防重发保护，可直接继续添加其他作品）。</p><div style={{display:'flex',flexWrap:'wrap',gap:'8px'}}>{pendingList.slice(0,3).map(item=><span key={item.id} style={{display:'inline-flex',gap:'6px',alignItems:'center'}}><button type="button" className="secondary-button" disabled={busy} onClick={()=>{setIntent(item);setReleaseIntentId(prev=>prev===item.id?prev:null);setConfirmed(false);setError('');setCheckNotice('');}}>查看：{item.title}{item.kind==='episode'&&item.season!==null&&item.episode!==null?` S${item.season}E${item.episode}`:''}</button><button type="button" className="text-button" disabled={busy} onClick={()=>void dismissPendingItem(item.id)}>隐藏提示</button></span>)}{visibleBatchShows.slice(0,3).map(showItem=><span key={`batch:${showItem.showId}`} style={{display:'inline-flex',gap:'6px',alignItems:'center'}}><button type="button" className="secondary-button" disabled={busy} onClick={()=>void verifyBatchShowItem(showItem.showId)}>核验 {showItem.title}（{showItem.count} 集）</button><button type="button" className="text-button" disabled={busy} onClick={()=>setHiddenBatchShows(prev=>prev.includes(showItem.showId)?prev:[...prev,showItem.showId])}>隐藏提示</button></span>)}</div></div>}<p className="settings-help">选择作品后核对观看时间。只有最后主动确认才会写入 Trakt。</p><form className="manual-search" onSubmit={e=>{e.preventDefault();void search();}}><input aria-label="搜索要添加的作品" placeholder="搜索电影、电视剧或综艺" minLength={2} maxLength={100} value={query} onChange={e=>setQuery(e.target.value)} disabled={busy}/><button className="primary-button" disabled={busy||query.trim().length<2}><Search size={16}/>搜索</button></form>
 <div className="catalog-results">{results.map(item=><button disabled={busy} key={`${item.kind}:${item.id}`} className={`catalog-item ${selected?.kind===item.kind&&selected.id===item.id?'selected':''}`} onClick={()=>void choose(item)}><img src={item.poster} alt={`${item.title}海报`} width={44} height={66} loading="lazy"/><span><strong>{item.title}</strong><small>{item.year??'年份未知'} · {item.kind==='movie'?'电影':item.isVariety?'综艺':'电视剧'}</small></span>{selected?.kind===item.kind&&selected.id===item.id&&<Check size={17}/>}</button>)}</div>
 {selected&&<><p className="manual-selected">已选：{selected.title}（{selected.year??'年份未知'}）</p>{selected.kind==='show'&&<SeasonBackfill key={selected.id+':all'} showId={selected.id} season='all' csrf={csrf} timezone={tz} busy={busy} setBusy={setBusy} onUpdated={onUpdated} onReleaseAdded={onReleaseAdded}/>}{selected.kind==='show'&&<div className="manual-season-row"><label>季<select aria-label="选择季" value={season} disabled={busy} onChange={e=>void chooseSeason(e.target.value)}><option value="">请选择</option>{seasons.map(s=><option key={s.number} value={s.number}>{s.number===0?'特别篇':`第 ${s.number} 季`}</option>)}</select></label><label>集<select aria-label="选择集" value={episode} disabled={busy||season===''} onChange={e=>setEpisode(e.target.value)}><option value="">请选择</option>{episodes.map(e=><option key={e.id} value={e.number}>第 {e.number} 集 · {e.title}</option>)}</select></label></div>}
 {selected.kind==='show'&&season!==''&&<SeasonBackfill key={selected.id+':'+season} showId={selected.id} season={Number(season)} csrf={csrf} timezone={tz} busy={busy} setBusy={setBusy} onUpdated={onUpdated} onReleaseAdded={onReleaseAdded}/>}
 {(selected.kind==='movie'||(season!==''&&episode!==''))&&
  <button type="button" className="secondary-button" disabled={busy} onClick={()=>void prepare(true)}>
   {selected.kind==='movie'?'按发布日期添加':'按本集首播时间添加'}
  </button>}
 <WatchDatePicker label="实际观看日期与时间" defaultExpanded={false} value={time} onChange={setTime} onNow={()=>{const n=new Date().toISOString();setNowIso(n);setTime(localMinute(n,tz));}} max={localMinute(nowIso,tz)}/><label>观看时间所属时区<select aria-label="添加记录时区" value={tz} onChange={e=>changeTimezone(e.target.value)}>{[...new Set([timezone,'Asia/Shanghai','UTC','Asia/Tokyo','America/Los_Angeles','Europe/London'])].map(zone=><option key={zone}>{zone}</option>)}</select></label><p className="settings-help">时间按分钟确认后转为 UTC；不会把电视剧整部或整季标记为已看。</p><button className="primary-button" disabled={busy||!time||(selected.kind==='show'&&(season===''||episode===''))} onClick={()=>void prepare()}>核对记录<Plus size={16}/></button></>}
 </>:<><div className="manual-review"><img src={intent.poster} alt="所选作品海报" width={70} height={105}/><div><strong>{intent.title}</strong>{releaseIntentId===intent.id&&<p>按发布日期添加</p>}<p>{intent.year??'年份未知'} · {intent.kind==='movie'?'电影':`第 ${intent.season} 季 · 第 ${intent.episode} 集`}</p><p>{localMinute(intent.watchedAt,intent.timezone).replace('T',' ')}<br/>{intent.timezone}</p></div></div>
 {success?<><div className="settings-status" role="status"><Check size={18}/>{alreadyExistedOnPrepare?'已有记录：该作品在同一时间已有观看记录，未重复添加。':intent.errorCode==='ALREADY_EXISTS'?'Trakt 已有相同记录，已更新本站，未重复添加。':'已核实 Trakt 观看记录，本站时间线、热力图和统计已更新。'}</div>{followUpSyncNote&&<p className="settings-help" role="status">{followUpSyncNote}</p>}{intent.kind==='movie'&&<TicketUploader mediaId={intent.mediaId} currentUrl={uploadedTicket!==undefined?uploadedTicket:(resolveTicketUrl?.(intent.mediaId)??null)} csrf={csrf} onChanged={async nextUrl=>{setUploadedTicket(nextUrl);await onUpdated();}}/>}</>:uncertain?<div className="manual-pending" role="status">结果待核验。本站不会自动重发新增请求，请先核验 Trakt 确认是否已写入；同时可返回继续添加其他作品。</div>:intent.status==='rejected'?<p role="alert">{intent.errorCode==='ABANDONED_BY_USER'?(messages.ABANDONED_BY_USER):`Trakt 未接受这条记录：${messages[intent.errorCode||'']||intent.errorCode}`}</p>:<><label className="manual-confirm"><input type="checkbox" aria-label="确认所选作品与观看时间" checked={confirmed} disabled={busy} onChange={e=>setConfirmed(e.target.checked)}/>我已核对作品{intent.kind==='episode'?'、季、集':''}和观看时间，确认新增到我的 Trakt 历史。</label>{intent.status==='retryable'&&<p role="alert">{messages[intent.errorCode||'']||'上次未完成。再次提交前仍会查询远端确认。'}</p>}<button className="primary-button" disabled={busy||!confirmed} onClick={()=>void submit()} aria-busy={busy}>{busy?<LoaderCircle size={16} className="spin" aria-hidden="true"/>:<Check size={16} aria-hidden="true"/>}{busy?'正在同步到 Trakt…':'确认并同步到 Trakt'}</button></>}
 {uncertain&&<><button className="primary-button" disabled={busy} aria-busy={busy} onClick={()=>void submit(true)}>{busy&&<LoaderCircle size={16} className="spin" aria-hidden="true"/>}{busy?'正在核验…':'核验结果'}</button>{!intent.inProgress&&<button type="button" className="text-button" disabled={busy} onClick={()=>void dismissPendingItem(intent.id)}>隐藏此条提示</button>}</>}
 {checkNotice&&<p className="settings-help" role="status">{checkNotice}</p>}
 {!busy&&<button type="button" className="text-button" onClick={uncertain?()=>{setIntent(null);setError('');setCheckNotice('');}:reset}>{uncertain?'返回继续添加其他作品':success?'添加另一条记录':'重新选择作品或时间'}</button>}
 </>}
 {busy&&!intent&&<p className="settings-help" role="status"><LoaderCircle size={14} className="spin" aria-hidden="true"/>正在查询…</p>}{error&&<p className="login-error" role="alert">{error}</p>}
 </div></Dialog>;
}

type SeasonPreview = {
 plan: { id: string; season: number; number: number; watchedAt: string }[];
 alreadyWatched: number;
 unavailable: number;
 pending: number;
 batchPending?: number;
 token: string;
};

function SeasonBackfill({showId,season,csrf,timezone,busy,setBusy,onUpdated,onReleaseAdded}:{
 showId:string;season:number|'all';csrf:string;timezone:string;busy:boolean;
 setBusy:(value:boolean)=>void;onUpdated:()=>Promise<void>;onReleaseAdded:(message:string,followUp?:ReleaseFollowUp)=>void;
}) {
 const wholeShow=season==='all';
 const [preview,setPreview]=useState<SeasonPreview|null>(null);
 const [notice,setNotice]=useState('');
 const [submitting,setSubmitting]=useState(false);
 const [hidePendingBox,setHidePendingBox]=useState(false);

 async function review() {
  setBusy(true);
  setPreview(null);
  setHidePendingBox(false);
  try {
   setPreview(await api('/api/season-history',csrf,{action:'preview',showId,season},80000) as SeasonPreview);
   setNotice('');
  } catch (error) { setNotice(timeoutMessage(error)); }
  finally { setBusy(false); }
 }

 async function submit() {
  if (!preview?.plan.length || busy) return;
  setBusy(true);
  setSubmitting(true);
  setNotice('');
  setHidePendingBox(false);
  const token=preview.token;
  setPreview(null);
  try {
   const result=await api('/api/season-history',csrf,{action:'confirm',showId,season,token,confirmed:true},90000);
   if(result.accepted>0&&!result.uncertain&&!result.rejected&&!result.unsent&&!result.errorCode){
    onReleaseAdded(`Trakt 已接收 ${result.accepted} 集，档案将同步更新。`);
    return;
   }
   setNotice([
    result.accepted ? `Trakt 已接收 ${result.accepted} 集，已更新或正在同步。` : '',
    result.uncertain ? `${result.uncertain} 集结果待核验。` : '',
    result.rejected ? `${result.rejected} 集被 Trakt 拒绝。` : '',
    result.unsent ? `${result.unsent} 集未提交。` : '',
    result.errorCode && !result.uncertain ? (messages[result.errorCode] || '本轮提交已停止，请重新预览。') : '',
   ].filter(Boolean).join(' '));
   if (result.accepted || result.uncertain) await onUpdated().catch(()=>{});
  } catch (error) {
   const status=(error as {httpStatus?:number})?.httpStatus;
   setNotice(status && status<500 ? timeoutMessage(error) : '结果待核验。请先重新预览，检查 Trakt 和待核验记录。');
  } finally { setSubmitting(false);setBusy(false); }
 }

 async function verifyPending() {
  if (busy) return;
  setBusy(true);
  setNotice('');
  try {
   const res=await api('/api/season-history',csrf,{action:'verify',showId,season},80000) as {confirmedCount:number;preview:SeasonPreview};
   setPreview(res.preview);
   setHidePendingBox(false);
   if (res.confirmedCount > 0) {
    setNotice(`已从 Trakt 核实确认 ${res.confirmedCount} 集并更新本地记录。`);
    await onUpdated().catch(()=>{});
   } else {
    setNotice('暂未在 Trakt 查到这批待核验剧集，已继续保留防重发保护；你可隐藏提示并继续添加其他作品。');
   }
  } catch (error) {
   setNotice(timeoutMessage(error));
  } finally { setBusy(false); }
 }

 const batchPending=preview?.batchPending??0;

 return <div className="add-history-form">
  <button type="button" className="secondary-button" disabled={busy} onClick={()=>void review()}>
   {wholeShow?'按发布日期补录全部已播剧集':notice?'重新预览整季':'按首播时间补录整季'}
  </button>
  {preview&&<>
   <p className="settings-help" role="status">可补录 {preview.plan.length} 集 · 已看 {preview.alreadyWatched} 集 · 未播或缺少首播时间 {preview.unavailable} 集 · 待核验或已有补录草稿 {preview.pending} 集</p>
   {batchPending>0&&!hidePendingBox&&<div className="manual-pending" role="status">
    <p style={{margin:'0 0 8px'}}>当前有 {batchPending} 集处于待核验状态，已保留防重发保护，不会重复提交。</p>
    <div style={{display:'flex',flexWrap:'wrap',gap:'8px'}}>
     <button type="button" className="secondary-button" disabled={busy} onClick={()=>void verifyPending()}>核验 {batchPending} 集待确认记录</button>
     <button type="button" className="text-button" disabled={busy} onClick={()=>setHidePendingBox(true)}>隐藏提示</button>
    </div>
   </div>}
   {preview.plan.length>0&&<>
    <details><summary>查看每集的补录时间（{timezone}）</summary>
     <ol>{preview.plan.map(item=><li key={item.id}>{wholeShow&&`第 ${item.season} 季 · `}第 {item.number} 集 · {localMinute(item.watchedAt,timezone).replace('T',' ')}</li>)}</ol>
    </details>
    <button type="button" className="primary-button" disabled={busy} onClick={()=>void submit()}>确认按首播时间添加 {preview.plan.length} 集</button>
   </>}
  </>}
  {submitting&&<p className="settings-help" role="status">正在提交剧集记录…</p>}
  {notice&&<p className="settings-help" role="status">{notice}</p>}
 </div>;
}
