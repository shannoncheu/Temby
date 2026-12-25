import type { Prisma } from '@prisma/client';
import { minuteIso } from '../manual-time';

export async function reconcileBatchHistory(tx: Prisma.TransactionClient, ownerId: string) {
 const pending = await tx.manualHistoryIntent.findMany({
  where: { ownerId, status: { in: ['batch_pending', 'uncertain'] } },
  select: { id: true, kind: true, targetTraktId: true, showTraktId: true, watchedAt: true },
 });
 if (!pending.length) return 0;

 const mediaIds = [...new Set(pending.map(i => (i.kind === 'movie' ? `movie:${i.targetTraktId}` : `show:${i.showTraktId}`)))];
 const events = await tx.watchEvent.findMany({
  where: { ownerId, mediaId: { in: mediaIds }, watchedAt: { not: null } },
  select: { id: true, mediaId: true, episodeId: true, watchedAt: true, importedAt: true },
  orderBy: [{ importedAt: 'asc' }, { id: 'asc' }],
 });

 const byKey = new Map<string, { id: string; importedAt: Date }>();
 for (const ev of events) {
  if (!ev.watchedAt) continue;
  const key = `${ev.mediaId}|${ev.episodeId ?? ''}|${minuteIso(ev.watchedAt.toISOString())}`;
  if (!byKey.has(key)) byKey.set(key, { id: ev.id, importedAt: ev.importedAt });
 }

 const now = new Date();
 let confirmed = 0;
 for (const intent of pending) {
  const mediaId = intent.kind === 'movie' ? `movie:${intent.targetTraktId}` : `show:${intent.showTraktId}`;
  const key = `${mediaId}|${intent.kind === 'episode' ? intent.targetTraktId : ''}|${minuteIso(intent.watchedAt.toISOString())}`;
  const match = byKey.get(key);
  if (!match) continue;
  const updated = await tx.manualHistoryIntent.updateMany({
   where: { id: intent.id, status: { in: ['batch_pending', 'uncertain'] } },
   data: { status: 'confirmed', remoteEventId: match.id, confirmedAt: match.importedAt, updatedAt: now, errorCode: null, leaseExpiresAt: null },
  });
  confirmed += updated.count;
 }
 return confirmed;
}
