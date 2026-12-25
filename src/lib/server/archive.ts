import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { ArchiveData } from '../archive-data';
import { db } from './db';
import { posterUrl, avatarVersion } from './config';
import { SYNC_STATE_SELECT, activeDateEditSummary, isOwnerSyncQueued, pendingManualKindForSync, serializeSyncState } from './sync';
import { ensureTicketTable } from './ticket';

interface EtagInput {
  csrf: string; timezone: string; avatarPath: string | null; ownerUpdatedAt: Date;
  eventCount: number; maxImportedAt: number; maxWatchedAt: number;
  mediaCount: number; maxMetadataAt: number;
  sync: {
    status: string; mode: string | null; completedPage: number; completedCount: number; expectedCount: number | null;
    lastSuccessfulAt: Date | null; lastReconciledAt: Date | null; errorCode: string | null; retryAt: Date | null; metadataCursor?: string | null;
  } | null;
  manualKind: 'movie' | 'episode' | null;
  dateEditStatus: string | null; dateEditCompleted: number; dateEditTotal: number;
  ticketCount: number; maxTicketUpdatedAt: number; editCount: number; maxEditUpdatedAt: number;
}

function buildEtag(input: EtagInput) {
  const { sync } = input;
  const fp = JSON.stringify([
    input.csrf, input.timezone, input.avatarPath, input.ownerUpdatedAt.getTime(),
    input.eventCount, input.maxImportedAt, input.maxWatchedAt,
    input.mediaCount, input.maxMetadataAt,
    sync?.status ?? 'pending', sync?.mode ?? '', sync?.completedPage ?? 0, sync?.completedCount ?? 0, sync?.expectedCount ?? null,
    // Omit lastCheckedAt so unchanged background/manual checks keep /api/archive returning 304;
    // clients obtain check timestamps from the lightweight /api/sync endpoint.
    sync?.lastSuccessfulAt?.getTime() ?? 0, sync?.lastReconciledAt?.getTime() ?? 0,
    sync?.errorCode ?? '', sync?.retryAt?.getTime() ?? 0, sync?.metadataCursor ?? '',
    input.manualKind ?? '', input.dateEditStatus ?? '', input.dateEditCompleted, input.dateEditTotal, input.ticketCount, input.maxTicketUpdatedAt, input.editCount, input.maxEditUpdatedAt,
  ]);
  return `"${createHash('sha1').update(fp).digest('base64url')}"`;
}

async function computeEtag(tx: Prisma.TransactionClient, ownerId: string, csrf: string) {
  const [owner, eventAgg, mediaAgg, sync, ticketAgg, editAgg] = await Promise.all([
    tx.owner.findUniqueOrThrow({ where: { id: ownerId }, select: { timezone: true, avatarPath: true, updatedAt: true } }),
    tx.watchEvent.aggregate({ where: { ownerId }, _count: { _all: true }, _max: { importedAt: true, watchedAt: true } }),
    tx.media.aggregate({
      where: { OR: [{ events: { some: { ownerId } } }, { ticketStubs: { some: { ownerId } } }] },
      _count: { _all: true },
      _max: { metadataAt: true },
    }),
    tx.syncState.findUnique({ where: { ownerId }, select: { ...SYNC_STATE_SELECT, metadataCursor: true } }),
    tx.ticketStub.aggregate({ where: { ownerId }, _count: { _all: true }, _max: { updatedAt: true } }),
    tx.historyDateEdit.aggregate({ where: { ownerId }, _count: { _all: true }, _max: { updatedAt: true } }),
  ]);
  const [manualKind, editSummary] = await Promise.all([
    pendingManualKindForSync(tx, ownerId, sync?.lastSuccessfulAt),
    activeDateEditSummary(tx, ownerId),
  ]);
  return buildEtag({
    csrf, timezone: owner.timezone, avatarPath: owner.avatarPath, ownerUpdatedAt: owner.updatedAt,
    eventCount: eventAgg._count._all, maxImportedAt: eventAgg._max.importedAt?.getTime() ?? 0, maxWatchedAt: eventAgg._max.watchedAt?.getTime() ?? 0,
    mediaCount: mediaAgg._count._all, maxMetadataAt: mediaAgg._max.metadataAt?.getTime() ?? 0,
    sync, manualKind,
    dateEditStatus: editSummary.dateEditStatus, dateEditCompleted: editSummary.dateEditCompleted, dateEditTotal: editSummary.dateEditTotal,
    ticketCount: ticketAgg._count._all, maxTicketUpdatedAt: ticketAgg._max.updatedAt?.getTime() ?? 0,
    editCount: editAgg._count._all, maxEditUpdatedAt: editAgg._max.updatedAt?.getTime() ?? 0,
  });
}

export async function archiveEtag(ownerId: string, csrf: string) {
  await ensureTicketTable();
  return db.$transaction(tx => computeEtag(tx, ownerId, csrf), { maxWait: 10000, timeout: 15000 });
}

/**
 * Loads the complete archive payload and matching ETag within a single database
 * snapshot transaction so events, works, tickets, and sync status cannot tear across concurrent syncs.
 */
export async function loadArchiveSnapshot(ownerId: string, csrf: string): Promise<{ data: ArchiveData; etag: string }> {
  await ensureTicketTable();
  return db.$transaction(async tx => {
    const [owner, events, media, sync, tickets, editAgg, editSummary] = await Promise.all([
      tx.owner.findUniqueOrThrow({ where: { id: ownerId }, select: { username: true, timezone: true, avatarPath: true, updatedAt: true } }),
      tx.watchEvent.findMany({
        where: { ownerId },
        orderBy: [{ watchedAt: 'desc' }, { id: 'desc' }],
        select: { id: true, mediaId: true, watchedAt: true, importedAt: true, episode: { select: { season: true, number: true, runtime: true } } },
      }),
      tx.media.findMany({
        where: { OR: [{ events: { some: { ownerId } } }, { ticketStubs: { some: { ownerId } } }] },
        select: { id: true, chineseTitle: true, originalTitle: true, year: true, kind: true, posterPath: true, runtime: true, rating: true, description: true, airedEpisodes: true, metadataAt: true },
      }),
      tx.syncState.findUnique({ where: { ownerId }, select: { ...SYNC_STATE_SELECT, metadataCursor: true, leaseExpiresAt: true } }),
      tx.ticketStub.findMany({ where: { ownerId }, select: { mediaId: true, filePath: true, updatedAt: true } }),
      tx.historyDateEdit.aggregate({ where: { ownerId }, _count: { _all: true }, _max: { updatedAt: true } }),
      activeDateEditSummary(tx, ownerId),
    ]);
    const manualKind = await pendingManualKindForSync(tx, ownerId, sync?.lastSuccessfulAt);

    let maxImportedAt = 0, maxWatchedAt = 0, maxMetadataAt = 0, maxTicketUpdatedAt = 0;
    for (const e of events) {
      const imp = e.importedAt.getTime();
      if (imp > maxImportedAt) maxImportedAt = imp;
      if (e.watchedAt) { const w = e.watchedAt.getTime(); if (w > maxWatchedAt) maxWatchedAt = w; }
    }
    for (const m of media) {
      if (m.metadataAt) { const mt = m.metadataAt.getTime(); if (mt > maxMetadataAt) maxMetadataAt = mt; }
    }
    const ticketMap = new Map<string, string>();
    for (const t of tickets) {
      const tu = t.updatedAt.getTime();
      if (tu > maxTicketUpdatedAt) maxTicketUpdatedAt = tu;
      ticketMap.set(t.mediaId, `/api/ticket?id=${encodeURIComponent(t.mediaId)}&v=${t.filePath.slice(0, 8)}`);
    }
    const etag = buildEtag({
      csrf, timezone: owner.timezone, avatarPath: owner.avatarPath, ownerUpdatedAt: owner.updatedAt,
      eventCount: events.length, maxImportedAt, maxWatchedAt,
      mediaCount: media.length, maxMetadataAt,
      sync, manualKind,
      dateEditStatus: editSummary.dateEditStatus, dateEditCompleted: editSummary.dateEditCompleted, dateEditTotal: editSummary.dateEditTotal,
      ticketCount: tickets.length, maxTicketUpdatedAt,
      editCount: editAgg._count._all, maxEditUpdatedAt: editAgg._max.updatedAt?.getTime() ?? 0,
    });
    return {
      etag,
      data: {
        owner: { username: owner.username, timezone: owner.timezone, hasAvatar: !!owner.avatarPath, avatarVersion: avatarVersion(owner.avatarPath) },
        csrf,
        events: events.map(e => ({
          id: e.id, workId: e.mediaId, watchedAt: e.watchedAt?.toISOString() ?? null,
          season: e.episode?.season, episode: e.episode?.number, runtime: e.episode?.runtime,
        })),
        works: media.map(m => ({
          id: m.id, title: m.chineseTitle || m.originalTitle, originalTitle: m.originalTitle, year: m.year,
          kind: m.kind === 'movie' ? 'movie' : 'episode', poster: posterUrl(m.id, m.posterPath),
          runtime: m.runtime, rating: m.rating, description: m.description || '暂无作品简介',
          airedEpisodes: m.airedEpisodes, ticketStub: ticketMap.get(m.id) ?? null,
        })),
        sync: { ...serializeSyncState(sync, manualKind), leaseActive: Boolean((sync?.leaseExpiresAt && sync.leaseExpiresAt.getTime() > Date.now()) || isOwnerSyncQueued(ownerId)), ...editSummary },
      },
    };
  }, { maxWait: 10000, timeout: 15000 });
}

export async function loadArchive(ownerId: string, csrf: string): Promise<ArchiveData> {
  return (await loadArchiveSnapshot(ownerId, csrf)).data;
}
