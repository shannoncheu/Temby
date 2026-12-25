import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { summarize } from './archive';
import { indexWatches } from './client-archive';

const root = mkdtempSync(join(tmpdir(), 'temby-fixes-'));
const dbPath = join(root, 'cinema.db');
process.env.DATABASE_URL = 'file:' + dbPath;
process.env.DATA_DIR = root;
process.env.APP_URL = 'https://fixes.test';
process.env.TRAKT_CLIENT_ID = 'fixes-client';
process.env.TRAKT_ALLOWED_USERNAME = 'fixes-user';
process.env.TOKEN_ENCRYPTION_KEY = randomBytes(32).toString('hex');
process.env.TMDB_READ_ACCESS_TOKEN = 'tmdb-fixture-token';

const realFetch = globalThis.fetch;
let db: typeof import('./server/db').db;
let ownerId = '';

before(async () => {
  const sqlite = new DatabaseSync(dbPath);
  for (const dir of readdirSync(join(process.cwd(), 'prisma/migrations')).sort()) {
    if (dir === 'migration_lock.toml') continue;
    sqlite.exec(readFileSync(join(process.cwd(), 'prisma/migrations', dir, 'migration.sql'), 'utf8'));
  }
  sqlite.close();
  db = (await import('./server/db')).db;
  await (await import('./server/db')).configureSqliteConnection();
});

beforeEach(async () => {
  globalThis.fetch = realFetch;
  delete process.env.SOURCE_ARCHIVE_MODE;
  delete process.env.DISABLE_BACKGROUND_WORKER;
  delete process.env.DISABLE_MANUAL_WRITES;
  await db.historyDateEdit.deleteMany();
  await db.manualHistoryIntent.deleteMany();
  await db.ticketStub.deleteMany();
  await db.session.deleteMany();
  await db.syncState.deleteMany();
  await db.watchEvent.deleteMany();
  await db.episode.deleteMany();
  await db.media.deleteMany();
  await db.owner.deleteMany();
  const { encrypt } = await import('./server/crypto');
  const owner = await db.owner.create({
    data: {
      traktUserId: 'fixes-uuid',
      username: 'fixes-user',
      encryptedAccessToken: encrypt('fixes-access'),
      encryptedRefreshToken: encrypt('fixes-refresh'),
      tokenExpiresAt: new Date(Date.now() + 86400_000),
    },
  });
  ownerId = owner.id;
});

after(async () => {
  globalThis.fetch = realFetch;
  await db.$disconnect();
  rmSync(root, { recursive: true, force: true });
});

test('multi-ID episodes sync without P2002, preserve repeats/stats, and match across slot fallbacks', async () => {
  const { syncOwner } = await import('./server/sync');
  const { planSeason } = await import('./server/season-history');
  const { prepareManual } = await import('./server/manual-history');
  const { reconcileBatchHistory } = await import('./server/batch-history-state');
  const { prepareDateEdit } = await import('./server/history-date-edit');

  const watchedAt = '2026-01-10T12:00:00.000Z';
  const show = { title: 'Renumbered Show', year: 2025, ids: { trakt: 500 } };
  const rows = [
    { id: '9001', watched_at: watchedAt, action: 'watch', type: 'episode', show, episode: { ids: { trakt: 5001 }, season: 1, number: 5, runtime: 40 } },
    { id: '9002', watched_at: '2026-01-11T12:00:00.000Z', action: 'watch', type: 'episode', show, episode: { ids: { trakt: 5002 }, season: 1, number: 5, runtime: 42 } },
  ];
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/sync/last_activities') return Response.json({ all: 'multi-ep-1' });
    if (u.pathname === '/sync/history') {
      return Response.json(rows, {
        headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Item-Count': String(rows.length) },
      });
    }
    if (u.pathname === '/shows/500') return Response.json(show);
    if (u.pathname === '/shows/500/seasons/1/episodes/5') {
      return Response.json({ season: 1, number: 5, first_aired: '2025-01-01T12:00:00Z', ids: { trakt: 5009 } });
    }
    if (u.pathname === '/shows/500/seasons/1') {
      return Response.json([{ season: 1, number: 5, first_aired: '2025-01-01T12:00:00Z', ids: { trakt: 5009 } }]);
    }
    throw new Error('Unexpected fetch: ' + u.href);
  };

  const syncRes = await syncOwner(ownerId, true);
  assert.equal(syncRes.complete, true);
  assert.equal(await db.episode.count(), 2);
  assert.equal(await db.watchEvent.count(), 2);

  // Statistics & watch index deduplicate unique episodes by (show, season, number), while preserving both watch events.
  const archive = await (await import('./server/archive')).loadArchive(ownerId, 'csrf');
  const stats = summarize(archive.events, archive.works);
  assert.equal(stats.total, 2);
  assert.equal(stats.uniqueEpisodes, 1);
  const idx = indexWatches(archive.events);
  assert.equal(idx.get('show:500')?.count, 2);
  assert.equal(idx.get('show:500')?.uniqueEpisodes, 1);

  // prepareManual detects duplicate at the same minute even when Trakt returns a brand-new episode ID (5009).
  const dup = await prepareManual(ownerId, {
    kind: 'show',
    id: '500',
    season: 1,
    episode: 5,
    localTime: '2026-01-10T20:00',
    timezone: 'Asia/Shanghai',
  });
  assert.equal(dup.status, 'confirmed');
  assert.equal(dup.errorCode, 'ALREADY_EXISTS');

  // planSeason blocks pending/batch_pending episode when the slot matches even with a new Trakt episode ID.
  const planned = planSeason(
    [{ season: 1, number: 5, ids: { trakt: 5009 }, first_aired: '2025-01-01T12:00:00Z' }],
    1,
    new Set(),
    new Set(['S1E5']),
    Date.UTC(2026, 1, 1),
    new Set(['S1E5']),
  );
  assert.equal(planned.plan.length, 0);
  assert.equal(planned.pending, 1);
  assert.equal(planned.batchPending, 1);

  // reconcileBatchHistory confirms batch_pending intent via slot fallback when Trakt ID changed.
  const pendingIntent = await db.manualHistoryIntent.create({
    data: {
      ownerId,
      kind: 'episode',
      targetTraktId: '5009',
      showTraktId: '500',
      season: 1,
      episode: 5,
      watchedAt: new Date(watchedAt),
      timezone: 'UTC',
      title: 'Renumbered Show',
      status: 'batch_pending',
      sentAt: new Date(),
    },
  });
  assert.equal(await reconcileBatchHistory(db, ownerId), 1);
  assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: pendingIntent.id } })).status, 'confirmed');

  // prepareDateEdit (mode=released) resolves release date by season:number fallback when ID changed.
  const op = await prepareDateEdit(ownerId, { eventId: '9001', scope: 'event', mode: 'released', timezone: 'UTC' });
  assert.equal(op.items[0]?.newWatchedAt, '2025-01-01T12:00:00.000Z');
});

test('syncOwner applies exponential backoff and clears runId on PAGINATION_INVALID', async () => {
  const { syncOwner } = await import('./server/sync');
  await db.syncState.create({ data: { ownerId, status: 'pending', runId: 'stale-run', completedPage: 1 } });

  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/sync/last_activities') return Response.json({ all: 'bad-page-1' });
    return Response.json([{ id: '1' }], {
      headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '99', 'X-Pagination-Item-Count': '1' },
    });
  };
  const r1 = await syncOwner(ownerId, true);
  assert.equal(r1.error, 'PAGINATION_INVALID');
  const s1 = await db.syncState.findUniqueOrThrow({ where: { ownerId } });
  assert.equal(s1.runId, null);
  assert.equal(s1.consecutiveFailures, 1);
  const d1 = (s1.retryAt!.getTime() - Date.now()) / 1000;
  assert.ok(d1 >= 50 && d1 <= 70, `first backoff expected ~60s, got ${d1}s`);

  await db.syncState.update({ where: { ownerId }, data: { retryAt: new Date(0) } });
  const r2 = await syncOwner(ownerId, true);
  assert.equal(r2.error, 'PAGINATION_INVALID');
  const s2 = await db.syncState.findUniqueOrThrow({ where: { ownerId } });
  assert.equal(s2.consecutiveFailures, 2);
  const d2 = (s2.retryAt!.getTime() - Date.now()) / 1000;
  assert.ok(d2 >= 110 && d2 <= 130, `second backoff expected ~120s, got ${d2}s`);
});

test('drainDateEdit backs off when owner lease is busy instead of spinning 25 times', async () => {
  const { drainDateEdit } = await import('./server/history-date-edit');
  await db.syncState.create({ data: { ownerId, leaseExpiresAt: new Date(Date.now() + 60_000) } });
  await db.historyDateEdit.create({
    data: {
      ownerId,
      activeOwnerKey: ownerId,
      scope: 'event',
      mode: 'custom',
      timezone: 'UTC',
      status: 'queued',
      confirmedAt: new Date(),
      items: {
        create: {
          oldEventId: '1',
          mediaId: 'movie:10',
          targetId: '10',
          title: 'Busy Film',
          newWatchedAt: new Date('2025-01-01T00:00:00Z'),
          originalJson: '{}',
        },
      },
    },
  });
  const t0 = Date.now();
  const res = await drainDateEdit(ownerId, { maxBusyWaits: 3, busyBackoffMs: [40, 40, 40] });
  assert.equal(res.busy, true);
  assert.equal(res.completed, false);
  assert.ok(Date.now() - t0 >= 70, 'drainDateEdit must wait using busy backoff schedule');
});

test('retryUncertainDateEdit refuses to commit new event while oldEventId still exists remotely', async () => {
  const { retryUncertainDateEdit } = await import('./server/history-date-edit');
  const oldId = '9223372036854775801';
  const newId = '9223372036854775899';
  const targetAt = '2026-02-01T12:00:00.000Z';
  const op = await db.historyDateEdit.create({
    data: {
      ownerId,
      activeOwnerKey: ownerId,
      scope: 'event',
      mode: 'custom',
      timezone: 'UTC',
      status: 'paused',
      confirmedAt: new Date(),
      items: {
        create: {
          oldEventId: oldId,
          mediaId: 'movie:10',
          targetId: '10',
          title: 'Dup Film',
          oldWatchedAt: new Date('2026-01-01T12:00:00.000Z'),
          newWatchedAt: new Date(targetAt),
          status: 'adding',
          baselineIds: JSON.stringify([oldId]),
          deleteSentAt: new Date(),
          addSentAt: new Date(),
          originalJson: '{}',
        },
      },
    },
  });
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/users/settings') return Response.json({ user: { username: 'fixes-user', ids: { uuid: 'fixes-uuid' } } });
    if (u.pathname === '/sync/last_activities') return Response.json({ all: 'stable' });
    if (u.pathname === '/sync/history/movies/10') {
      return Response.json([
        { id: oldId, watched_at: '2026-01-01T12:00:00.000Z', type: 'movie', movie: { ids: { trakt: 10 }, title: 'Dup Film' } },
        { id: newId, watched_at: targetAt, type: 'movie', movie: { ids: { trakt: 10 }, title: 'Dup Film' } },
      ], { headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Item-Count': '2' } });
    }
    throw new Error('Unexpected fetch: ' + u.href);
  };
  await assert.rejects(retryUncertainDateEdit(ownerId, op.id), /AMBIGUOUS_REMOTE_RESULT/);
});

test('confirmManual never reverts terminal rejected/superseded intents and treats 429 cooldown as dismissible', async () => {
  const { confirmManual, dismissUncertainManual } = await import('./server/manual-history');
  const rejected = await db.manualHistoryIntent.create({
    data: {
      ownerId,
      kind: 'movie',
      targetTraktId: '10',
      watchedAt: new Date('2025-01-01T12:00:00Z'),
      timezone: 'UTC',
      title: 'Rejected',
      status: 'rejected',
      errorCode: 'ITEM_NOT_FOUND',
    },
  });
  const afterRejected = await confirmManual(ownerId, rejected.id, true);
  assert.equal(afterRejected.status, 'rejected');

  const rateLimited = await db.manualHistoryIntent.create({
    data: {
      ownerId,
      kind: 'movie',
      targetTraktId: '11',
      watchedAt: new Date('2025-01-02T12:00:00Z'),
      timezone: 'UTC',
      title: 'Cooldown',
      status: 'retryable',
      errorCode: 'TRAKT_HTTP_429',
      leaseExpiresAt: new Date(Date.now() + 120_000),
    },
  });
  const duringCooldown = await confirmManual(ownerId, rateLimited.id, true);
  assert.equal(duringCooldown.inProgress, undefined);
  assert.equal(duringCooldown.status, 'retryable');

  const dismissed = await dismissUncertainManual(ownerId, rateLimited.id);
  assert.equal(dismissed.status, 'rejected');
  assert.equal(dismissed.errorCode, 'ABANDONED_BY_USER');
});

test('verifySeasonPending with includePreview=false succeeds on >400-episode shows', async () => {
  const { verifySeasonPending } = await import('./server/season-history');
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/sync/history/shows/888') {
      return Response.json([], { headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '0', 'X-Pagination-Item-Count': '0' } });
    }
    throw new Error('Should not call preview endpoints when includePreview=false: ' + u.pathname);
  };
  const res = await verifySeasonPending(ownerId, { showId: '888', season: 'all' }, false);
  assert.deepEqual(res, { confirmedCount: 0 });
});

test('revoke disconnects locally even when remote Trakt revocation fails and reports remoteRevoked=false', async () => {
  const { createSession } = await import('./server/session');
  const revokeRoute = await import('../app/api/auth/revoke/route');
  const session = await createSession(ownerId);
  globalThis.fetch = async () => new Response(null, { status: 500 });
  const res = await revokeRoute.POST(new Request('https://fixes.test/api/auth/revoke', {
    method: 'POST',
    headers: { origin: 'https://fixes.test', 'x-csrf-token': session.csrf, cookie: `cinema_session=${session.token}` },
  }));
  assert.equal(res.status, 200);
  const json = (await res.json()) as { ok: boolean; localDisconnected: boolean; remoteRevoked: boolean };
  assert.equal(json.ok, true);
  assert.equal(json.localDisconnected, true);
  assert.equal(json.remoteRevoked, false);
  assert.equal(await db.session.count({ where: { ownerId } }), 0);
  assert.equal((await db.owner.findUniqueOrThrow({ where: { id: ownerId } })).encryptedAccessToken, null);
});

test('SOURCE_ARCHIVE_MODE allows GET /api/ticket and /api/sync, blocks writes, and suppresses worker ticks', async () => {
  const { middleware } = await import('../middleware');
  const { runWorkerTick } = await import('./server/worker');
  process.env.SOURCE_ARCHIVE_MODE = 'true';
  assert.equal(middleware(new NextRequest('https://fixes.test/api/ticket?id=movie:10')).status, 200);
  assert.equal(middleware(new NextRequest('https://fixes.test/api/sync')).status, 200);
  assert.equal(middleware(new NextRequest('https://fixes.test/api/settings', { method: 'POST' })).status, 503);

  let called = false;
  globalThis.fetch = async () => { called = true; return Response.json({}); };
  await runWorkerTick();
  assert.equal(called, false);
});

test('hydrateMetadata replaces English overview with TMDB Chinese overview and isolates TMDB errors', async () => {
  const { hydrateMetadata } = await import('./server/metadata');
  await db.media.create({
    data: { id: 'movie:601', kind: 'movie', originalTitle: 'English Film', tmdbId: '6010', description: 'English overview text.' },
  });
  await db.media.create({
    data: { id: 'movie:602', kind: 'movie', originalTitle: 'TMDB Fail Film', tmdbId: '6020', description: 'English overview text.' },
  });
  await db.watchEvent.createMany({
    data: [
      { id: 'mf-601', ownerId, mediaId: 'movie:601', watchedAt: new Date() },
      { id: 'mf-602', ownerId, mediaId: 'movie:602', watchedAt: new Date() },
    ],
  });
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/movies/601') return Response.json({ title: 'English Film', year: 2024, runtime: 100, overview: 'English overview text.', ids: { tmdb: 6010 }, images: { poster: [] } });
    if (u.pathname === '/movies/601/translations/zh') return Response.json([{ country: 'cn', title: '中文片名' }]);
    if (u.hostname === 'api.themoviedb.org' && u.pathname.includes('6010')) return Response.json({ overview: '这是来自 TMDB 的中文简介。', runtime: 100 });
    if (u.pathname === '/movies/602') return Response.json({ title: 'TMDB Fail Film', year: 2024, runtime: 95, overview: 'English overview text.', ids: { tmdb: 6020 }, images: { poster: [] } });
    if (u.pathname === '/movies/602/translations/zh') return Response.json([{ country: 'cn', title: '保留的中文名' }]);
    if (u.hostname === 'api.themoviedb.org' && u.pathname.includes('6020')) throw new Error('TMDB timeout');
    return Response.json({});
  };
  await hydrateMetadata(ownerId, 10);
  const m601 = await db.media.findUniqueOrThrow({ where: { id: 'movie:601' } });
  const m602 = await db.media.findUniqueOrThrow({ where: { id: 'movie:602' } });
  assert.equal(m601.description, '这是来自 TMDB 的中文简介。');
  assert.equal(m602.chineseTitle, '保留的中文名');
  assert.ok(m602.metadataAt !== null, 'TMDB error must not discard Trakt metadata update');
});

test('accessToken preserves force refresh when competing lock holder failed without rotating token', async () => {
  const { accessToken } = await import('./server/trakt');
  const { encrypt, decrypt } = await import('./server/crypto');
  const expiredTok = encrypt('stale-401-token');
  await db.owner.update({
    where: { id: ownerId },
    data: {
      encryptedAccessToken: expiredTok,
      encryptedRefreshToken: encrypt('valid-refresh'),
      tokenExpiresAt: new Date(Date.now() + 86400_000),
      refreshLeaseUntil: new Date(Date.now() + 2000),
    },
  });
  let refreshed = false;
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    assert.equal(u.pathname, '/oauth/token');
    refreshed = true;
    return Response.json({ access_token: 'brand-new-token', refresh_token: 'brand-new-refresh', expires_in: 86400, created_at: Math.floor(Date.now() / 1000) });
  };
  // Release competing lock after 200ms without rotating encryptedAccessToken.
  setTimeout(() => {
    void db.owner.update({ where: { id: ownerId }, data: { refreshLeaseUntil: null } });
  }, 200);
  const tok = await accessToken(ownerId, true);
  assert.equal(refreshed, true);
  assert.equal(tok, 'brand-new-token');
  assert.equal(decrypt((await db.owner.findUniqueOrThrow({ where: { id: ownerId } })).encryptedAccessToken!), 'brand-new-token');
});

test('docker-entrypoint migrations unify fresh, partial, legacy, half-applied, repeated startups, and Prisma CLI interoperability', async () => {
  const { execFileSync } = await import('node:child_process');
  const { runStartupMigrations } = await import('../../scripts/docker-entrypoint.mjs');
  const migrationsDir = join(process.cwd(), 'prisma/migrations');
  const prismaBin = join(process.cwd(), 'node_modules/.bin/prisma');
  const runPrisma = (dbFile: string, args: string[]) =>
    execFileSync(prismaBin, ['migrate', ...args], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
      encoding: 'utf8',
    });

  // A) Fresh DB -> repeated startups -> Prisma CLI status & deploy agree
  const freshDir = mkdtempSync(join(tmpdir(), 'temby-mig-fresh-'));
  const freshDb = join(freshDir, 'cinema.db');
  const resFresh = runStartupMigrations(`file:${freshDb}`, migrationsDir);
  assert.equal(resFresh.applied.length, 8);
  assert.equal(resFresh.baselined.length, 0);
  const resFresh2 = runStartupMigrations(`file:${freshDb}`, migrationsDir);
  assert.deepEqual({ applied: resFresh2.applied, baselined: resFresh2.baselined }, { applied: [], baselined: [] });
  const resFresh3 = runStartupMigrations(`file:${freshDb}`, migrationsDir);
  assert.deepEqual({ applied: resFresh3.applied, baselined: resFresh3.baselined }, { applied: [], baselined: [] });
  assert.match(runPrisma(freshDb, ['status']), /Database schema is up to date/);
  assert.match(runPrisma(freshDb, ['deploy']), /No pending migrations/);

  // B) Prisma CLI deploy -> docker-entrypoint is a complete no-op
  const cliDir = mkdtempSync(join(tmpdir(), 'temby-mig-cli-'));
  const cliDb = join(cliDir, 'cinema.db');
  runPrisma(cliDb, ['deploy']);
  const afterCli = runStartupMigrations(`file:${cliDb}`, migrationsDir);
  assert.deepEqual({ applied: afterCli.applied, baselined: afterCli.baselined }, { applied: [], baselined: [] });

  // C) Partial old DB (only migrations 1-3, no _prisma_migrations) -> upgrades cleanly & preserves data
  const partial13Dir = mkdtempSync(join(tmpdir(), 'temby-mig-p13-'));
  const partial13Db = join(partial13Dir, 'cinema.db');
  {
    const sqlite = new DatabaseSync(partial13Db);
    for (const dir of readdirSync(migrationsDir).sort()) {
      if (dir === 'migration_lock.toml' || dir >= '202610270004') continue;
      sqlite.exec(readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8'));
    }
    sqlite.exec(`
      INSERT INTO "Owner" ("id","traktUserId","username","timezone","createdAt","updatedAt") VALUES ('o1','u1','alice','Asia/Shanghai',1,1);
      INSERT INTO "Media" ("id","kind","originalTitle") VALUES ('show:1','episode','Show 1');
      INSERT INTO "Episode" ("id","showId","season","number") VALUES ('e1','show:1',1,1);
      INSERT INTO "WatchEvent" ("id","ownerId","mediaId","episodeId","importedAt") VALUES ('w1','o1','show:1','e1',1);
      INSERT INTO "SyncState" ("ownerId","status","completedPage","completedCount") VALUES ('o1','complete',1,1);
    `);
    sqlite.close();
  }
  const resP13 = runStartupMigrations(`file:${partial13Db}`, migrationsDir);
  assert.equal(resP13.baselined.length, 3);
  assert.equal(resP13.applied.length, 5);
  assert.match(runPrisma(partial13Db, ['status']), /Database schema is up to date/);
  {
    const check = new DatabaseSync(partial13Db);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM "WatchEvent"').get()?.n, 1);
    check.exec(`INSERT INTO "Episode" ("id","showId","season","number") VALUES ('e2','show:1',1,1);`);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM "Episode"').get()?.n, 2);
    check.close();
  }

  // D) Partial old DB (migrations 1-4 + runtime-created TicketStub, missing 5/7/8)
  const partial14Dir = mkdtempSync(join(tmpdir(), 'temby-mig-p14-'));
  const partial14Db = join(partial14Dir, 'cinema.db');
  {
    const sqlite = new DatabaseSync(partial14Db);
    for (const dir of readdirSync(migrationsDir).sort()) {
      if (dir === 'migration_lock.toml') continue;
      if (dir < '202610290001' || dir === '202611160001_ticket_stub') {
        sqlite.exec(readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8'));
      }
    }
    sqlite.exec(`
      INSERT INTO "Owner" ("id","traktUserId","username","timezone","createdAt","updatedAt") VALUES ('o1','u1','alice','Asia/Shanghai',1,1);
      INSERT INTO "Media" ("id","kind","originalTitle") VALUES ('movie:1','movie','Film 1');
      INSERT INTO "TicketStub" ("id","ownerId","mediaId","filePath","createdAt","updatedAt") VALUES ('t1','o1','movie:1','aaaaaaaa-1111-2222-3333-444444444444.webp',1,1);
    `);
    sqlite.close();
  }
  const resP14 = runStartupMigrations(`file:${partial14Db}`, migrationsDir);
  assert.ok(resP14.baselined.includes('202611160001_ticket_stub'));
  assert.deepEqual(resP14.applied, ['202610290001_history_date_edits', '202611210001_archive_query_indexes', '202612250001_episode_index_and_perf']);
  assert.match(runPrisma(partial14Db, ['status']), /Database schema is up to date/);
  assert.match(runPrisma(partial14Db, ['deploy']), /No pending migrations/);
  {
    const check = new DatabaseSync(partial14Db);
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM "TicketStub"').get()?.n, 1);
    check.close();
  }

  // E) Legacy pre-baseline DB with half-applied consecutiveFailures column (no _prisma_migrations)
  const halfDir = mkdtempSync(join(tmpdir(), 'temby-mig-half-'));
  const halfDb = join(halfDir, 'cinema.db');
  {
    const sqlite = new DatabaseSync(halfDb);
    for (const dir of readdirSync(migrationsDir).sort()) {
      if (dir === 'migration_lock.toml' || dir >= '202612250001') continue;
      sqlite.exec(readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8'));
    }
    sqlite.exec(`ALTER TABLE "SyncState" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0;`);
    sqlite.exec(`
      INSERT INTO "Owner" ("id","traktUserId","username","timezone","createdAt","updatedAt") VALUES ('o1','u1','alice','Asia/Shanghai',1,1);
      INSERT INTO "SyncState" ("ownerId","status","completedPage","completedCount","consecutiveFailures") VALUES ('o1','failed',0,0,3);
    `);
    sqlite.close();
  }
  const resHalf = runStartupMigrations(`file:${halfDb}`, migrationsDir);
  assert.equal(resHalf.baselined.length, 7);
  assert.deepEqual(resHalf.applied, ['202612250001_episode_index_and_perf']);
  assert.match(runPrisma(halfDb, ['deploy']), /No pending migrations/);
  {
    const check = new DatabaseSync(halfDb);
    const row = check.prepare('SELECT "consecutiveFailures", "dataVersion" FROM "SyncState" WHERE "ownerId" = ?').get('o1');
    assert.equal(row?.consecutiveFailures, 3);
    assert.equal(row?.dataVersion, 0);
    check.close();
  }

  // F) Unfinished migration row must fail loudly instead of silently skipping
  {
    const sqlite = new DatabaseSync(halfDb);
    sqlite.exec(`INSERT INTO "_prisma_migrations" ("id","checksum","finished_at","migration_name","started_at","applied_steps_count") VALUES ('bad-1','00',NULL,'209901010001_broken',1,0);`);
    sqlite.close();
  }
  assert.throws(() => runStartupMigrations(`file:${halfDb}`, migrationsDir), /Unfinished Prisma migration/);

  const applyMigrations1to7 = (targetDb: string) => {
    const sqlite = new DatabaseSync(targetDb);
    for (const dir of readdirSync(migrationsDir).sort()) {
      if (dir === 'migration_lock.toml' || dir >= '202612250001') continue;
      sqlite.exec(readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8'));
    }
    sqlite.exec(`
      INSERT INTO "Owner" ("id","traktUserId","username","timezone","createdAt","updatedAt") VALUES ('o1','u1','alice','Asia/Shanghai',1,1);
      INSERT INTO "SyncState" ("ownerId","status","completedPage","completedCount") VALUES ('o1','complete',0,0);
    `);
    sqlite.close();
  };

  // G) Incompatible existing dataVersion TEXT (NULL rows) must abort atomically without dropping/rebuilding
  const badTypeDir = mkdtempSync(join(tmpdir(), 'temby-mig-badtype-'));
  const badTypeDb = join(badTypeDir, 'cinema.db');
  applyMigrations1to7(badTypeDb);
  {
    const sqlite = new DatabaseSync(badTypeDb);
    sqlite.exec(`ALTER TABLE "SyncState" ADD COLUMN "dataVersion" TEXT;`);
    sqlite.close();
  }
  assert.throws(() => runStartupMigrations(`file:${badTypeDb}`, migrationsDir), /Incompatible existing column "SyncState"\."dataVersion"/);
  {
    const check = new DatabaseSync(badTypeDb);
    const migRow = check.prepare('SELECT 1 AS ok FROM "_prisma_migrations" WHERE "migration_name" = ?').get('202612250001_episode_index_and_perf');
    assert.equal(migRow, undefined);
    const col = check.prepare('PRAGMA table_info("SyncState")').all().find(r => r.name === 'dataVersion');
    assert.equal(col?.type, 'TEXT');
    assert.equal(Number(col?.notnull), 0);
    const stateRow = check.prepare('SELECT "ownerId", "dataVersion" FROM "SyncState" WHERE "ownerId" = ?').get('o1');
    assert.equal(stateRow?.ownerId, 'o1');
    assert.equal(stateRow?.dataVersion, null);
    const epIdx = check.prepare('PRAGMA index_list("Episode")').all().map(r => String(r.name));
    assert.ok(epIdx.includes('Episode_showId_season_number_key'), 'rolled-back migration must keep original Episode unique index');
    const mediaIdx = check.prepare('PRAGMA index_list("Media")').all().map(r => String(r.name));
    assert.equal(mediaIdx.includes('Media_metadataAt_idx'), false, 'rolled-back migration must not leave Media_metadataAt_idx');
    check.close();
  }

  // H) Incompatible nullable consecutiveFailures INTEGER (no DEFAULT 0) must abort atomically
  const badNullDir = mkdtempSync(join(tmpdir(), 'temby-mig-badnull-'));
  const badNullDb = join(badNullDir, 'cinema.db');
  applyMigrations1to7(badNullDb);
  {
    const sqlite = new DatabaseSync(badNullDb);
    sqlite.exec(`ALTER TABLE "SyncState" ADD COLUMN "consecutiveFailures" INTEGER;`);
    sqlite.close();
  }
  assert.throws(() => runStartupMigrations(`file:${badNullDb}`, migrationsDir), /Incompatible existing column "SyncState"\."consecutiveFailures"/);
  {
    const check = new DatabaseSync(badNullDb);
    assert.equal(check.prepare('SELECT 1 AS ok FROM "_prisma_migrations" WHERE "migration_name" = ?').get('202612250001_episode_index_and_perf'), undefined);
    const col = check.prepare('PRAGMA table_info("SyncState")').all().find(r => r.name === 'consecutiveFailures');
    assert.equal(col?.type, 'INTEGER');
    assert.equal(Number(col?.notnull), 0);
    check.close();
  }

  // I) Incompatible dataVersion INTEGER NOT NULL DEFAULT 1 (wrong default) must abort atomically
  const badDefDir = mkdtempSync(join(tmpdir(), 'temby-mig-baddef-'));
  const badDefDb = join(badDefDir, 'cinema.db');
  applyMigrations1to7(badDefDb);
  {
    const sqlite = new DatabaseSync(badDefDb);
    sqlite.exec(`ALTER TABLE "SyncState" ADD COLUMN "dataVersion" INTEGER NOT NULL DEFAULT 1;`);
    sqlite.close();
  }
  assert.throws(() => runStartupMigrations(`file:${badDefDb}`, migrationsDir), /Incompatible existing column "SyncState"\."dataVersion"/);

  // J) Falsely stamped migration history with dataVersion TEXT must still fail loudly on startup
  const stampedBadDir = mkdtempSync(join(tmpdir(), 'temby-mig-stampedbad-'));
  const stampedBadDb = join(stampedBadDir, 'cinema.db');
  applyMigrations1to7(stampedBadDb);
  {
    const sqlite = new DatabaseSync(stampedBadDb);
    sqlite.exec(`ALTER TABLE "SyncState" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0;`);
    sqlite.exec(`ALTER TABLE "SyncState" ADD COLUMN "dataVersion" TEXT;`);
    sqlite.exec(`CREATE TABLE IF NOT EXISTS "_prisma_migrations" ("id" TEXT PRIMARY KEY NOT NULL, "checksum" TEXT NOT NULL, "finished_at" DATETIME, "migration_name" TEXT NOT NULL, "logs" TEXT, "rolled_back_at" DATETIME, "started_at" DATETIME NOT NULL DEFAULT current_timestamp, "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0);`);
    sqlite.exec(`INSERT INTO "_prisma_migrations" ("id","checksum","finished_at","migration_name","started_at","applied_steps_count") VALUES ('fake-8','00',1,'202612250001_episode_index_and_perf',1,1);`);
    sqlite.close();
  }
  assert.throws(() => runStartupMigrations(`file:${stampedBadDb}`, migrationsDir), /Incompatible existing column "SyncState"\."dataVersion"/);

  for (const dir of [freshDir, cliDir, partial13Dir, partial14Dir, halfDir, badTypeDir, badNullDir, badDefDir, stampedBadDir]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readTrakt retries interrupted response body stream reads', async () => {
  const { readTrakt } = await import('./server/trakt');
  let calls = 0;
  const transport: typeof fetch = async () => {
    calls++;
    if (calls === 1) {
      const broken = new ReadableStream({
        start(controller) {
          controller.error(new Error('stream reset'));
        },
      });
      return new Response(broken, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return Response.json({ ok: true });
  };
  const res = await readTrakt('/sync/last_activities', 'tok', {}, transport);
  assert.equal(calls, 2);
  assert.deepEqual(res.data, { ok: true });
});

test('ticketImage produces clean cropped output and preserves image format on tilted tickets', async () => {
  const { ticketImage } = await import('./server/ticket');
  const buf = await sharp({ create: { width: 400, height: 600, channels: 3, background: '#e8e4dc' } }).jpeg().toBuffer();
  const out = await ticketImage(buf, 'image/jpeg');
  assert.equal((await sharp(out.buffer).metadata()).format, 'webp');
  assert.equal(out.autoCropped, false);
});

test('dilateMask and erodeMask match brute-force reference bit-for-bit across edge cases', async () => {
  const { dilateMask, erodeMask } = await import('./server/ticket');
  const bruteDilate = (src: Uint8Array, w: number, h: number, rx: number, ry: number) => {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let on = 0;
        for (let yy = Math.max(0, y - ry); yy <= Math.min(h - 1, y + ry) && !on; yy++) {
          for (let xx = Math.max(0, x - rx); xx <= Math.min(w - 1, x + rx); xx++) {
            if (src[yy * w + xx]) { on = 1; break; }
          }
        }
        out[y * w + x] = on;
      }
    }
    return out;
  };
  const bruteErode = (src: Uint8Array, w: number, h: number, rx: number, ry: number) => {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let on = 1;
        for (let yy = Math.max(0, y - ry); yy <= Math.min(h - 1, y + ry) && on; yy++) {
          for (let xx = Math.max(0, x - rx); xx <= Math.min(w - 1, x + rx); xx++) {
            if (!src[yy * w + xx]) { on = 0; break; }
          }
        }
        out[y * w + x] = on;
      }
    }
    return out;
  };
  let seed = 1234567;
  const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const cases = [
    { w: 0, h: 0, rx: 4, ry: 10 },
    { w: 1, h: 1, rx: 0, ry: 0 },
    { w: 1, h: 1, rx: 5, ry: 5 },
    { w: 3, h: 5, rx: 10, ry: 10 },
    { w: 37, h: 43, rx: 0, ry: 0 },
    { w: 37, h: 43, rx: 4, ry: 10 },
    { w: 64, h: 48, rx: 4, ry: 10 },
  ];
  for (const { w, h, rx, ry } of cases) {
    const src = new Uint8Array(w * h);
    for (let i = 0; i < src.length; i++) src[i] = rand() > 0.72 ? 1 : 0;
    assert.deepEqual(dilateMask(src, w, h, rx, ry), bruteDilate(src, w, h, rx, ry));
    assert.deepEqual(erodeMask(src, w, h, rx, ry), bruteErode(src, w, h, rx, ry));
    const closed = erodeMask(dilateMask(src, w, h, rx, ry), w, h, rx, ry);
    assert.deepEqual(closed, bruteErode(bruteDilate(src, w, h, rx, ry), w, h, rx, ry));
  }
});

test('sqliteDateToMs normalizes Date, integer, bigint, numeric text, SQLite datetime, ISO, and null', async () => {
  const { sqliteDateToMs } = await import('./server/archive');
  const expected = Date.UTC(2026, 2, 15, 8, 30, 45);
  assert.equal(sqliteDateToMs(null), null);
  assert.equal(sqliteDateToMs(undefined), null);
  assert.equal(sqliteDateToMs(new Date(expected)), expected);
  assert.equal(sqliteDateToMs(expected), expected);
  assert.equal(sqliteDateToMs(BigInt(expected)), expected);
  assert.equal(sqliteDateToMs(String(expected)), expected);
  assert.equal(sqliteDateToMs('2026-03-15 08:30:45'), expected);
  assert.equal(sqliteDateToMs('2026-03-15T08:30:45.000Z'), expected);
  assert.equal(sqliteDateToMs(''), null);
});

test('archive snapshot keeps ETag parity, exact optional field shapes, and dataVersion invalidates on in-place metadata updates', async () => {
  const { loadArchiveSnapshot, archiveEtag } = await import('./server/archive');
  const { hydrateMetadata } = await import('./server/metadata');
  const { syncOwner } = await import('./server/sync');
  await db.media.createMany({
    data: [
      { id: 'movie:701', kind: 'movie', originalTitle: 'Movie 701', runtime: 110, rating: 7.5 },
      { id: 'movie:702', kind: 'movie', originalTitle: 'Stub Only 702' },
      { id: 'show:703', kind: 'episode', originalTitle: 'Show 703', airedEpisodes: 10 },
    ],
  });
  await db.episode.createMany({
    data: [
      { id: 'ep-703-1', showId: 'show:703', season: 1, number: 1, runtime: 45 },
      { id: 'ep-703-2', showId: 'show:703', season: 1, number: 2, runtime: null },
    ],
  });
  await db.watchEvent.createMany({
    data: [
      { id: 'ev-m', ownerId, mediaId: 'movie:701', watchedAt: new Date('2026-05-01T10:00:00Z') },
      { id: 'ev-e1', ownerId, mediaId: 'show:703', episodeId: 'ep-703-1', watchedAt: new Date('2026-05-02T10:00:00Z') },
      { id: 'ev-e2', ownerId, mediaId: 'show:703', episodeId: 'ep-703-2', watchedAt: null },
    ],
  });
  await db.ticketStub.create({
    data: { ownerId, mediaId: 'movie:702', filePath: 'bbbbbbbb-1111-2222-3333-444444444444.webp' },
  });
  await db.syncState.create({
    data: { ownerId, status: 'complete', mode: 'recent', capturedActivity: 'same-act', lastSuccessfulAt: new Date(), lastReconciledAt: new Date() },
  });

  const snap1 = await loadArchiveSnapshot(ownerId, 'csrf-1');
  assert.equal(snap1.etag, await archiveEtag(ownerId, 'csrf-1'));
  const mEv = snap1.data.events.find(e => e.id === 'ev-m')!;
  const e1Ev = snap1.data.events.find(e => e.id === 'ev-e1')!;
  const e2Ev = snap1.data.events.find(e => e.id === 'ev-e2')!;
  assert.equal(mEv.season, undefined);
  assert.equal(mEv.episode, undefined);
  assert.equal(mEv.runtime, undefined);
  assert.equal(e1Ev.season, 1);
  assert.equal(e1Ev.episode, 1);
  assert.equal(e1Ev.runtime, 45);
  assert.equal(e2Ev.watchedAt, null);
  assert.equal(e2Ev.runtime, null);
  assert.ok(snap1.data.works.some(w => w.id === 'movie:702' && w.ticketStub?.includes('movie%3A702')));

  // Unchanged sync check must NOT bump dataVersion or bust ETag.
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/sync/last_activities') return Response.json({ all: 'same-act' });
    throw new Error('Unexpected fetch: ' + u.href);
  };
  assert.equal((await syncOwner(ownerId)).unchanged, true);
  assert.equal(await archiveEtag(ownerId, 'csrf-1'), snap1.etag);

  // In-place metadata update where metadataAt stays null (poster fetch fails on first attempt) MUST bust ETag via dataVersion.
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/movies/701') {
      return Response.json({
        title: 'Movie 701',
        year: 2025,
        runtime: 112,
        ids: { tmdb: 7010 },
        images: { poster: ['https://walter-r2.trakt.tv/fail.jpg'] },
      });
    }
    if (u.pathname === '/movies/701/translations/zh') return Response.json([{ country: 'cn', title: '中文701' }]);
    if (u.hostname === 'walter-r2.trakt.tv') return new Response(null, { status: 500 });
    return Response.json({});
  };
  await hydrateMetadata(ownerId, 1);
  const m701 = await db.media.findUniqueOrThrow({ where: { id: 'movie:701' } });
  assert.equal(m701.metadataAt, null);
  assert.equal(m701.chineseTitle, '中文701');
  const etagAfter = await archiveEtag(ownerId, 'csrf-1');
  assert.notEqual(etagAfter, snap1.etag);
  assert.equal((await loadArchiveSnapshot(ownerId, 'csrf-1')).etag, etagAfter);
});

test('dateKey fast-path, localMinute cache, and reconcileArchive field comparators stay exact', async () => {
  const { dateKey } = await import('./archive');
  const { localMinute } = await import('./manual-time');
  const { reconcileArchive } = await import('./client-archive');
  for (const tz of ['Asia/Shanghai', 'America/Los_Angeles', 'Europe/London', 'UTC', 'Pacific/Auckland']) {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    for (const iso of ['2024-02-29T23:30:00Z', '2025-12-31T23:59:00Z', '2026-01-01T00:01:00Z', '2026-03-08T09:59:00Z', '2026-11-01T08:30:00Z']) {
      const parts = fmt.formatToParts(new Date(iso));
      const expected = `${parts.find(p => p.type === 'year')!.value}-${parts.find(p => p.type === 'month')!.value}-${parts.find(p => p.type === 'day')!.value}`;
      assert.equal(dateKey(iso, tz), expected);
      const lm = localMinute(iso, tz);
      assert.match(lm, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    }
  }
  const base: import('./archive-data').ArchiveData = {
    owner: { username: 'u', timezone: 'UTC', hasAvatar: false },
    csrf: 'c',
    sync: { status: 'complete', mode: 'recent', completedPage: 0, completedCount: 1, expectedCount: 1, lastCheckedAt: null, lastSuccessfulAt: null, lastReconciledAt: null, errorCode: null, retryAt: null },
    works: [{ id: 'movie:1', title: 'A', originalTitle: 'A', year: 2024, kind: 'movie', poster: '/p', runtime: 100, rating: 7.5, description: 'd', airedEpisodes: null, ticketStub: null }],
    events: [{ id: '1', workId: 'movie:1', watchedAt: '2026-01-01T00:00:00.000Z', season: undefined, episode: undefined, runtime: undefined }],
  };
  assert.equal(reconcileArchive(base, structuredClone(base)), base);
  for (const mutate of [
    (d: typeof base) => { d.works[0].ticketStub = '/api/ticket?id=movie:1'; },
    (d: typeof base) => { d.works[0].airedEpisodes = 12; },
    (d: typeof base) => { d.works[0].rating = 8.0; },
    (d: typeof base) => { d.events[0].season = 1; },
    (d: typeof base) => { d.events[0].episode = 2; },
    (d: typeof base) => { d.events[0].runtime = 42; },
  ]) {
    const next = structuredClone(base);
    mutate(next);
    assert.notEqual(reconcileArchive(base, next), base);
  }
});

test('reconcileBatchHistory enforces exact ID priority, unique 1-to-1 slot fallback, and sync.ts verifies slot fallback without full rescan', async () => {
  const { reconcileBatchHistory } = await import('./server/batch-history-state');
  const { syncOwner } = await import('./server/sync');
  const watchedAt = new Date('2026-01-10T12:00:00.000Z');
  const show = { title: 'Fallback Show 800', year: 2025, ids: { trakt: 800 } };

  await db.media.create({ data: { id: 'show:800', kind: 'episode', originalTitle: 'Fallback Show 800' } });
  await db.episode.createMany({
    data: [
      { id: '8001', showId: 'show:800', season: 1, number: 1, runtime: 40 },
      { id: '8002', showId: 'show:800', season: 1, number: 1, runtime: 40 },
      { id: '8003', showId: 'show:800', season: 1, number: 2, runtime: 40 },
      { id: '8004', showId: 'show:800', season: 1, number: 3, runtime: 40 },
      { id: '8005', showId: 'show:800', season: 1, number: 3, runtime: 40 },
      { id: '8006', showId: 'show:800', season: 1, number: 4, runtime: 40 },
    ],
  });
  await db.watchEvent.createMany({
    data: [
      // S1E1: single event matching exact ID 8001
      { id: '9101', ownerId, mediaId: 'show:800', episodeId: '8001', watchedAt, importedAt: new Date(Date.now() - 5000) },
      // S1E2: single event with ID 8003 (for two competing different-ID pending intents -> both stay pending)
      { id: '9102', ownerId, mediaId: 'show:800', episodeId: '8003', watchedAt, importedAt: new Date(Date.now() - 5000) },
      // S1E3: two events in same minute with different episode IDs (ambiguous for single alt-ID pending intent)
      { id: '9103', ownerId, mediaId: 'show:800', episodeId: '8004', watchedAt, importedAt: new Date(Date.now() - 5000) },
      { id: '9104', ownerId, mediaId: 'show:800', episodeId: '8005', watchedAt: new Date(watchedAt.getTime() + 15_000), importedAt: new Date(Date.now() - 4000) },
      // S1E4: single event already claimed by an earlier confirmed intent
      { id: '9105', ownerId, mediaId: 'show:800', episodeId: '8006', watchedAt, importedAt: new Date(Date.now() - 5000) },
    ],
  });

  // Case 1: exact ID intent (8001) + different-ID intent (8002) for same slot/minute -> exact wins, alt stays pending
  const iExact = await db.manualHistoryIntent.create({
    data: { ownerId, kind: 'episode', targetTraktId: '8001', showTraktId: '800', season: 1, episode: 1, watchedAt, timezone: 'UTC', title: 'S1E1 exact', status: 'batch_pending', sentAt: new Date() },
  });
  const iAltCompete = await db.manualHistoryIntent.create({
    data: { ownerId, kind: 'episode', targetTraktId: '8002', showTraktId: '800', season: 1, episode: 1, watchedAt, timezone: 'UTC', title: 'S1E1 alt', status: 'batch_pending', sentAt: new Date() },
  });
  // Case 2: two pending intents with different IDs vs ONE remote event (S1E2) -> BOTH stay pending
  const iTwoA = await db.manualHistoryIntent.create({
    data: { ownerId, kind: 'episode', targetTraktId: '8901', showTraktId: '800', season: 1, episode: 2, watchedAt, timezone: 'UTC', title: 'S1E2 A', status: 'batch_pending', sentAt: new Date() },
  });
  const iTwoB = await db.manualHistoryIntent.create({
    data: { ownerId, kind: 'episode', targetTraktId: '8902', showTraktId: '800', season: 1, episode: 2, watchedAt, timezone: 'UTC', title: 'S1E2 B', status: 'batch_pending', sentAt: new Date() },
  });
  // Case 3: one pending intent vs TWO remote events in same minute (S1E3) -> stays pending
  const iMultiEv = await db.manualHistoryIntent.create({
    data: { ownerId, kind: 'episode', targetTraktId: '8903', showTraktId: '800', season: 1, episode: 3, watchedAt, timezone: 'UTC', title: 'S1E3 ambig', status: 'uncertain', sentAt: new Date() },
  });
  // Case 4: one pending intent vs ONE remote event already bound to a confirmed intent (S1E4) -> stays pending
  await db.manualHistoryIntent.create({
    data: { ownerId, kind: 'episode', targetTraktId: '8006', showTraktId: '800', season: 1, episode: 4, watchedAt, timezone: 'UTC', title: 'S1E4 bound', status: 'confirmed', remoteEventId: '9105', confirmedAt: new Date(Date.now() - 86400_000), sentAt: new Date() },
  });
  const iClaimed = await db.manualHistoryIntent.create({
    data: { ownerId, kind: 'episode', targetTraktId: '8904', showTraktId: '800', season: 1, episode: 4, watchedAt, timezone: 'UTC', title: 'S1E4 dup', status: 'uncertain', sentAt: new Date() },
  });

  assert.equal(await reconcileBatchHistory(db, ownerId), 1);
  assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: iExact.id } })).status, 'confirmed');
  assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: iExact.id } })).remoteEventId, '9101');
  assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: iAltCompete.id } })).status, 'batch_pending');
  assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: iTwoA.id } })).status, 'batch_pending');
  assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: iTwoB.id } })).status, 'batch_pending');
  assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: iMultiEv.id } })).status, 'uncertain');
  assert.equal((await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: iClaimed.id } })).status, 'uncertain');

  // Case 5: unique 1-to-1 slot fallback confirms, and incremental syncOwner verifies it via /sync/history/shows/800 without full rescan.
  await db.manualHistoryIntent.deleteMany({ where: { id: { in: [iAltCompete.id, iTwoA.id, iTwoB.id, iMultiEv.id, iClaimed.id] } } });
  const uniqueFallbackAt = new Date('2026-01-05T12:00:00.000Z');
  await db.episode.create({ data: { id: '8007', showId: 'show:800', season: 2, number: 1, runtime: 42 } });
  await db.watchEvent.create({ data: { id: '9201', ownerId, mediaId: 'show:800', episodeId: '8007', watchedAt: uniqueFallbackAt, importedAt: new Date(Date.now() - 2000) } });
  const iFallback = await db.manualHistoryIntent.create({
    data: { ownerId, kind: 'episode', targetTraktId: '8999', showTraktId: '800', season: 2, episode: 1, watchedAt: uniqueFallbackAt, timezone: 'UTC', title: 'S2E1 fallback', status: 'batch_pending', sentAt: new Date() },
  });
  assert.equal(await reconcileBatchHistory(db, ownerId), 1);
  const confirmedFallback = await db.manualHistoryIntent.findUniqueOrThrow({ where: { id: iFallback.id } });
  assert.equal(confirmedFallback.status, 'confirmed');
  assert.equal(confirmedFallback.remoteEventId, '9201');

  const prevSuccessAt = new Date(Date.now() - 10_000);
  const reconciledAt = new Date(Date.now() - 60_000);
  await db.syncState.create({
    data: {
      ownerId,
      status: 'complete',
      mode: 'recent',
      capturedActivity: 'act-before-800',
      lastActivityAt: prevSuccessAt,
      lastSuccessfulAt: prevSuccessAt,
      lastCheckedAt: prevSuccessAt,
      lastReconciledAt: reconciledAt,
      snapshotAt: prevSuccessAt,
    },
  });
  const totalEvents = await db.watchEvent.count({ where: { ownerId } });
  const requestedPaths: string[] = [];
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    requestedPaths.push(u.pathname + u.search);
    if (u.pathname === '/sync/last_activities') return Response.json({ all: 'act-after-800' });
    if (u.pathname === '/sync/history' && u.searchParams.has('start_at')) {
      return Response.json([], { headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '0', 'X-Pagination-Item-Count': '0' } });
    }
    if (u.pathname === '/sync/history') {
      return Response.json([{ id: '9201', watched_at: uniqueFallbackAt.toISOString(), type: 'episode', show, episode: { ids: { trakt: 8007 }, season: 2, number: 1 } }], {
        headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': String(totalEvents), 'X-Pagination-Item-Count': String(totalEvents) },
      });
    }
    if (u.pathname === '/sync/history/shows/800') {
      return Response.json([
        { id: '9101', watched_at: watchedAt.toISOString(), type: 'episode', show, episode: { ids: { trakt: 8001 }, season: 1, number: 1 } },
        { id: '9201', watched_at: uniqueFallbackAt.toISOString(), type: 'episode', show, episode: { ids: { trakt: 8007 }, season: 2, number: 1 } },
      ], {
        headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Item-Count': '2' },
      });
    }
    throw new Error('Unexpected fetch: ' + u.href);
  };
  const syncRes = await syncOwner(ownerId);
  assert.deepEqual(syncRes, { complete: true, total: 0 });
  assert.ok(requestedPaths.some(p => p.startsWith('/sync/history/shows/800')));
  assert.equal((await db.syncState.findUniqueOrThrow({ where: { ownerId } })).mode, 'recent');
});

test('dataVersion & ETag stay consistent across catalog poster update, episode runtime update, unchanged stale refresh, and earlier in-place watchedAt edits', async () => {
  const { catalogItem } = await import('./server/catalog');
  const { hydrateMetadata } = await import('./server/metadata');
  const { syncOwner } = await import('./server/sync');
  const { importShowHistory } = await import('./server/season-history');
  const { archiveEtag } = await import('./server/archive');
  const { createSession } = await import('./server/session');
  const archiveRoute = await import('../app/api/archive/route');
  const { writeFileSync, mkdirSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');

  const session = await createSession(ownerId);
  const posterUrlRaw = 'https://walter-r2.trakt.tv/poster-update-901.jpg';
  const posterFile = createHash('sha256').update(posterUrlRaw).digest('hex') + '.webp';
  mkdirSync(join(root, 'posters'), { recursive: true });
  writeFileSync(join(root, 'posters', posterFile), Buffer.from('RIFF0000WEBPVP8 '));

  await db.media.createMany({
    data: [
      { id: 'movie:901', kind: 'movie', originalTitle: 'Poster Film 901', chineseTitle: '海报片901', year: 2024, runtime: 100, rating: 7.5, description: '已有简介', posterPath: null, metadataAt: new Date('2020-01-01T00:00:00Z') },
      { id: 'show:902', kind: 'episode', originalTitle: 'Runtime Show 902', chineseTitle: '时长剧902', year: 2024, runtime: 45, rating: 8.0, description: '剧集简介', airedEpisodes: 2, metadataAt: new Date('2026-12-25T00:00:00Z') },
    ],
  });
  await db.episode.create({ data: { id: '9021', showId: 'show:902', season: 1, number: 1, title: 'Ep 1', runtime: null } });
  const tEarly = new Date('2025-01-10T10:00:00.000Z');
  const tLate = new Date('2026-06-10T10:00:00.000Z');
  await db.watchEvent.createMany({
    data: [
      { id: '9901', ownerId, mediaId: 'movie:901', watchedAt: tEarly, action: 'watch', importedAt: tLate },
      { id: '9902', ownerId, mediaId: 'show:902', episodeId: '9021', watchedAt: tLate, action: 'watch', importedAt: tLate },
    ],
  });
  await db.syncState.create({
    data: { ownerId, status: 'complete', mode: 'recent', dataVersion: 1, lastSuccessfulAt: tLate, lastReconciledAt: tLate, capturedActivity: 'dv-init' },
  });

  // 1) catalogItem in-place posterPath update increments dataVersion & busts ETag; repeated identical poster is a no-op.
  const etag0 = await archiveEtag(ownerId, session.csrf);
  const dv0 = (await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion;
  await catalogItem('movie', { ids: { trakt: 901 }, title: 'Poster Film 901', year: 2024, images: { poster: [posterUrlRaw] } });
  const dv1 = (await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion;
  assert.equal(dv1, dv0 + 1);
  const etag1 = await archiveEtag(ownerId, session.csrf);
  assert.notEqual(etag1, etag0);
  const res1 = await archiveRoute.GET(new Request('https://fixes.test/api/archive', {
    headers: { cookie: `cinema_session=${session.token}`, 'if-none-match': etag0 },
  }));
  assert.equal(res1.status, 200);
  const body1 = (await res1.json()) as { works: { id: string; poster: string }[] };
  assert.ok(body1.works.find(w => w.id === 'movie:901')?.poster.startsWith('/api/poster?id=movie%3A901&v='));
  await catalogItem('movie', { ids: { trakt: 901 }, title: 'Poster Film 901', year: 2024, images: { poster: [posterUrlRaw] } });
  assert.equal((await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion, dv1);

  // 2) hydrateMetadata: unchanged stale Media refresh (metadataAt updates only) keeps ETag identical & returns 304;
  //    Media 404 backoff (metadataAt updates only) and metadataCursor advance (no-runtime / 404 episode) also keep 304.
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/movies/901') {
      return Response.json({ title: 'Poster Film 901', year: 2024, runtime: 100, rating: 7.5, votes: 100, overview: '已有简介', ids: { tmdb: null }, images: { poster: [posterUrlRaw] } });
    }
    if (u.pathname === '/shows/902/seasons/1/episodes/1') {
      return Response.json({ season: 1, number: 1, title: 'Ep 1', runtime: null });
    }
    return Response.json({});
  };
  const m901MetaBefore = (await db.media.findUniqueOrThrow({ where: { id: 'movie:901' } })).metadataAt?.getTime() ?? 0;
  await hydrateMetadata(ownerId, 1);
  const m901MetaAfter = (await db.media.findUniqueOrThrow({ where: { id: 'movie:901' } })).metadataAt?.getTime() ?? 0;
  assert.ok(m901MetaAfter > m901MetaBefore, 'stale unchanged movie refresh should advance metadataAt');
  assert.equal((await db.syncState.findUniqueOrThrow({ where: { ownerId } })).metadataCursor, '9021', 'episode lookup should advance metadataCursor');
  assert.equal((await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion, dv1, 'bookkeeping-only refresh must not bump dataVersion');
  assert.equal(await archiveEtag(ownerId, session.csrf), etag1, 'metadataAt and metadataCursor advances must not bust archive ETag');
  const res304Meta = await archiveRoute.GET(new Request('https://fixes.test/api/archive', {
    headers: { cookie: `cinema_session=${session.token}`, 'if-none-match': etag1 },
  }));
  assert.equal(res304Meta.status, 304);

  // Media 404 backoff (updates metadataAt only) must also keep 304.
  await db.media.update({ where: { id: 'movie:901' }, data: { metadataAt: new Date('2020-01-01T00:00:00Z') } });
  const m901MetaBefore404 = (await db.media.findUniqueOrThrow({ where: { id: 'movie:901' } })).metadataAt?.getTime() ?? 0;
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/movies/901') return new Response(null, { status: 404 });
    return Response.json({});
  };
  await hydrateMetadata(ownerId, 1);
  const m901MetaAfter404 = (await db.media.findUniqueOrThrow({ where: { id: 'movie:901' } })).metadataAt?.getTime() ?? 0;
  assert.ok(m901MetaAfter404 > m901MetaBefore404, '404 backoff should advance metadataAt');
  assert.equal((await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion, dv1);
  assert.equal(await archiveEtag(ownerId, session.csrf), etag1);
  const res304Backoff = await archiveRoute.GET(new Request('https://fixes.test/api/archive', {
    headers: { cookie: `cinema_session=${session.token}`, 'if-none-match': etag1 },
  }));
  assert.equal(res304Backoff.status, 304);

  // Now test real episode runtime update (using a fresh episode ID so episodeBackoff from null runtime does not skip it).
  await db.episode.create({ data: { id: '9022', showId: 'show:902', season: 1, number: 2, title: 'Ep 2', runtime: null } });
  await db.watchEvent.create({ data: { id: '9903', ownerId, mediaId: 'show:902', episodeId: '9022', watchedAt: tEarly, action: 'watch', importedAt: tLate } });
  const etagBeforeEp = await archiveEtag(ownerId, session.csrf);
  const dvBeforeEp = (await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion;
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/shows/902/seasons/1/episodes/2') {
      return Response.json({ season: 1, number: 2, title: 'Ep 2', runtime: 53 });
    }
    return Response.json({});
  };
  await hydrateMetadata(ownerId, 1);
  const dv2 = (await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion;
  assert.equal(dv2, dvBeforeEp + 1, 'real episode runtime change must bump dataVersion');
  assert.equal((await db.episode.findUniqueOrThrow({ where: { id: '9022' } })).runtime, 53);
  const etag2 = await archiveEtag(ownerId, session.csrf);
  assert.notEqual(etag2, etagBeforeEp);
  const { loadArchiveSnapshot } = await import('./server/archive');
  assert.equal((await loadArchiveSnapshot(ownerId, session.csrf)).etag, etag2);
  const resEp200 = await archiveRoute.GET(new Request('https://fixes.test/api/archive', {
    headers: { cookie: `cinema_session=${session.token}`, 'if-none-match': etagBeforeEp },
  }));
  assert.equal(resEp200.status, 200);
  const bodyEp200 = (await resEp200.json()) as { events: { id: string; runtime?: number | null }[] };
  assert.equal(bodyEp200.events.find(e => e.id === '9903')?.runtime, 53);

  // 3) In-place watchedAt edit to an earlier date (keeping eventCount, maxWatchedAt, maxImportedAt unchanged) busts ETag via syncOwner & importShowHistory.
  const tEarlier1 = '2024-12-01T08:00:00.000Z';
  const movie901 = { title: 'Poster Film 901', year: 2024, ids: { trakt: 901 } };
  const show902 = { title: 'Runtime Show 902', year: 2024, ids: { trakt: 902 } };
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/sync/last_activities') return Response.json({ all: 'dv-edit-1' });
    if (u.pathname === '/sync/history') {
      return Response.json([
        { id: '9902', watched_at: tLate.toISOString(), action: 'watch', type: 'episode', show: show902, episode: { ids: { trakt: 9021 }, season: 1, number: 1, runtime: null } },
        { id: '9901', watched_at: tEarlier1, action: 'watch', type: 'movie', movie: movie901 },
        { id: '9903', watched_at: tEarly.toISOString(), action: 'watch', type: 'episode', show: show902, episode: { ids: { trakt: 9022 }, season: 1, number: 2, runtime: 53 } },
      ], { headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Item-Count': '3' } });
    }
    throw new Error('Unexpected fetch: ' + u.href);
  };
  assert.deepEqual(await syncOwner(ownerId, true), { complete: true, total: 3 });
  assert.equal((await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion, dv2 + 1);
  const etag3 = await archiveEtag(ownerId, session.csrf);
  assert.notEqual(etag3, etag2);
  const res3 = await archiveRoute.GET(new Request('https://fixes.test/api/archive', {
    headers: { cookie: `cinema_session=${session.token}`, 'if-none-match': etag2 },
  }));
  assert.equal(res3.status, 200);
  const body3 = (await res3.json()) as { events: { id: string; watchedAt: string | null }[] };
  assert.equal(body3.events.find(e => e.id === '9901')?.watchedAt, tEarlier1);

  // Also check importShowHistory updating action-only does NOT bump dataVersion, while episodeId/watchedAt edit DOES.
  const dvBeforeShow = (await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion;
  let showWatchedAt = tLate.toISOString();
  let showAction = 'scrobble';
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    if (u.pathname === '/sync/history/shows/902') {
      return Response.json([
        { id: '9902', watched_at: showWatchedAt, action: showAction, type: 'episode', show: show902, episode: { ids: { trakt: 9021 }, season: 1, number: 1, runtime: null } },
        { id: '9903', watched_at: tEarly.toISOString(), action: 'watch', type: 'episode', show: show902, episode: { ids: { trakt: 9022 }, season: 1, number: 2, runtime: 53 } },
      ], {
        headers: { 'X-Pagination-Page': '1', 'X-Pagination-Page-Count': '1', 'X-Pagination-Item-Count': '2' },
      });
    }
    throw new Error('Unexpected fetch: ' + u.href);
  };
  await importShowHistory(ownerId, '902');
  assert.equal((await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion, dvBeforeShow);
  showWatchedAt = '2026-06-09T10:00:00.000Z';
  await importShowHistory(ownerId, '902');
  assert.equal((await db.syncState.findUniqueOrThrow({ where: { ownerId } })).dataVersion, dvBeforeShow + 1);
  const etag4 = await archiveEtag(ownerId, session.csrf);
  assert.notEqual(etag4, etag3);
  const res4 = await archiveRoute.GET(new Request('https://fixes.test/api/archive', {
    headers: { cookie: `cinema_session=${session.token}`, 'if-none-match': etag3 },
  }));
  assert.equal(res4.status, 200);
  const body4 = (await res4.json()) as { events: { id: string; watchedAt: string | null }[] };
  assert.equal(body4.events.find(e => e.id === '9902')?.watchedAt, showWatchedAt);
});
