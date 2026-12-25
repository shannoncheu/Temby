import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

/**
 * Resolves a Prisma SQLite `file:` URL to an absolute filesystem path, stripping query/hash params.
 */
function parseSqlitePath(rawUrl) {
  if (!rawUrl || !rawUrl.startsWith('file:')) return null;
  const qIdx = rawUrl.indexOf('?');
  const hIdx = rawUrl.indexOf('#');
  const end = qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
  const pathPart = (end === -1 ? rawUrl : rawUrl.slice(0, end)).slice(5);
  if (!pathPart || pathPart === ':memory:') return null;
  return pathPart.startsWith('/') ? pathPart : resolve(pathPart);
}

function listTables(sqlite) {
  return new Set(
    sqlite
      .prepare(`SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%'`)
      .all()
      .map(r => String(r.name)),
  );
}

function tableInfoMap(sqlite, table) {
  const map = new Map();
  for (const row of sqlite.prepare(`PRAGMA table_info("${table}")`).all()) {
    map.set(String(row.name), row);
  }
  return map;
}

function indexSet(sqlite, table) {
  const set = new Set();
  for (const row of sqlite.prepare(`PRAGMA index_list("${table}")`).all()) {
    set.add(String(row.name));
  }
  return set;
}

function hasColumns(info, required) {
  return required.every(col => info.has(col));
}

function hasIndexes(indexes, required) {
  return required.every(idx => indexes.has(idx));
}

const SYNC_COUNTER_COLUMNS = new Set(['consecutiveFailures', 'dataVersion']);

function normalizeSqliteDefault(val) {
  if (val === null || val === undefined) return null;
  return String(val).trim().replace(/^\((.*)\)$/, '$1').trim();
}

function isCompatibleSyncCounterColumn(col) {
  if (!col) return false;
  const type = String(col.type ?? '').trim().toUpperCase();
  const notNull = Number(col.notnull) === 1;
  const def = normalizeSqliteDefault(col.dflt_value);
  return type === 'INTEGER' && notNull && def === '0';
}

function assertCompatibleSyncCounterColumn(table, column, col) {
  if (isCompatibleSyncCounterColumn(col)) return;
  const actualType = col ? (String(col.type ?? '').trim() || '<empty>') : '<missing>';
  const actualNull = col ? (Number(col.notnull) === 1 ? 'NOT NULL' : 'NULLABLE') : '<missing>';
  const actualDefault = col ? (col.dflt_value == null ? 'NULL' : String(col.dflt_value)) : '<missing>';
  throw new Error(
    `Incompatible existing column "${table}"."${column}": found ${actualType} ${actualNull} DEFAULT ${actualDefault}, expected INTEGER NOT NULL DEFAULT 0. Refusing to drop the column or rebuild the table automatically.`,
  );
}

function assertNoNullSyncCounterRows(sqlite) {
  const row = sqlite
    .prepare('SELECT COUNT(*) AS n FROM "SyncState" WHERE "consecutiveFailures" IS NULL OR "dataVersion" IS NULL')
    .get();
  const count = Number(row?.n ?? 0);
  if (count > 0) {
    throw new Error(
      `Incompatible data in "SyncState": found ${count} row(s) with NULL consecutiveFailures or dataVersion. Refusing to modify production rows automatically.`,
    );
  }
}

/**
 * Verifies against actual SQLite schema metadata (tables, columns, nullability, indexes)
 * whether a given migration's effect is already present in the database.
 */
function isMigrationSatisfied(sqlite, name) {
  const tables = listTables(sqlite);
  switch (name) {
    case '202610270001_init': {
      if (!['Owner', 'Media', 'Episode', 'WatchEvent', 'SyncState'].every(t => tables.has(t))) return false;
      const ownerCols = tableInfoMap(sqlite, 'Owner');
      const mediaCols = tableInfoMap(sqlite, 'Media');
      const episodeCols = tableInfoMap(sqlite, 'Episode');
      const watchCols = tableInfoMap(sqlite, 'WatchEvent');
      const syncCols = tableInfoMap(sqlite, 'SyncState');
      if (!hasColumns(ownerCols, ['id', 'traktUserId', 'username', 'timezone', 'encryptedAccessToken', 'encryptedRefreshToken', 'tokenExpiresAt', 'avatarPath', 'createdAt', 'updatedAt'])) return false;
      if (!hasColumns(mediaCols, ['id', 'kind', 'originalTitle', 'chineseTitle', 'year', 'tmdbId', 'runtime', 'rating', 'posterPath', 'metadataAt'])) return false;
      if (!hasColumns(episodeCols, ['id', 'showId', 'season', 'number', 'title', 'runtime'])) return false;
      if (!hasColumns(watchCols, ['id', 'ownerId', 'mediaId', 'episodeId', 'watchedAt', 'importedAt', 'action'])) return false;
      if (!hasColumns(syncCols, ['ownerId', 'status', 'completedPage', 'snapshotAt', 'lastActivityAt', 'lastSuccessfulAt', 'lastReconciledAt', 'leaseExpiresAt', 'errorCode'])) return false;
      const ownerIdx = indexSet(sqlite, 'Owner');
      const epIdx = indexSet(sqlite, 'Episode');
      const watchIdx = indexSet(sqlite, 'WatchEvent');
      if (!hasIndexes(ownerIdx, ['Owner_traktUserId_key'])) return false;
      if (!hasIndexes(watchIdx, ['WatchEvent_ownerId_mediaId_watchedAt_idx', 'WatchEvent_episodeId_idx'])) return false;
      if (!epIdx.has('Episode_showId_season_number_key') && !epIdx.has('Episode_showId_season_number_idx')) return false;
      if (!watchIdx.has('WatchEvent_ownerId_watchedAt_idx') && !watchIdx.has('WatchEvent_ownerId_importedAt_idx')) return false;
      return true;
    }
    case '202610270002_real_trakt': {
      if (!['Owner', 'Media', 'WatchEvent', 'SyncState', 'Session', 'OAuthAttempt'].every(t => tables.has(t))) return false;
      const ownerCols = tableInfoMap(sqlite, 'Owner');
      const mediaCols = tableInfoMap(sqlite, 'Media');
      const watchCols = tableInfoMap(sqlite, 'WatchEvent');
      const syncCols = tableInfoMap(sqlite, 'SyncState');
      const sessionCols = tableInfoMap(sqlite, 'Session');
      const oauthCols = tableInfoMap(sqlite, 'OAuthAttempt');
      if (!hasColumns(mediaCols, ['airedEpisodes', 'description'])) return false;
      if (!hasColumns(ownerCols, ['refreshLeaseUntil'])) return false;
      if (!hasColumns(syncCols, ['runId', 'expectedCount', 'completedCount', 'retryAt', 'metadataCursor', 'mode', 'rangeStart', 'capturedActivity'])) return false;
      if (!hasColumns(watchCols, ['seenRun'])) return false;
      if (Number(watchCols.get('watchedAt')?.notnull ?? 1) !== 0) return false;
      if (!hasColumns(sessionCols, ['id', 'ownerId', 'csrf', 'expiresAt'])) return false;
      if (!hasColumns(oauthCols, ['id', 'verifier', 'expiresAt'])) return false;
      const sessionIdx = indexSet(sqlite, 'Session');
      const watchIdx = indexSet(sqlite, 'WatchEvent');
      if (!hasIndexes(sessionIdx, ['Session_expiresAt_idx'])) return false;
      if (!hasIndexes(watchIdx, ['WatchEvent_ownerId_mediaId_watchedAt_idx', 'WatchEvent_episodeId_idx'])) return false;
      if (!watchIdx.has('WatchEvent_ownerId_watchedAt_idx') && !watchIdx.has('WatchEvent_ownerId_importedAt_idx')) return false;
      return true;
    }
    case '202610270003_sync_poll_interval': {
      if (!tables.has('SyncState')) return false;
      return tableInfoMap(sqlite, 'SyncState').has('lastCheckedAt');
    }
    case '202610270004_manual_history': {
      if (!tables.has('ManualHistoryIntent')) return false;
      const cols = tableInfoMap(sqlite, 'ManualHistoryIntent');
      if (!hasColumns(cols, [
        'id', 'ownerId', 'kind', 'targetTraktId', 'showTraktId', 'season', 'episode',
        'watchedAt', 'timezone', 'title', 'year', 'posterPath', 'status', 'errorCode',
        'remoteEventId', 'sentAt', 'confirmedAt', 'leaseExpiresAt', 'createdAt', 'updatedAt',
      ])) return false;
      const idx = indexSet(sqlite, 'ManualHistoryIntent');
      return hasIndexes(idx, [
        'ManualHistoryIntent_ownerId_status_createdAt_idx',
        'ManualHistoryIntent_ownerId_kind_targetTraktId_watchedAt_key',
      ]);
    }
    case '202610290001_history_date_edits': {
      if (!tables.has('HistoryDateEdit') || !tables.has('HistoryDateEditItem')) return false;
      const editCols = tableInfoMap(sqlite, 'HistoryDateEdit');
      const itemCols = tableInfoMap(sqlite, 'HistoryDateEditItem');
      if (!hasColumns(editCols, [
        'id', 'ownerId', 'activeOwnerKey', 'scope', 'mode', 'timezone',
        'status', 'errorCode', 'confirmedAt', 'retryAt', 'createdAt', 'updatedAt',
      ])) return false;
      if (!hasColumns(itemCols, [
        'id', 'operationId', 'oldEventId', 'mediaId', 'episodeId', 'targetId',
        'title', 'season', 'episode', 'oldWatchedAt', 'newWatchedAt', 'status',
        'errorCode', 'originalJson', 'baselineIds', 'deleteSentAt', 'addSentAt',
        'newEventId', 'updatedAt',
      ])) return false;
      const editIdx = indexSet(sqlite, 'HistoryDateEdit');
      const itemIdx = indexSet(sqlite, 'HistoryDateEditItem');
      return (
        hasIndexes(editIdx, ['HistoryDateEdit_activeOwnerKey_key', 'HistoryDateEdit_ownerId_createdAt_idx']) &&
        hasIndexes(itemIdx, ['HistoryDateEditItem_operationId_oldEventId_key', 'HistoryDateEditItem_operationId_status_idx'])
      );
    }
    case '202611160001_ticket_stub': {
      if (!tables.has('TicketStub')) return false;
      const cols = tableInfoMap(sqlite, 'TicketStub');
      if (!hasColumns(cols, ['id', 'ownerId', 'mediaId', 'filePath', 'createdAt', 'updatedAt'])) return false;
      const idx = indexSet(sqlite, 'TicketStub');
      return hasIndexes(idx, ['TicketStub_ownerId_mediaId_key', 'TicketStub_ownerId_idx']);
    }
    case '202611210001_archive_query_indexes': {
      if (!tables.has('WatchEvent') || !tables.has('ManualHistoryIntent')) return false;
      return (
        indexSet(sqlite, 'WatchEvent').has('WatchEvent_ownerId_watchedAt_id_idx') &&
        indexSet(sqlite, 'ManualHistoryIntent').has('ManualHistoryIntent_ownerId_status_confirmedAt_idx')
      );
    }
    case '202612250001_episode_index_and_perf': {
      if (!tables.has('Episode') || !tables.has('WatchEvent') || !tables.has('Media') || !tables.has('SyncState')) return false;
      const epIdx = indexSet(sqlite, 'Episode');
      const watchIdx = indexSet(sqlite, 'WatchEvent');
      const mediaIdx = indexSet(sqlite, 'Media');
      const syncCols = tableInfoMap(sqlite, 'SyncState');
      return (
        !epIdx.has('Episode_showId_season_number_key') &&
        epIdx.has('Episode_showId_season_number_idx') &&
        !watchIdx.has('WatchEvent_ownerId_watchedAt_idx') &&
        watchIdx.has('WatchEvent_ownerId_importedAt_idx') &&
        mediaIdx.has('Media_metadataAt_idx') &&
        isCompatibleSyncCounterColumn(syncCols.get('consecutiveFailures')) &&
        isCompatibleSyncCounterColumn(syncCols.get('dataVersion'))
      );
    }
    default:
      return false;
  }
}

function splitSqlStatements(sql) {
  const withoutComments = sql
    .split(/\r?\n/)
    .filter(line => !line.trimStart().startsWith('--'))
    .join('\n');
  return withoutComments
    .split(';')
    .map(stmt => stmt.trim())
    .filter(Boolean);
}

function executeMigrationStatements(sqlite, sql) {
  const statements = splitSqlStatements(sql);
  for (const stmt of statements) {
    if (/^PRAGMA\s+(foreign_keys|defer_foreign_keys)\s*=/i.test(stmt)) {
      continue;
    }
    const addCol = stmt.match(/^ALTER\s+TABLE\s+"([^"]+)"\s+ADD\s+COLUMN\s+"([^"]+)"/i);
    if (addCol) {
      const [, table, column] = addCol;
      const cols = tableInfoMap(sqlite, table);
      if (cols.has(column)) {
        if (table === 'SyncState' && SYNC_COUNTER_COLUMNS.has(column)) {
          assertCompatibleSyncCounterColumn(table, column, cols.get(column));
        }
        continue;
      }
    }
    sqlite.exec(`${stmt};`);
  }
}

function recordMigration(sqlite, name, checksum, startedAt, finishedAt) {
  sqlite
    .prepare(`
      INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count")
      VALUES (?, ?, ?, ?, NULL, NULL, ?, 1)
    `)
    .run(randomUUID(), checksum, finishedAt, name, startedAt);
}

/**
 * Single Prisma-6-compatible SQLite migration runner invoked before booting the server.
 * Supports fresh DBs, Prisma-managed DBs, partially upgraded DBs, and pre-baseline DBs
 * missing `_prisma_migrations` by validating actual SQLite schema metadata per migration.
 */
export function runStartupMigrations(databaseUrl = process.env.DATABASE_URL, migrationsDir = resolve(process.cwd(), 'prisma/migrations')) {
  const dbPath = parseSqlitePath(databaseUrl);
  if (!dbPath || !existsSync(migrationsDir)) return { skipped: true, applied: [], baselined: [] };

  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const migrationNames = readdirSync(migrationsDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(migrationsDir, d.name, 'migration.sql')))
    .map(d => d.name)
    .sort();

  const sqlite = new DatabaseSync(dbPath, { timeout: 15000 });
  const applied = [];
  const baselined = [];
  try {
    sqlite.exec('PRAGMA foreign_keys=ON;');
    sqlite.exec('PRAGMA busy_timeout=15000;');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
        "id"                    TEXT PRIMARY KEY NOT NULL,
        "checksum"              TEXT NOT NULL,
        "finished_at"           DATETIME,
        "migration_name"        TEXT NOT NULL,
        "logs"                  TEXT,
        "rolled_back_at"        DATETIME,
        "started_at"            DATETIME NOT NULL DEFAULT current_timestamp,
        "applied_steps_count"   INTEGER UNSIGNED NOT NULL DEFAULT 0
      );
    `);

    const existingRows = sqlite
      .prepare('SELECT "migration_name", "finished_at" FROM "_prisma_migrations" WHERE "rolled_back_at" IS NULL')
      .all();
    const unfinished = existingRows.filter(r => r.finished_at == null).map(r => String(r.migration_name));
    if (unfinished.length > 0) {
      throw new Error(`Unfinished Prisma migration(s) detected: ${unfinished.join(', ')}`);
    }
    const finished = new Set(existingRows.map(r => String(r.migration_name)));

    for (const name of migrationNames) {
      if (finished.has(name)) continue;
      const sqlBytes = readFileSync(join(migrationsDir, name, 'migration.sql'));
      const sql = sqlBytes.toString('utf8');
      const checksum = createHash('sha256').update(sqlBytes).digest('hex');

      if (isMigrationSatisfied(sqlite, name)) {
        const nowMs = Date.now();
        recordMigration(sqlite, name, checksum, nowMs, nowMs);
        baselined.push(name);
        continue;
      }

      const disablesForeignKeys = /PRAGMA\s+foreign_keys\s*=\s*OFF/i.test(sql);
      const startedAt = Date.now();
      if (disablesForeignKeys) {
        sqlite.exec('PRAGMA foreign_keys=OFF;');
      }
      try {
        sqlite.exec('BEGIN IMMEDIATE;');
        try {
          executeMigrationStatements(sqlite, sql);
          if (disablesForeignKeys) {
            const violations = sqlite.prepare('PRAGMA foreign_key_check').all();
            if (violations.length > 0) {
              throw new Error(`Foreign key check failed during migration ${name}: ${violations.length} violation(s)`);
            }
          }
          recordMigration(sqlite, name, checksum, startedAt, Date.now());
          sqlite.exec('COMMIT;');
          applied.push(name);
        } catch (err) {
          sqlite.exec('ROLLBACK;');
          throw err;
        }
      } finally {
        if (disablesForeignKeys) {
          sqlite.exec('PRAGMA foreign_keys=ON;');
        }
      }
    }
    if (migrationNames.includes('202612250001_episode_index_and_perf') && listTables(sqlite).has('SyncState')) {
      const syncCols = tableInfoMap(sqlite, 'SyncState');
      assertCompatibleSyncCounterColumn('SyncState', 'consecutiveFailures', syncCols.get('consecutiveFailures'));
      assertCompatibleSyncCounterColumn('SyncState', 'dataVersion', syncCols.get('dataVersion'));
      assertNoNullSyncCounterRows(sqlite);
    }
    return { skipped: false, applied, baselined };
  } finally {
    sqlite.close();
  }
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  try {
    const res = runStartupMigrations();
    if (res.applied.length > 0) {
      console.log(`[startup] applied ${res.applied.length} SQLite migration(s): ${res.applied.join(', ')}`);
    }
    if (res.baselined.length > 0) {
      console.log(`[startup] baselined ${res.baselined.length} verified SQLite migration(s): ${res.baselined.join(', ')}`);
    }
  } catch (err) {
    console.error('[startup] SQLite migration failed:', err instanceof Error ? err.message : 'unknown');
    process.exit(1);
  }
  await import('./server.js');
}
