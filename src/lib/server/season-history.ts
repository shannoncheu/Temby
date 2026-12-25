import { randomUUID } from 'node:crypto';
import { parseFirstAiredMinute, releasedMinuteIso } from '../manual-time';
import { reconcileBatchHistory } from './batch-history-state';
import type { Prisma } from '@prisma/client';
import { db } from './db';
import { acquireOwnerLease, releaseOwnerLease, withOwnerLease } from './lease';
import { decrypt, encrypt, hash } from './crypto';
import { numericId } from './catalog';
import { object, integer, string, id as historyId, normalizeHistory } from './history';
import { accessToken, ownerRead, parseTrakt, readTrakt, traktUserAgent } from './trakt';

const MAX_EPISODES = 400;
const MAX_RAW_EPISODES = 5000;
const PACKET_SIZE = 100;
const PREVIEW_TTL = 10 * 60_000;
const DRAFT_TTL = 30 * 60_000;
const SYNC_LEASE_MS = 10 * 60_000;

export function seasonTarget(input: Record<string, unknown>) {
 const season = input.season;
 if (season === 'all') return { showId: numericId(input.showId), season } as const;
 if (typeof season !== 'number' || !Number.isInteger(season) || season < 0 || season > 999)
  throw new Error('INVALID_INPUT');
 return { showId: numericId(input.showId), season };
}

type Target = ReturnType<typeof seasonTarget>;

export function planSeason(
 data: unknown,
 season: number | 'all',
 watched: Set<string>,
 reserved: Set<string>,
 now: number,
 batchPendingIds: Set<string> = new Set(),
) {
 if (!Array.isArray(data) || !data.length) throw new Error('CATALOG_UNAVAILABLE');
 if (data.length > MAX_RAW_EPISODES) throw new Error('SEASON_TOO_LARGE');
 const ids = new Set<string>(), numbers = new Set<string>();
 const plan = [];
 let alreadyWatched = 0, unavailable = 0, pending = 0, batchPending = 0;
 for (const raw of data) {
  const episode = object(raw), number = integer(episode.number);
  const id = numericId(object(episode.ids).trakt);
  const episodeSeason = integer(episode.season), key = episodeSeason + ':' + number;
  if (number === null || number < 0 || episodeSeason === null || episodeSeason < 0 ||
      (season === 'all' ? episodeSeason === 0 : episodeSeason !== season) || ids.has(id) || numbers.has(key))
   throw new Error('CATALOG_UNAVAILABLE');
  ids.add(id);
  numbers.add(key);
  const normalizedAny = parseFirstAiredMinute(episode.first_aired);
  const released = releasedMinuteIso(episode.first_aired, now);
  const epSlot = 'S' + episodeSeason + 'E' + number;
  if (watched.has(key)) alreadyWatched++;
  else if (
   reserved.has(id) ||
   reserved.has(epSlot) ||
   (normalizedAny && (reserved.has(id + '@' + normalizedAny) || reserved.has(epSlot + '@' + normalizedAny)))
  ) {
   pending++;
   if (batchPendingIds.has(id) || batchPendingIds.has(epSlot)) batchPending++;
  }
  else if (!released) unavailable++;
  else plan.push({ id, season: episodeSeason, number, watchedAt: released });
 }
 if (plan.length > MAX_EPISODES) throw new Error('SEASON_TOO_LARGE');
 plan.sort((a, b) => a.season - b.season || a.number - b.number);
 return { plan, alreadyWatched, unavailable, pending, batchPending };
}

async function loadPlan(ownerId: string, { showId, season }: Target, token: string, deadline: AbortSignal) {
 const [episodes, progress, local, intents] = await Promise.all([
  season === 'all'
   ? readTrakt(`/shows/${showId}/seasons`, token, { extended: 'full,episodes' }, fetch, deadline)
   : readTrakt(`/shows/${showId}/seasons/${season}`, token, { extended: 'full' }, fetch, deadline),
  readTrakt(`/shows/${showId}/progress/watched`, token, { hidden: 'true', specials: 'true' }, fetch, deadline),
  db.watchEvent.findMany({
   where: { ownerId, mediaId: `show:${showId}`, episode: season === 'all' ? { season: { gt: 0 } } : { season } },
   select: { episode: { select: { number: true, season: true } } },
  }),
  db.manualHistoryIntent.findMany({
   where: { ownerId, showTraktId: showId, season: season === 'all' ? { gt: 0 } : season },
   select: { targetTraktId: true, season: true, episode: true, watchedAt: true, status: true, sentAt: true, updatedAt: true },
  }),
 ]);
 const seasons = object(progress.data).seasons;
 if (!Array.isArray(seasons)) throw new Error('CATALOG_UNAVAILABLE');
 const watched = new Set<string>();
 for (const { episode } of local) if (episode) watched.add(episode.season + ':' + episode.number);
 for (const remoteSeason of seasons.map(object)) {
  const seasonNumber = integer(remoteSeason.number);
  if (seasonNumber === null || (season === 'all' ? seasonNumber <= 0 : seasonNumber !== season)) continue;
  if (!Array.isArray(remoteSeason.episodes)) throw new Error('CATALOG_UNAVAILABLE');
  for (const raw of remoteSeason.episodes) {
   const episode = object(raw), number = integer(episode.number);
   if (episode.completed === true && number !== null) watched.add(seasonNumber + ':' + number);
  }
 }
 let episodeRows = episodes.data;
 if (season === 'all') {
  if (!Array.isArray(episodeRows)) throw new Error('CATALOG_UNAVAILABLE');
  episodeRows = episodeRows.map(object).filter(row => (integer(row.number) ?? -1) > 0).flatMap(row => {
   if (row.episodes === undefined || row.episodes === null) {
    const epCount = integer(row.episode_count);
    const airedCount = integer(row.aired_episodes);
    if (epCount === 0 || (epCount === null && airedCount === 0)) return [];
    throw new Error('CATALOG_UNAVAILABLE');
   }
   if (!Array.isArray(row.episodes)) throw new Error('CATALOG_UNAVAILABLE');
   if (row.episodes.some((episode: unknown) => object(episode).season !== row.number)) throw new Error('CATALOG_UNAVAILABLE');
   return row.episodes;
  });
 }
 const expiredCutoff = Date.now() - DRAFT_TTL;
 const activeIntents = intents.filter(row => {
  if (['confirmed', 'rejected', 'superseded'].includes(row.status)) return false;
  if (!row.sentAt && ['draft', 'retryable'].includes(row.status) && row.updatedAt.getTime() < expiredCutoff) return false;
  return true;
 });
 const reserved = new Set(activeIntents.flatMap(row => {
  const ts = row.watchedAt.toISOString();
  const keys = [row.targetTraktId + '@' + ts];
  if (row.sentAt) keys.push(row.targetTraktId);
  if (row.season !== null && row.episode !== null) {
   const slot = 'S' + row.season + 'E' + row.episode;
   keys.push(slot + '@' + ts);
   if (row.sentAt) keys.push(slot);
  }
  return keys;
 }));
 const batchPendingIds = new Set(intents.filter(row => row.status === 'batch_pending').flatMap(row => {
  const keys = [row.targetTraktId];
  if (row.season !== null && row.episode !== null) keys.push('S' + row.season + 'E' + row.episode);
  return keys;
 }));
 return planSeason(episodeRows, season, watched, reserved, Date.now(), batchPendingIds);
}

const fingerprint = (ownerId: string, target: Target, plan: unknown) =>
 hash(JSON.stringify([ownerId, target.showId, target.season, plan]));

export async function previewSeason(ownerId: string, target: Target) {
 const deadline = AbortSignal.timeout(65_000);
 const result = await loadPlan(ownerId, target, await accessToken(ownerId), deadline);
 return { ...result, token: encrypt(JSON.stringify({
  purpose: 'season-history', expires: Date.now() + PREVIEW_TTL,
  fingerprint: fingerprint(ownerId, target, result.plan),
 })) };
}

/**
 * Pulls read-only remote history for a single show, upserts newly imported events locally,
 * and reconciles matching `batch_pending` intents without scanning unrelated account history.
 */
export async function importShowHistory(ownerId: string, showId: string, deadline?: AbortSignal, minImportedAtMs = 0, ownerLease?: Date | null) {
 const showKey = `show:${showId}`;
 let pages = 1, total: number | null = null;
 const seen = new Set<string>();
 const rows: ReturnType<typeof normalizeHistory>[] = [];
 for (let page = 1; page <= pages; page++) {
  const response = await ownerRead(ownerId, `/sync/history/shows/${showId}`, { page: String(page), limit: '100', extended: 'full' }, deadline);
  const count = Number(response.headers.get('X-Pagination-Item-Count'));
  const pageCount = Number(response.headers.get('X-Pagination-Page-Count'));
  if (!Array.isArray(response.data) || !response.headers.has('X-Pagination-Item-Count') ||
      !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(pageCount) ||
      pageCount < 0 || pageCount > 500 || Number(response.headers.get('X-Pagination-Page')) !== page ||
      (total !== null && total !== count)) {
   throw new Error('REMOTE_CHECK_FAILED');
  }
  total = count;
  pages = Math.max(1, pageCount);
  for (const raw of response.data) {
   const eventId = historyId(object(raw).id);
   if (seen.has(eventId)) throw new Error('REMOTE_CHECK_FAILED');
   seen.add(eventId);
   const normalized = normalizeHistory(raw);
   if (normalized.event.mediaId === showKey) rows.push(normalized);
  }
 }
 if (seen.size !== (total ?? 0)) throw new Error('REMOTE_CHECK_FAILED');

 const runTx = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
  ownerLease !== undefined
   ? withOwnerLease(ownerId, ownerLease, fn, { timeout: 30_000, maxWait: 10_000 })
   : db.$transaction(fn, { timeout: 30_000, maxWait: 10_000 });
 if (rows.length === 0) {
  const confirmedCount = await runTx(tx => reconcileBatchHistory(tx, ownerId));
  return { confirmedCount };
 }
 const CHUNK_SIZE = 200;
 const importedStamp = new Date(Math.max(Date.now(), minImportedAtMs));
 let confirmedCount = 0;
 for (let offset = 0; offset < rows.length; offset += CHUNK_SIZE) {
  const chunk = rows.slice(offset, offset + CHUNK_SIZE);
  const isFirst = offset === 0;
  const isLast = offset + CHUNK_SIZE >= rows.length;
  const res = await runTx(async tx => {
   if (isFirst) {
    await tx.media.upsert({ where: { id: rows[0].media.id }, create: rows[0].media, update: {} });
   }
   const episodes = new Map<string, NonNullable<(typeof rows)[number]['episode']>>();
   const eventById = new Map<string, (typeof rows)[number]['event']>();
   for (const r of chunk) {
    if (r.episode) episodes.set(r.episode.id, r.episode);
    eventById.set(r.event.id, r.event);
   }
   const [existingEpisodes, existingEvents] = await Promise.all([
    episodes.size
     ? tx.episode.findMany({ where: { id: { in: [...episodes.keys()] } }, select: { id: true, showId: true, season: true, number: true, title: true, runtime: true } }).then(list => new Map(list.map(e => [e.id, e])))
     : Promise.resolve(new Map<string, { id: string; showId: string; season: number; number: number; title: string | null; runtime: number | null }>()),
    eventById.size
     ? tx.watchEvent.findMany({ where: { ownerId, id: { in: [...eventById.keys()] } }, select: { id: true, watchedAt: true, episodeId: true, action: true } }).then(list => new Map(list.map(e => [e.id, e])))
     : Promise.resolve(new Map<string, { id: string; watchedAt: Date | null; episodeId: string | null; action: string }>()),
   ]);
   const newEpisodes: NonNullable<(typeof rows)[number]['episode']>[] = [];
   const changedEpisodes: NonNullable<(typeof rows)[number]['episode']>[] = [];
   let epArchiveMutated = false;
   for (const ep of episodes.values()) {
    const ex = existingEpisodes.get(ep.id);
    if (!ex) { newEpisodes.push(ep); epArchiveMutated = true; continue; }
    const archiveDiff = ex.showId !== ep.showId || ex.season !== ep.season || ex.number !== ep.number || (ep.runtime != null && ep.runtime !== ex.runtime);
    const titleDiff = ep.title != null && ep.title !== ex.title;
    if (archiveDiff) epArchiveMutated = true;
    if (archiveDiff || titleDiff) {
     changedEpisodes.push(ep);
    }
   }
   if (newEpisodes.length) await tx.episode.createMany({ data: newEpisodes });
   for (const ep of changedEpisodes) {
    await tx.episode.update({ where: { id: ep.id }, data: { ...ep, runtime: ep.runtime ?? undefined, title: ep.title ?? undefined } });
   }
   const newEvents: (typeof rows)[number]['event'][] = [];
   const changedEvents: { event: (typeof rows)[number]['event']; prevWatchedAt: Date | null }[] = [];
   let eventArchiveMutated = false;
   for (const ev of eventById.values()) {
    const existing = existingEvents.get(ev.id);
    if (existing) {
     const prevMs = existing.watchedAt?.getTime() ?? null;
     const nextMs = ev.watchedAt?.getTime() ?? null;
     const archiveDiff = prevMs !== nextMs || existing.episodeId !== ev.episodeId;
     if (archiveDiff) eventArchiveMutated = true;
     if (archiveDiff || existing.action !== ev.action) {
      changedEvents.push({ event: ev, prevWatchedAt: existing.watchedAt });
     }
    } else {
     newEvents.push(ev);
     eventArchiveMutated = true;
    }
   }
   if (newEvents.length) {
    await tx.watchEvent.createMany({ data: newEvents.map(ev => ({ ...ev, ownerId, importedAt: importedStamp })) });
   }
   for (const { event: ev, prevWatchedAt } of changedEvents) {
    await tx.watchEvent.update({ where: { id: ev.id }, data: { watchedAt: ev.watchedAt, episodeId: ev.episodeId, action: ev.action } });
    const prevMin = prevWatchedAt ? parseFirstAiredMinute(prevWatchedAt.toISOString()) : null;
    const nextMin = ev.watchedAt ? parseFirstAiredMinute(ev.watchedAt.toISOString()) : null;
    if (prevMin !== nextMin) {
     await tx.manualHistoryIntent.updateMany({ where: { ownerId, status: 'confirmed', remoteEventId: ev.id }, data: { status: 'superseded', errorCode: 'DATE_CHANGED' } });
    }
   }
   if (epArchiveMutated || eventArchiveMutated) {
    await tx.syncState.updateMany({ where: { ownerId }, data: { dataVersion: { increment: 1 } } });
   }
   return isLast ? await reconcileBatchHistory(tx, ownerId) : 0;
  });
  confirmedCount += res;
 }
 return { confirmedCount };
}

export async function syncShowBatchHistory(ownerId: string, showId: string) {
 if (await db.historyDateEdit.findFirst({ where: { activeOwnerKey: ownerId } })) return { busy: true, confirmedCount: 0 };
 const lease = await acquireOwnerLease(ownerId, SYNC_LEASE_MS);
 if (!lease) return { busy: true, confirmedCount: 0 };
 try {
  const state = await db.syncState.findUnique({ where: { ownerId }, select: { lastSuccessfulAt: true } });
  const { confirmedCount } = await importShowHistory(ownerId, showId, AbortSignal.timeout(45_000), (state?.lastSuccessfulAt?.getTime() ?? 0) + 1, lease);
  return { busy: false, confirmedCount };
 } catch (error) {
  if (error instanceof Error && error.message === 'SYNC_BUSY') return { busy: true, confirmedCount: 0 };
  throw error;
 } finally {
  await releaseOwnerLease(ownerId, lease);
 }
}

type SeasonPreview = Awaited<ReturnType<typeof previewSeason>>;
export async function verifySeasonPending(ownerId: string, target: Target, includePreview?: true): Promise<{ confirmedCount: number; preview: SeasonPreview }>;
export async function verifySeasonPending(ownerId: string, target: Target, includePreview: false): Promise<{ confirmedCount: number }>;
export async function verifySeasonPending(ownerId: string, target: Target, includePreview: boolean): Promise<{ confirmedCount: number; preview?: SeasonPreview }>;
export async function verifySeasonPending(ownerId: string, target: Target, includePreview = true): Promise<{ confirmedCount: number; preview?: SeasonPreview }> {
 if (await db.historyDateEdit.findFirst({ where: { activeOwnerKey: ownerId } })) throw new Error('SYNC_BUSY');
 const lease = await acquireOwnerLease(ownerId, SYNC_LEASE_MS);
 if (!lease) throw new Error('SYNC_BUSY');
 let confirmedCount = 0;
 try {
  const state = await db.syncState.findUnique({ where: { ownerId }, select: { lastSuccessfulAt: true } });
  const res = await importShowHistory(ownerId, target.showId, AbortSignal.timeout(45_000), (state?.lastSuccessfulAt?.getTime() ?? 0) + 1, lease);
  confirmedCount = res.confirmedCount;
 } finally {
  await releaseOwnerLease(ownerId, lease);
 }
 if (!includePreview) return { confirmedCount };
 const preview = await previewSeason(ownerId, target);
 return { confirmedCount, preview };
}

export async function confirmSeason(ownerId: string, target: Target, previewToken: string) {
 const deadline = AbortSignal.timeout(70_000);
 if (process.env.DISABLE_MANUAL_WRITES === 'true') throw new Error('WRITES_DISABLED');
 let preview: Record<string, unknown>;
 try { preview = object(JSON.parse(decrypt(previewToken))); }
 catch { throw new Error('DRAFT_EXPIRED'); }
 if (preview.purpose !== 'season-history' || typeof preview.expires !== 'number' || preview.expires < Date.now())
  throw new Error('DRAFT_EXPIRED');

 const lease = await acquireOwnerLease(ownerId, SYNC_LEASE_MS);
 if (!lease) throw new Error('SYNC_BUSY');
 try {
  if (await db.historyDateEdit.findFirst({ where: { activeOwnerKey: ownerId } })) throw new Error('SYNC_BUSY');
  const token = await accessToken(ownerId);
  const owner = await db.owner.findUniqueOrThrow({ where: { id: ownerId } });
  const settings = object((await readTrakt('/users/settings', token, {}, fetch, deadline)).data);
  const user = object(settings.user);
  if ((string(object(user.ids).uuid) || string(user.uuid)) !== owner.traktUserId) throw new Error('ACCOUNT_NOT_ALLOWED');
  const { plan } = await loadPlan(ownerId, target, token, deadline);
  if (preview.expires < Date.now()) throw new Error('DRAFT_EXPIRED');
  if (preview.fingerprint !== fingerprint(ownerId, target, plan)) throw new Error('SEASON_PLAN_CHANGED');

  let accepted = 0, uncertain = 0, rejected = 0, errorCode: string | null = null;
  for (let offset = 0; offset < plan.length; offset += PACKET_SIZE) {
   if (deadline.aborted) { errorCode = 'SEASON_DEADLINE'; break; }
   const packet = plan.slice(offset, offset + PACKET_SIZE);
   const rows = packet.map(item => ({
    id: randomUUID(), ownerId, kind: 'episode', targetTraktId: item.id,
    showTraktId: target.showId, season: item.season, episode: item.number,
    watchedAt: new Date(item.watchedAt), timezone: 'UTC',
    title: '整季按首播时间补录', status: 'batch_pending', sentAt: new Date(),
   }));
   try {
    await withOwnerLease(ownerId, lease, async tx => {
     if (Date.now() >= lease.getTime() - 30_000) throw new Error('SYNC_BUSY');
     const expiredCutoff = new Date(Date.now() - DRAFT_TTL);
     await tx.manualHistoryIntent.deleteMany({
      where: {
       ownerId,
       kind: 'episode',
       AND: [
        {
         OR: [
          { status: { in: ['confirmed', 'rejected', 'superseded'] } },
          { status: { in: ['draft', 'retryable'] }, sentAt: null, updatedAt: { lt: expiredCutoff } },
         ],
        },
        { OR: rows.map(row => ({ targetTraktId: row.targetTraktId, watchedAt: row.watchedAt })) },
       ],
      },
     });
     await tx.manualHistoryIntent.createMany({ data: rows });
    });
   } catch (error) {
    if (!accepted) throw error;
    errorCode = 'SEASON_BATCH_STOPPED';
    break;
   }

   const release = (ids: string[]) => withOwnerLease(ownerId, lease, tx =>
    tx.manualHistoryIntent.deleteMany({
     where: { ownerId, status: 'batch_pending', id: { in: ids } },
    }),
   );
   let sentAttempted = false;
   try {
    if (deadline.aborted) {
     await release(rows.map(row => row.id));
     errorCode = 'SEASON_DEADLINE';
     break;
    }
    sentAttempted = true;
    const response = await fetch('https://api.trakt.tv/sync/history', {
     method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.any([deadline, AbortSignal.timeout(25_000)]),
     headers: {
      'Content-Type': 'application/json', 'User-Agent': traktUserAgent(),
      'trakt-api-version': '2', 'trakt-api-key': process.env.TRAKT_CLIENT_ID || '',
      Authorization: `Bearer ${token}`,
     },
     body: JSON.stringify({ episodes: packet.map(item => ({
      ids: { trakt: Number(item.id) }, watched_at: item.watchedAt,
     })) }),
    });
    if ([400, 401, 403, 404, 420, 429].includes(response.status)) {
     await release(rows.map(row => row.id));
     rejected += packet.length;
     errorCode = `TRAKT_HTTP_${response.status}`;
     break;
    }
    if (!response.ok) throw new Error('WRITE_OUTCOME_UNKNOWN');
    const body = object(parseTrakt(await response.text()));
    const added = integer(object(body.added).episodes);
    const missing = object(body.not_found).episodes;
    const missingIds = new Set(Array.isArray(missing) ? missing.map(row => String(object(object(row).ids).trakt)) : []);
    const rejectedRows = rows.filter(row => missingIds.has(row.targetTraktId));
    if (added === null || added < 0 || added + rejectedRows.length !== packet.length || missingIds.size !== rejectedRows.length)
     throw new Error('WRITE_OUTCOME_UNKNOWN');
    if (rejectedRows.length) await release(rejectedRows.map(row => row.id));
    accepted += added;
    rejected += rejectedRows.length;
    if (rejectedRows.length) { errorCode = 'ITEM_NOT_FOUND'; break; }
   } catch (err) {
    if (err instanceof Error && err.message === 'SYNC_BUSY' && !sentAttempted) {
     if (!accepted) throw err;
     errorCode = 'SEASON_BATCH_STOPPED';
     break;
    }
    uncertain = packet.length;
    errorCode = 'WRITE_OUTCOME_UNKNOWN';
    break;
   }
  }
  if (accepted > 0 && !deadline.aborted) {
   try {
    const curState = await db.syncState.findUnique({ where: { ownerId }, select: { lastSuccessfulAt: true } });
    await importShowHistory(ownerId, target.showId, AbortSignal.any([deadline, AbortSignal.timeout(15_000)]), (curState?.lastSuccessfulAt?.getTime() ?? 0) + 1, lease);
   } catch {}
  }
  if (accepted > 0 || uncertain > 0) {
   // Schedule an incremental follow-up check while preserving lastReconciledAt to avoid full account rescans.
   await withOwnerLease(ownerId, lease, tx =>
    tx.syncState.update({
     where: { ownerId },
     data: { lastCheckedAt: null, runId: null, completedPage: 0, completedCount: 0, expectedCount: null, mode: 'recent', errorCode: null, status: 'pending' },
    }),
   ).catch(err => {
    if (!(err instanceof Error && err.message === 'SYNC_BUSY')) throw err;
   });
  }
  return { accepted, uncertain, rejected, unsent: plan.length - accepted - uncertain - rejected, errorCode };
 } finally {
  await releaseOwnerLease(ownerId, lease);
 }
}
