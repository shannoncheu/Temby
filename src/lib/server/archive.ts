import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { ArchiveData } from '../archive-data';
import { db } from './db';
import { posterUrl, avatarVersion } from './config';
import { SYNC_STATE_SELECT, activeDateEditSummary, isOwnerSyncQueued, pendingManualKindForSync, serializeSyncState } from './sync';
import { ensureTicketTable } from './ticket';

export function sqliteDateToMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'bigint') {
    const t = Number(value);
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const s = value.trim();
    if (!s) return null;
    if (/^-?\d+$/.test(s)) {
      const t = Number(s);
      return Number.isFinite(t) ? t : null;
    }
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(s)) {
      const t = Date.parse(s.replace(' ', 'T') + 'Z');
      return Number.isFinite(t) ? t : null;
    }
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

interface EtagInput {
  csrf: string; timezone: string; avatarPath: string | null; ownerUpdatedAt: Date;
  eventCount: number; maxImportedAt: number; maxWatchedAt: number;
  mediaCount: number; maxMetadataAt: number;
  dataVersion: number;
  sync: {
    status: string; mode: string | null; completedPage: number; completedCount: number; expectedCount: number | null;
    lastSuccessfulAt: Date | null; lastReconciledAt: Date | null; errorCode: string | null; retryAt: Date | null; metadataCursor?: string | null;
  } | null;
  manualKind: 'movie' | 'episode' | null;
  dateEditStatus: string | null; dateEditCompleted: number; dateEditTotal: number;
  ticketCount: number; maxTicketUpdatedAt: number; editCount: number; maxEditUpdatedAt: number;
}

interface RawEventRow {
  id: string;
  mediaId: string;
  watchedAt: unknown;
  epId: string | null;
  season: number | bigint | null;
  number: number | bigint | null;
  runtime: number | bigint | null;
}

interface RawMediaRow {
  id: string;
  chineseTitle: string | null;
  originalTitle: string;
  year: number | bigint | null;
  kind: string;
  posterPath: string | null;
  runtime: number | bigint | null;
  rating: number | null;
  description: string | null;
  airedEpisodes: number | bigint | null;
  metadataAt: unknown;
}

function buildEtag(input: EtagInput) {
  const { sync } = input;
  const fp = JSON.stringify([
    input.csrf, input.timezone, input.avatarPath, input.ownerUpdatedAt.getTime(),
    input.eventCount, input.maxImportedAt, input.maxWatchedAt,
    input.mediaCount, input.maxMetadataAt, input.dataVersion,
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
  const [owner, eventCountRows, maxWatchedRows, maxImportedRows, mediaAggRows, sync, ticketAgg, editAgg] = await Promise.all([
    tx.owner.findUniqueOrThrow({ where: { id: ownerId }, select: { timezone: true, avatarPath: true, updatedAt: true } }),
    tx.$queryRaw<Array<{ cnt: bigint | number }>>`SELECT COUNT(*) AS cnt FROM WatchEvent WHERE ownerId = ${ownerId}`,
    tx.$queryRaw<Array<{ watchedAt: unknown }>>`SELECT watchedAt FROM WatchEvent WHERE ownerId = ${ownerId} ORDER BY watchedAt DESC LIMIT 1`,
    tx.$queryRaw<Array<{ importedAt: unknown }>>`SELECT importedAt FROM WatchEvent WHERE ownerId = ${ownerId} ORDER BY importedAt DESC LIMIT 1`,
    tx.$queryRaw<Array<{ cnt: bigint | number; maxMetadataAt: unknown }>>`SELECT COUNT(*) AS cnt, MAX(m.metadataAt) AS maxMetadataAt FROM Media m WHERE m.id IN (SELECT DISTINCT mediaId FROM WatchEvent WHERE ownerId = ${ownerId} UNION SELECT mediaId FROM TicketStub WHERE ownerId = ${ownerId})`,
    tx.syncState.findUnique({ where: { ownerId }, select: { ...SYNC_STATE_SELECT, metadataCursor: true, dataVersion: true } }),
    tx.ticketStub.aggregate({ where: { ownerId }, _count: { _all: true }, _max: { updatedAt: true } }),
    tx.historyDateEdit.aggregate({ where: { ownerId }, _count: { _all: true }, _max: { updatedAt: true } }),
  ]);
  const [manualKind, editSummary] = await Promise.all([
    pendingManualKindForSync(tx, ownerId, sync?.lastSuccessfulAt),
    activeDateEditSummary(tx, ownerId),
  ]);
  return buildEtag({
    csrf, timezone: owner.timezone, avatarPath: owner.avatarPath, ownerUpdatedAt: owner.updatedAt,
    eventCount: Number(eventCountRows[0]?.cnt ?? 0),
    maxImportedAt: sqliteDateToMs(maxImportedRows[0]?.importedAt) ?? 0,
    maxWatchedAt: sqliteDateToMs(maxWatchedRows[0]?.watchedAt) ?? 0,
    mediaCount: Number(mediaAggRows[0]?.cnt ?? 0),
    maxMetadataAt: sqliteDateToMs(mediaAggRows[0]?.maxMetadataAt) ?? 0,
    dataVersion: sync?.dataVersion ?? 0,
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
    const [owner, rawEvents, maxWatchedRows, maxImportedRows, media, sync, tickets, editAgg, editSummary] = await Promise.all([
      tx.owner.findUniqueOrThrow({ where: { id: ownerId }, select: { username: true, timezone: true, avatarPath: true, updatedAt: true } }),
      tx.$queryRaw<RawEventRow[]>`
        SELECT we.id, we.mediaId, we.watchedAt, e.id AS epId, e.season, e.number, e.runtime
        FROM WatchEvent we
        LEFT JOIN Episode e ON we.episodeId = e.id
        WHERE we.ownerId = ${ownerId}
        ORDER BY we.watchedAt DESC, we.id DESC
      `,
      tx.$queryRaw<Array<{ watchedAt: unknown }>>`SELECT watchedAt FROM WatchEvent WHERE ownerId = ${ownerId} ORDER BY watchedAt DESC LIMIT 1`,
      tx.$queryRaw<Array<{ importedAt: unknown }>>`SELECT importedAt FROM WatchEvent WHERE ownerId = ${ownerId} ORDER BY importedAt DESC LIMIT 1`,
      tx.$queryRaw<RawMediaRow[]>`
        SELECT m.id, m.chineseTitle, m.originalTitle, m.year, m.kind, m.posterPath, m.runtime, m.rating, m.description, m.airedEpisodes, m.metadataAt
        FROM Media m
        WHERE m.id IN (
          SELECT DISTINCT mediaId FROM WatchEvent WHERE ownerId = ${ownerId}
          UNION
          SELECT mediaId FROM TicketStub WHERE ownerId = ${ownerId}
        )
      `,
      tx.syncState.findUnique({ where: { ownerId }, select: { ...SYNC_STATE_SELECT, metadataCursor: true, dataVersion: true, leaseExpiresAt: true } }),
      tx.ticketStub.findMany({ where: { ownerId }, select: { mediaId: true, filePath: true, updatedAt: true } }),
      tx.historyDateEdit.aggregate({ where: { ownerId }, _count: { _all: true }, _max: { updatedAt: true } }),
      activeDateEditSummary(tx, ownerId),
    ]);
    const manualKind = await pendingManualKindForSync(tx, ownerId, sync?.lastSuccessfulAt);

    let maxTicketUpdatedAt = 0;
    const ticketMap = new Map<string, string>();
    for (let i = 0; i < tickets.length; i++) {
      const t = tickets[i];
      const tu = t.updatedAt.getTime();
      if (tu > maxTicketUpdatedAt) maxTicketUpdatedAt = tu;
      ticketMap.set(t.mediaId, `/api/ticket?id=${encodeURIComponent(t.mediaId)}&v=${t.filePath.slice(0, 8)}`);
    }

    const events = new Array<ArchiveData['events'][number]>(rawEvents.length);
    for (let i = 0; i < rawEvents.length; i++) {
      const row = rawEvents[i];
      const wms = sqliteDateToMs(row.watchedAt);
      const hasEp = row.epId !== null && row.epId !== undefined;
      events[i] = {
        id: row.id,
        workId: row.mediaId,
        watchedAt: wms !== null ? new Date(wms).toISOString() : null,
        season: hasEp ? Number(row.season) : undefined,
        episode: hasEp ? Number(row.number) : undefined,
        runtime: hasEp ? (row.runtime !== null && row.runtime !== undefined ? Number(row.runtime) : null) : undefined,
      };
    }

    let maxMetadataAt = 0;
    const works = new Array<ArchiveData['works'][number]>(media.length);
    for (let i = 0; i < media.length; i++) {
      const m = media[i];
      const mt = sqliteDateToMs(m.metadataAt);
      if (mt !== null && mt > maxMetadataAt) maxMetadataAt = mt;
      works[i] = {
        id: m.id,
        title: m.chineseTitle || m.originalTitle,
        originalTitle: m.originalTitle,
        year: m.year !== null && m.year !== undefined ? Number(m.year) : null,
        kind: m.kind === 'movie' ? 'movie' : 'episode',
        poster: posterUrl(m.id, m.posterPath),
        runtime: m.runtime !== null && m.runtime !== undefined ? Number(m.runtime) : null,
        rating: m.rating !== null && m.rating !== undefined ? Number(m.rating) : null,
        description: m.description || '暂无作品简介',
        airedEpisodes: m.airedEpisodes !== null && m.airedEpisodes !== undefined ? Number(m.airedEpisodes) : null,
        ticketStub: ticketMap.get(m.id) ?? null,
      };
    }

    const etag = buildEtag({
      csrf, timezone: owner.timezone, avatarPath: owner.avatarPath, ownerUpdatedAt: owner.updatedAt,
      eventCount: rawEvents.length,
      maxImportedAt: sqliteDateToMs(maxImportedRows[0]?.importedAt) ?? 0,
      maxWatchedAt: sqliteDateToMs(maxWatchedRows[0]?.watchedAt) ?? 0,
      mediaCount: media.length, maxMetadataAt,
      dataVersion: sync?.dataVersion ?? 0,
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
        events,
        works,
        sync: { ...serializeSyncState(sync, manualKind), leaseActive: Boolean((sync?.leaseExpiresAt && sync.leaseExpiresAt.getTime() > Date.now()) || isOwnerSyncQueued(ownerId)), ...editSummary },
      },
    };
  }, { maxWait: 10000, timeout: 15000 });
}

export async function loadArchive(ownerId: string, csrf: string): Promise<ArchiveData> {
  return (await loadArchiveSnapshot(ownerId, csrf)).data;
}
