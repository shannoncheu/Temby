import type { Prisma } from '@prisma/client';
import { minuteIso } from '../manual-time';

type CandidateEvent = { id: string; importedAt: Date };

export async function reconcileBatchHistory(tx: Prisma.TransactionClient, ownerId: string) {
 const pending = await tx.manualHistoryIntent.findMany({
  where: { ownerId, status: { in: ['batch_pending', 'uncertain'] } },
  select: { id: true, kind: true, targetTraktId: true, showTraktId: true, season: true, episode: true, watchedAt: true },
  orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
 });
 if (!pending.length) return 0;

 const mediaIds = [...new Set(pending.map(i => (i.kind === 'movie' ? `movie:${i.targetTraktId}` : `show:${i.showTraktId}`)))];
 const events = await tx.watchEvent.findMany({
  where: { ownerId, mediaId: { in: mediaIds }, watchedAt: { not: null } },
  select: { id: true, mediaId: true, episodeId: true, watchedAt: true, importedAt: true, episode: { select: { season: true, number: true } } },
  orderBy: [{ importedAt: 'asc' }, { id: 'asc' }],
 });
 if (!events.length) return 0;

 const claimedEventIds = new Set<string>();
 for (let i = 0; i < events.length; i += 500) {
  const sliceIds = events.slice(i, i + 500).map(e => e.id);
  const existingClaims = await tx.manualHistoryIntent.findMany({
   where: { ownerId, status: 'confirmed', remoteEventId: { in: sliceIds } },
   select: { remoteEventId: true },
  });
  for (const row of existingClaims) {
   if (row.remoteEventId) claimedEventIds.add(row.remoteEventId);
  }
 }

 const byKey = new Map<string, CandidateEvent[]>();
 const bySlot = new Map<string, CandidateEvent[]>();
 for (const ev of events) {
  if (!ev.watchedAt) continue;
  const min = minuteIso(ev.watchedAt.toISOString());
  const entry: CandidateEvent = { id: ev.id, importedAt: ev.importedAt };
  const key = `${ev.mediaId}|${ev.episodeId ?? ''}|${min}`;
  const keyList = byKey.get(key);
  if (keyList) keyList.push(entry);
  else byKey.set(key, [entry]);
  if (ev.episode) {
   const slotKey = `${ev.mediaId}|S${ev.episode.season}E${ev.episode.number}|${min}`;
   const slotList = bySlot.get(slotKey);
   if (slotList) slotList.push(entry);
   else bySlot.set(slotKey, [entry]);
  }
 }

 const matched: { intentId: string; event: CandidateEvent }[] = [];
 const unmatched: typeof pending = [];

 // Pass 1: exact Trakt ID + minute match takes priority and reserves the remote event.
 for (const intent of pending) {
  const mediaId = intent.kind === 'movie' ? `movie:${intent.targetTraktId}` : `show:${intent.showTraktId}`;
  const min = minuteIso(intent.watchedAt.toISOString());
  const key = `${mediaId}|${intent.kind === 'episode' ? intent.targetTraktId : ''}|${min}`;
  const exactHit = (byKey.get(key) ?? []).find(ev => !claimedEventIds.has(ev.id));
  if (exactHit) {
   claimedEventIds.add(exactHit.id);
   matched.push({ intentId: intent.id, event: exactHit });
  } else {
   unmatched.push(intent);
  }
 }

 // Pass 2: slot fallback (show + season + episode + minute) only when strictly 1-to-1 unambiguous.
 const fallbackGroups = new Map<string, typeof pending>();
 for (const intent of unmatched) {
  if (intent.kind !== 'episode' || !intent.showTraktId || intent.season === null || intent.episode === null) continue;
  const min = minuteIso(intent.watchedAt.toISOString());
  const slotKey = `show:${intent.showTraktId}|S${intent.season}E${intent.episode}|${min}`;
  const list = fallbackGroups.get(slotKey);
  if (list) list.push(intent);
  else fallbackGroups.set(slotKey, [intent]);
 }
 for (const [slotKey, slotIntents] of fallbackGroups) {
  if (slotIntents.length !== 1) continue;
  const unclaimed = (bySlot.get(slotKey) ?? []).filter(ev => !claimedEventIds.has(ev.id));
  if (unclaimed.length !== 1) continue;
  claimedEventIds.add(unclaimed[0].id);
  matched.push({ intentId: slotIntents[0].id, event: unclaimed[0] });
 }

 const now = new Date();
 let confirmed = 0;
 for (const { intentId, event } of matched) {
  const updated = await tx.manualHistoryIntent.updateMany({
   where: { id: intentId, status: { in: ['batch_pending', 'uncertain'] } },
   data: { status: 'confirmed', remoteEventId: event.id, confirmedAt: event.importedAt, updatedAt: now, errorCode: null, leaseExpiresAt: null },
  });
  confirmed += updated.count;
 }
 return confirmed;
}
