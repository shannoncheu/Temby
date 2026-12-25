import type { ArchiveData } from './archive-data';
import type { WatchEvent, Work } from './archive';
import type { ManualIntentView } from './catalog-types';
import { isAbortError, timeoutMessage } from './client-fetch';

export function indexWatches(events: WatchEvent[]) {
 const index=new Map<string,{count:number;uniqueEpisodes:number;regularUniqueEpisodes:number;events:WatchEvent[]}>(),episodes=new Map<string,Set<string>>(),regularEpisodes=new Map<string,Set<string>>();
 for(const event of events){let entry=index.get(event.workId);if(!entry){entry={count:0,uniqueEpisodes:0,regularUniqueEpisodes:0,events:[]};index.set(event.workId,entry);episodes.set(event.workId,new Set());regularEpisodes.set(event.workId,new Set());}entry.count++;entry.events.push(event);const epKey=`${event.season}:${event.episode}`;const seen=episodes.get(event.workId)!;seen.add(epKey);entry.uniqueEpisodes=seen.size;if((event.season??1)>0){const reg=regularEpisodes.get(event.workId)!;reg.add(epKey);entry.regularUniqueEpisodes=reg.size;}}
 return index;
}

export function computeShowProgress(
  work: Work,
  entry?: { count: number; uniqueEpisodes: number; regularUniqueEpisodes?: number; events: WatchEvent[] }
) {
  const aired = work.airedEpisodes && work.airedEpisodes > 0 ? work.airedEpisodes : null;
  const watched = aired !== null ? (entry ? (entry.regularUniqueEpisodes ?? entry.uniqueEpisodes) : 0) : (entry?.uniqueEpisodes ?? 0);
  const total = aired !== null ? Math.max(aired, watched) : null;
  const unwatched = aired !== null && watched < aired ? aired - watched : 0;
  const percent = total
    ? unwatched > 0
      ? watched > 0
        ? Math.min(96, Math.max(4, Math.round((watched / total) * 100)))
        : 0
      : 100
    : watched > 0
      ? 100
      : 0;
  return {
    watched,
    aired,
    total,
    unwatched,
    percent,
    latest: entry?.events[0] ?? null,
    count: entry?.count ?? 0,
  };
}

function sameFlatRecord(a:object,b:object):boolean{
 if(a===b)return true;
 const ka=Object.keys(a),kb=Object.keys(b);
 if(ka.length!==kb.length)return false;
 const ra=a as Record<string,unknown>,rb=b as Record<string,unknown>;
 for(let i=0;i<ka.length;i++){
  const k=ka[i];
  if(!Object.prototype.hasOwnProperty.call(rb,k)||!Object.is(ra[k],rb[k]))return false;
 }
 return true;
}

function sameEvent(a: WatchEvent, b: WatchEvent): boolean {
 return (
  a === b ||
  (a.id === b.id &&
   a.workId === b.workId &&
   a.watchedAt === b.watchedAt &&
   Object.is(a.season, b.season) &&
   Object.is(a.episode, b.episode) &&
   Object.is(a.runtime, b.runtime))
 );
}

function sameWork(a: Work, b: Work): boolean {
 return (
  a === b ||
  (a.id === b.id &&
   a.title === b.title &&
   a.originalTitle === b.originalTitle &&
   Object.is(a.year, b.year) &&
   a.kind === b.kind &&
   a.poster === b.poster &&
   Object.is(a.runtime, b.runtime) &&
   Object.is(a.rating, b.rating) &&
   a.description === b.description &&
   Object.is(a.season, b.season) &&
   Object.is(a.episode, b.episode) &&
   Object.is(a.airedEpisodes, b.airedEpisodes) &&
   Object.is(a.ticketStub, b.ticketStub))
 );
}

function sameList<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): boolean {
 if (a === b) return true;
 if (a.length !== b.length) return false;
 for (let i = 0; i < a.length; i++) {
  if (!eq(a[i], b[i])) return false;
 }
 return true;
}

export function reconcileArchive(previous:ArchiveData,next:ArchiveData):ArchiveData{
 const events=sameList(previous.events,next.events,sameEvent)?previous.events:next.events;
 const works=sameList(previous.works,next.works,sameWork)?previous.works:next.works;
 const owner=sameFlatRecord(previous.owner,next.owner)?previous.owner:next.owner;
 const sync=sameFlatRecord(previous.sync,next.sync)?previous.sync:next.sync;
 const merged={...next,events,works,owner,sync};
 const keys=Object.keys(merged) as (keyof ArchiveData)[];
 return keys.length===Object.keys(previous).length&&keys.every(key=>merged[key]===previous[key])?previous:merged;
}

/**
 * Filters timeline watch events while skipping any record whose Work metadata is absent
 * so an inconsistent snapshot can never crash UI rendering or search.
 */
export function filterTimelineEvents(
  yearEvents: WatchEvent[],
  lookup: Map<string, Work>,
  eventDayKeys: Map<string, string>,
  opts: { filter: string; query: string; fromDate: string; toDate: string; historyOrder: string }
): WatchEvent[] {
  const q = opts.query.toLowerCase();
  return yearEvents
    .filter(e => {
      const w = lookup.get(e.workId);
      if (!w) return false;
      const key = eventDayKeys.get(e.id) ?? 'unknown';
      return (
        ((!opts.fromDate && !opts.toDate) ||
          (key !== 'unknown' && (!opts.fromDate || key >= opts.fromDate) && (!opts.toDate || key <= opts.toDate))) &&
        (opts.filter === '全部' || (opts.filter === '电影' ? w.kind === 'movie' : w.kind === 'episode')) &&
        (!q || `${w.title} ${w.originalTitle}`.toLowerCase().includes(q))
      );
    })
    .sort((a, b) => {
      const av = a.watchedAt ?? '';
      const bv = b.watchedAt ?? '';
      if (av === bv) return 0;
      return opts.historyOrder === 'asc' ? (av < bv ? -1 : 1) : (bv < av ? -1 : 1);
    });
}

/**
 * Filters and sorts distinct poster-wall works safely when any Work entry is missing from lookup.
 */
export function filterPosterEvents(
  recent: WatchEvent[],
  lookup: Map<string, Work>,
  watchIndex: Map<string, { count: number; uniqueEpisodes: number; events: WatchEvent[] }>,
  opts: { libraryKind: 'movie' | 'episode' | null; query: string; sort: string }
): WatchEvent[] {
  const q = opts.query.toLowerCase();
  return recent
    .filter(e => {
      const w = lookup.get(e.workId);
      if (!w) return false;
      return (!opts.libraryKind || w.kind === opts.libraryKind) && (!q || `${w.title} ${w.originalTitle}`.toLowerCase().includes(q));
    })
    .sort((a, b) =>
      opts.sort === 'year'
        ? (lookup.get(b.workId)?.year ?? 0) - (lookup.get(a.workId)?.year ?? 0)
        : opts.sort === 'count'
          ? (watchIndex.get(b.workId)?.count ?? 0) - (watchIndex.get(a.workId)?.count ?? 0)
          : 0
    );
}

export type ManualSyncPhase = 'idle' | 'submitting' | 'submitted' | 'unchanged' | 'complete' | 'failed' | 'unconfirmed' | 'idle_unconfirmed';

export interface PendingSyncCheck {
  mode: 'latest' | 'full';
  baselineCheckedAt: string | null;
  baselineSuccessfulAt: string | null;
  sawActive: boolean;
  startedAt?: number;
  wasBusy?: boolean;
  lastProgressAt?: number;
  progressKey?: string;
  pollFailures?: number;
}

export interface SyncStatusDisplay {
  active: boolean;
  tone: 'idle' | 'syncing' | 'failed';
  headline: string;
  detail: string;
  buttonLabel: string;
  toast: string;
}

/**
 * Resolves a queued (HTTP 202) manual sync check only after backend state advances beyond
 * the pre-request baseline, with bounded timeouts if the background task never starts.
 */
export function syncProgressKey(sync: ArchiveData['sync']): string {
  return [
    sync.status,
    sync.mode ?? '',
    sync.completedPage,
    sync.completedCount,
    sync.expectedCount ?? '',
    sync.lastCheckedAt ?? '',
    sync.lastSuccessfulAt ?? '',
    sync.lastReconciledAt ?? '',
    sync.errorCode ?? '',
    sync.dateEditPaused ? '1' : '0',
    sync.dateEditStatus ?? '',
    sync.dateEditCompleted ?? 0,
    sync.dateEditTotal ?? 0,
  ].join('|');
}

export function evaluateSyncWatchdog(opts: {
  pending: PendingSyncCheck | null;
  sync: ArchiveData['sync'];
  lastProgressAt: number;
  pollFailures: number;
  now?: number;
}): { exitToUnconfirmed: boolean } {
  const now = opts.now ?? Date.now();
  if (opts.pollFailures >= 3) {
    return { exitToUnconfirmed: true };
  }
  if (opts.pending !== null && opts.sync.status !== 'running' && opts.sync.status !== 'pending') {
    const waitLimitMs = opts.pending.wasBusy ? 15_000 : 25_000;
    if (now - (opts.pending.startedAt ?? opts.lastProgressAt) >= waitLimitMs) {
      return { exitToUnconfirmed: true };
    }
  }
  if (opts.sync.status === 'running' || opts.sync.status === 'pending') {
    const stallLimitMs = opts.sync.status === 'running' ? 45_000 : opts.sync.errorCode === 'SYNC_BATCH_LIMIT' ? 80_000 : 25_000;
    if (now - opts.lastProgressAt >= stallLimitMs) {
      return { exitToUnconfirmed: true };
    }
  }
  return { exitToUnconfirmed: false };
}

export function evaluatePendingSync(
  pending: PendingSyncCheck,
  latestSync: ArchiveData['sync'],
  now = Date.now()
): { done: false; nextPending: PendingSyncCheck; outcome: null } | { done: true; nextPending: null; outcome: 'unchanged' | 'complete' | 'failed' | 'unconfirmed' } {
  if (latestSync.dateEditPaused) {
    return { done: true, nextPending: null, outcome: 'failed' };
  }
  const nextKey = syncProgressKey(latestSync);
  const progressed = !!pending.progressKey && nextKey !== pending.progressKey;
  const lastProgressAt = progressed ? now : (pending.lastProgressAt ?? pending.startedAt ?? now);

  if (latestSync.status === 'running' || latestSync.status === 'pending') {
    const stallLimitMs = latestSync.status === 'running' ? 45_000 : latestSync.errorCode === 'SYNC_BATCH_LIMIT' ? 80_000 : 25_000;
    if (now - lastProgressAt >= stallLimitMs) {
      return { done: true, nextPending: null, outcome: 'unconfirmed' };
    }
    return {
      done: false,
      nextPending: { ...pending, sawActive: true, lastProgressAt, progressKey: nextKey, pollFailures: 0 },
      outcome: null,
    };
  }
  const checkedAdvanced = !!latestSync.lastCheckedAt && latestSync.lastCheckedAt !== pending.baselineCheckedAt;
  const successfulAdvanced = !!latestSync.lastSuccessfulAt && latestSync.lastSuccessfulAt !== pending.baselineSuccessfulAt;
  if (!checkedAdvanced && !successfulAdvanced && !pending.sawActive) {
    const startedAt = pending.startedAt ?? now;
    const waitLimitMs = pending.wasBusy ? 15_000 : 25_000;
    if (now - startedAt >= waitLimitMs) {
      return { done: true, nextPending: null, outcome: 'unconfirmed' };
    }
    return {
      done: false,
      nextPending: progressed ? { ...pending, lastProgressAt, progressKey: nextKey, pollFailures: 0 } : pending,
      outcome: null,
    };
  }
  if (latestSync.status === 'failed') {
    return { done: true, nextPending: null, outcome: 'failed' };
  }
  if (successfulAdvanced) {
    return { done: true, nextPending: null, outcome: 'complete' };
  }
  if (checkedAdvanced) {
    return { done: true, nextPending: null, outcome: 'unchanged' };
  }
  // busy or previously active transition ended in complete without advancing any observable timestamp
  const startedAt = pending.startedAt ?? lastProgressAt;
  const waitLimitMs = pending.wasBusy ? 15_000 : 25_000;
  if (now - startedAt >= waitLimitMs) {
    return { done: true, nextPending: null, outcome: 'unconfirmed' };
  }
  return {
    done: false,
    nextPending: { ...pending, lastProgressAt, progressKey: nextKey, pollFailures: 0 },
    outcome: null,
  };
}

export interface SyncBaseline {
  baselineCheckedAt: string | null;
  baselineSuccessfulAt: string | null;
}

export type RequeryResolution =
  | { kind: 'running'; nextPending: PendingSyncCheck; refreshArchive: boolean }
  | { kind: 'resolved'; phase: 'complete' | 'unchanged' | 'failed' | 'idle_unconfirmed'; refreshArchive: boolean }
  | { kind: 'unconfirmed'; stalledKey: string };

export function isRequerySyncState(phase: ManualSyncPhase, stalled: boolean): boolean {
  return phase !== 'submitting' && (phase === 'unconfirmed' || stalled);
}

/**
 * Resolves a manual GET /api/sync requery (or passive refresh while unconfirmed) using strict
 * baseline progression so idle/unchanged responses never falsely claim completion.
 */
export function resolveUnconfirmedSyncPoll(
  baseline: SyncBaseline,
  stalledKey: string | null,
  latestSync: ArchiveData['sync'],
  now = Date.now(),
  opts?: { manualRequery?: boolean }
): RequeryResolution {
  const nextKey = syncProgressKey(latestSync);
  const checkedAdvanced = !!latestSync.lastCheckedAt && latestSync.lastCheckedAt !== baseline.baselineCheckedAt;
  const successfulAdvanced = !!latestSync.lastSuccessfulAt && latestSync.lastSuccessfulAt !== baseline.baselineSuccessfulAt;

  if (latestSync.dateEditPaused) {
    return { kind: 'resolved', phase: 'failed', refreshArchive: true };
  }
  if (latestSync.status === 'running') {
    return {
      kind: 'running',
      nextPending: {
        mode: latestSync.mode === 'full' || latestSync.mode?.startsWith('full:') ? 'full' : 'latest',
        baselineCheckedAt: baseline.baselineCheckedAt,
        baselineSuccessfulAt: baseline.baselineSuccessfulAt,
        sawActive: true,
        startedAt: now,
        lastProgressAt: now,
        progressKey: nextKey,
        pollFailures: 0,
      },
      refreshArchive: successfulAdvanced,
    };
  }
  if (latestSync.status === 'pending') {
    if (stalledKey !== null && nextKey !== stalledKey) {
      return {
        kind: 'running',
        nextPending: {
          mode: latestSync.mode === 'full' ? 'full' : 'latest',
          baselineCheckedAt: baseline.baselineCheckedAt,
          baselineSuccessfulAt: baseline.baselineSuccessfulAt,
          sawActive: true,
          startedAt: now,
          lastProgressAt: now,
          progressKey: nextKey,
          pollFailures: 0,
        },
        refreshArchive: false,
      };
    }
    if (opts?.manualRequery && !latestSync.leaseActive &&
        latestSync.dateEditStatus !== 'queued' && latestSync.dateEditStatus !== 'running') {
      return { kind: 'resolved', phase: 'idle_unconfirmed', refreshArchive: false };
    }
    return { kind: 'unconfirmed', stalledKey: nextKey };
  }
  if (latestSync.status === 'failed') {
    if (checkedAdvanced || (stalledKey !== null && nextKey !== stalledKey)) {
      return { kind: 'resolved', phase: 'failed', refreshArchive: successfulAdvanced };
    }
    if (opts?.manualRequery && !latestSync.leaseActive &&
        latestSync.dateEditStatus !== 'queued' && latestSync.dateEditStatus !== 'running') {
      return { kind: 'resolved', phase: 'idle_unconfirmed', refreshArchive: false };
    }
    return { kind: 'unconfirmed', stalledKey: nextKey };
  }
  if (successfulAdvanced) {
    return { kind: 'resolved', phase: 'complete', refreshArchive: true };
  }
  if (checkedAdvanced) {
    return { kind: 'resolved', phase: 'unchanged', refreshArchive: false };
  }
  const backendConfirmedIdle =
    latestSync.status !== 'running' &&
    latestSync.status !== 'pending' &&
    !latestSync.leaseActive &&
    latestSync.dateEditStatus !== 'queued' &&
    latestSync.dateEditStatus !== 'running';
  if (opts?.manualRequery && backendConfirmedIdle) {
    return { kind: 'resolved', phase: 'idle_unconfirmed', refreshArchive: false };
  }
  return { kind: 'unconfirmed', stalledKey: nextKey };
}

function formatSyncCounts(sync: ArchiveData['sync']) {
  if (sync.expectedCount !== null && sync.expectedCount !== undefined) {
    return `${sync.completedCount} / ${sync.expectedCount}`;
  }
  return sync.completedCount > 0 ? `${sync.completedCount} 条` : '';
}

/**
 * Formats live sync progress and outcome labels consistently across sidebar, actions, and settings.
 */
export function formatSyncDisplay(
  sync: ArchiveData['sync'],
  phase: ManualSyncPhase,
  pending: PendingSyncCheck | null,
  formatDate: (iso: string) => string,
  stalled = false
): SyncStatusDisplay {
  if (phase === 'submitting') {
    return {
      active: true,
      tone: 'syncing',
      headline: '正在检查 Trakt',
      detail: '正在检查 Trakt',
      buttonLabel: '正在检查 Trakt',
      toast: '正在检查 Trakt',
    };
  }
  if (phase === 'unconfirmed' || stalled) {
    const counts = formatSyncCounts(sync);
    const detail = sync.status === 'running'
      ? `暂未确认同步结果 · 后台仍在同步${counts ? `（${counts}）` : ''}，可重新查询`
      : sync.status === 'pending'
        ? '暂未确认同步结果 · 后台等待同步，可重新查询'
        : '暂未确认同步结果，可重新查询';
    return {
      active: false,
      tone: 'failed',
      headline: '暂未确认同步结果',
      detail,
      buttonLabel: '重新查询',
      toast: '暂未确认同步结果',
    };
  }
  if (phase === 'idle_unconfirmed') {
    return {
      active: false,
      tone: 'failed',
      headline: '暂未确认上次同步结果',
      detail: '后台当前空闲，未确认上次同步结果；可重新同步或完整校对',
      buttonLabel: '同步最新记录',
      toast: '暂未确认上次同步结果，后台当前空闲',
    };
  }
  if (pending !== null && sync.status !== 'running' && (!pending.sawActive || sync.status !== 'pending')) {
    return {
      active: true,
      tone: 'syncing',
      headline: '正在检查 Trakt',
      detail: '已提交，正在检查 Trakt',
      buttonLabel: '已提交',
      toast: '已提交，正在检查 Trakt',
    };
  }
  if (sync.status === 'running') {
    const counts = formatSyncCounts(sync);
    const isResumed = !!sync.mode?.includes(':resumed');
    const isFull = sync.mode === 'full' || !!sync.mode?.startsWith('full:');
    const base = isResumed ? '正在继续上次同步' : isFull ? '正在完整校对' : '正在同步近期记录';
    const text = counts ? `${base} · ${counts}` : base;
    return {
      active: true,
      tone: 'syncing',
      headline: base,
      detail: text,
      buttonLabel: text,
      toast: '',
    };
  }
  if (sync.status === 'pending') {
    if (sync.errorCode === 'SYNC_BATCH_LIMIT') {
      const counts = formatSyncCounts(sync);
      return {
        active: true,
        tone: 'syncing',
        headline: '等待继续同步',
        detail: counts ? `已分段同步 ${counts}，等待后台继续同步` : '等待后台继续同步',
        buttonLabel: counts ? `等待继续同步 · ${counts}` : '等待继续同步',
        toast: '',
      };
    }
    if (sync.mode === 'recent') {
      const manualDetail = sync.pendingManualKind
        ? `${sync.pendingManualKind === 'episode' ? '记录' : '电影'}已添加，正在后台校对近期记录`
        : '准备同步近期记录';
      return {
        active: true,
        tone: 'syncing',
        headline: '正在检查 Trakt',
        detail: manualDetail,
        buttonLabel: '正在同步近期记录',
        toast: '',
      };
    }
    return {
      active: true,
      tone: 'syncing',
      headline: '正在完整校对',
      detail: '准备完整校对全部历史',
      buttonLabel: '正在完整校对',
      toast: '',
    };
  }
  if (sync.status === 'failed') {
    if (sync.errorCode === 'HISTORY_CHANGED') {
      const detail = sync.pendingManualKind
        ? `${sync.pendingManualKind === 'episode' ? '记录' : '电影'}已添加，Trakt 历史正在变化，将自动重试校对`
        : 'Trakt 历史正在变化，将自动重试校对';
      return {
        active: false,
        tone: 'failed',
        headline: '等待自动重试校对',
        detail,
        buttonLabel: '同步最新记录',
        toast: phase === 'failed' ? detail : '',
      };
    }
    const counts = formatSyncCounts(sync);
    const meta = [sync.errorCode, counts].filter(Boolean).join(' · ');
    const detail = meta ? `同步失败，稍后重试 · ${meta}` : '同步失败，稍后重试';
    return {
      active: false,
      tone: 'failed',
      headline: '同步失败，稍后重试',
      detail,
      buttonLabel: '同步最新记录',
      toast: phase === 'failed' ? detail : '',
    };
  }
  if (phase === 'failed') {
    return {
      active: false,
      tone: 'failed',
      headline: '同步请求未完成',
      detail: sync.lastSuccessfulAt ? `请求未完成 · 最近 ${formatDate(sync.lastSuccessfulAt)}` : '本次同步请求未完成，请稍后重试',
      buttonLabel: '同步最新记录',
      toast: '本次同步请求未完成，请稍后重试',
    };
  }
  if (phase === 'unchanged') {
    return {
      active: false,
      tone: 'idle',
      headline: '已是最新',
      detail: sync.lastCheckedAt ? `已是最新 · ${formatDate(sync.lastCheckedAt)}` : '已是最新',
      buttonLabel: '同步最新记录',
      toast: '已是最新',
    };
  }
  return {
    active: false,
    tone: 'idle',
    headline: '云端已同步',
    detail: sync.lastSuccessfulAt ? `最近 ${formatDate(sync.lastSuccessfulAt)}` : '等待首次完整同步',
    buttonLabel: '同步最新记录',
    toast: phase === 'complete' ? '同步完成' : '',
  };
}

/**
 * Submits a manual history confirm/check request and, on timeout or ambiguous transport errors,
 * runs read-only verification before deciding whether the user may retry—preventing duplicate writes.
 */
function verifiedManualIntent(intent: ManualIntentView): ManualIntentView {
  if (intent.status === 'confirmed' || intent.status === 'rejected') return intent;
  if (intent.status === 'retryable' && !intent.sent && !intent.inProgress) return intent;
  return { ...intent, status: 'uncertain' };
}

export async function submitManualHistoryWithVerify(
  intent: ManualIntentView,
  checkOnly: boolean,
  confirmed: boolean,
  callApi: (opts: { body?: unknown; id?: string; timeoutMs?: number }) => Promise<{ intent: ManualIntentView }>
): Promise<{ intent: ManualIntentView; confirmed: boolean; error: string }> {
  try {
    const data = await callApi({
      body: { action: checkOnly ? 'check' : 'confirm', id: intent.id, confirmed: !checkOnly && confirmed },
      timeoutMs: 45000,
    });
    const result = checkOnly || data.intent.inProgress ? verifiedManualIntent(data.intent) : data.intent;
    return { intent: result, confirmed: result.status === 'confirmed', error: '' };
  } catch (error) {
    const err = error as Error & { httpStatus?: number };
    if (err.httpStatus === 400) {
      return { intent: checkOnly ? { ...intent, status: 'uncertain' } : intent, confirmed: false, error: timeoutMessage(error) };
    }
    try {
      const latest = (await callApi({ id: intent.id, timeoutMs: 20000 })).intent;
      if (latest.status === 'confirmed') {
        return { intent: latest, confirmed: true, error: '' };
      }
      if (!checkOnly) {
        const checked = (await callApi({ body: { action: 'check', id: intent.id }, timeoutMs: 30000 })).intent;
        const result = verifiedManualIntent(checked);
        if (result.status === 'confirmed') {
          return { intent: result, confirmed: true, error: '' };
        }
        if (result.status === 'retryable' || result.status === 'rejected') {
          return {
            intent: result,
            confirmed: false,
            error: result.status === 'retryable' && isAbortError(error)
              ? '请求超时，已核实未写入 Trakt，请确认后重试。'
              : '',
          };
        }
        return { intent: result, confirmed: false, error: '' };
      }
      return {
        intent: { ...latest, status: 'uncertain' },
        confirmed: false,
        error: '核验请求超时或失败，请稍后再试。',
      };
    } catch {
      return {
        intent: { ...intent, status: 'uncertain' },
        confirmed: false,
        error: checkOnly ? '核验请求超时或失败，请稍后再试。' : '',
      };
    }
  }
}
