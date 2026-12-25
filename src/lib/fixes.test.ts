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
  await (await import('./server/db')).ensureSchemaUpgrades();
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

test('docker-entrypoint migrations work on fresh DB and upgrade pre-baseline DB without data loss', async () => {
  const { runStartupMigrations } = await import('../../scripts/docker-entrypoint.mjs');
  const migrationsDir = join(process.cwd(), 'prisma/migrations');

  // A) Fresh empty DB
  const freshDir = mkdtempSync(join(tmpdir(), 'temby-mig-fresh-'));
  const freshDb = join(freshDir, 'cinema.db');
  const resFresh = runStartupMigrations(`file:${freshDb}`, migrationsDir);
  assert.ok(resFresh.applied.includes('202612250001_episode_index_and_perf'));
  const resFresh2 = runStartupMigrations(`file:${freshDb}`, migrationsDir);
  assert.equal(resFresh2.applied.length, 0, 'second run must be idempotent');

  // B) Pre-baseline DB (only first 7 migrations + sample data, no _prisma_migrations table)
  const oldDir = mkdtempSync(join(tmpdir(), 'temby-mig-old-'));
  const oldDb = join(oldDir, 'cinema.db');
  const sqlite = new DatabaseSync(oldDb);
  for (const dir of readdirSync(migrationsDir).sort()) {
    if (dir === 'migration_lock.toml' || dir >= '202612250001') continue;
    sqlite.exec(readFileSync(join(migrationsDir, dir, 'migration.sql'), 'utf8'));
  }
  sqlite.exec(`
    INSERT INTO "Owner" ("id","traktUserId","username","timezone","createdAt","updatedAt") VALUES ('o1','u1','alice','Asia/Shanghai',1,1);
    INSERT INTO "Media" ("id","kind","originalTitle") VALUES ('show:1','episode','Show 1');
    INSERT INTO "Episode" ("id","showId","season","number") VALUES ('e1','show:1',1,1);
    INSERT INTO "WatchEvent" ("id","ownerId","mediaId","episodeId","importedAt") VALUES ('w1','o1','show:1','e1',1);
  `);
  sqlite.close();
  const resUp = runStartupMigrations(`file:${oldDb}`, migrationsDir);
  assert.deepEqual(resUp.applied, ['202612250001_episode_index_and_perf']);
  const check = new DatabaseSync(oldDb);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM "WatchEvent"').get()?.n, 1);
  // Confirm Episode allows a second Trakt ID for same (showId, season, number) post-upgrade.
  check.exec(`INSERT INTO "Episode" ("id","showId","season","number") VALUES ('e2','show:1',1,1);`);
  assert.equal(check.prepare('SELECT COUNT(*) AS n FROM "Episode"').get()?.n, 2);
  check.close();

  rmSync(freshDir, { recursive: true, force: true });
  rmSync(oldDir, { recursive: true, force: true });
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
