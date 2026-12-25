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

/**
 * Splits a SQLite migration script into standalone statements, skipping empty segments.
 */
function execSqlScript(sqlite, sql) {
  sqlite.exec(sql);
}

/**
 * Applies pending Prisma SQLite migrations safely and idempotently before booting server.js.
 * Supports:
 * 1) Brand-new empty databases (creates all tables and records _prisma_migrations).
 * 2) Existing databases already managed by Prisma Migrate (applies only unrecorded migrations).
 * 3) Existing databases initialized without _prisma_migrations (baselines existing tables, then
 *    applies incremental 202612250001+ upgrades idempotently without losing any data).
 */
export function runStartupMigrations(databaseUrl = process.env.DATABASE_URL, migrationsDir = resolve(process.cwd(), 'prisma/migrations')) {
  const dbPath = parseSqlitePath(databaseUrl);
  if (!dbPath || !existsSync(migrationsDir)) return { skipped: true, applied: [] };

  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const migrationNames = readdirSync(migrationsDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && existsSync(join(migrationsDir, d.name, 'migration.sql')))
    .map(d => d.name)
    .sort();

  const sqlite = new DatabaseSync(dbPath, { timeout: 15000 });
  const applied = [];
  try {
    sqlite.exec('PRAGMA foreign_keys=ON;');
    sqlite.exec('PRAGMA busy_timeout=15000;');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
        "id" TEXT PRIMARY KEY NOT NULL,
        "checksum" TEXT NOT NULL,
        "finished_at" DATETIME,
        "migration_name" TEXT NOT NULL,
        "logs" TEXT,
        "rolled_back_at" DATETIME,
        "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
        "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
      );
    `);

    const existingRows = sqlite.prepare('SELECT "migration_name", "finished_at" FROM "_prisma_migrations" WHERE "rolled_back_at" IS NULL').all();
    const finished = new Set(existingRows.filter(r => r.finished_at != null).map(r => String(r.migration_name)));

    const userTables = new Set(
      sqlite.prepare(`SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" NOT LIKE 'sqlite_%' AND "name" != '_prisma_migrations'`).all().map(r => String(r.name))
    );
    const hasOwnerTable = userTables.has('Owner');
    const isPreBaselineDb = hasOwnerTable && finished.size === 0;

    for (const name of migrationNames) {
      if (finished.has(name)) continue;
      const sql = readFileSync(join(migrationsDir, name, 'migration.sql'), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');

      // If database already existed with tables before _prisma_migrations was recorded,
      // baseline the original 20261027..20261121 migrations without re-running non-idempotent CREATE/ALTER TABLEs.
      if (isPreBaselineDb && name < '202612250001') {
        sqlite.prepare(`
          INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count")
          VALUES (?, ?, ?, ?, NULL, NULL, ?, 1)
        `).run(randomUUID(), checksum, new Date().toISOString(), name, new Date().toISOString());
        continue;
      }

      sqlite.exec('BEGIN IMMEDIATE');
      try {
        // For incremental 202612250001+ migrations on pre-existing DBs, skip ADD COLUMN if already added by runtime upgrades.
        if (name === '202612250001_episode_index_and_perf') {
          execSqlScript(sqlite, `
            DROP INDEX IF EXISTS "Episode_showId_season_number_key";
            CREATE INDEX IF NOT EXISTS "Episode_showId_season_number_idx" ON "Episode"("showId", "season", "number");
            DROP INDEX IF EXISTS "WatchEvent_ownerId_watchedAt_idx";
            CREATE INDEX IF NOT EXISTS "WatchEvent_ownerId_importedAt_idx" ON "WatchEvent"("ownerId", "importedAt");
            CREATE INDEX IF NOT EXISTS "Media_metadataAt_idx" ON "Media"("metadataAt");
          `);
          const cols = new Set(sqlite.prepare('PRAGMA table_info("SyncState")').all().map(c => String(c.name)));
          if (cols.size > 0 && !cols.has('consecutiveFailures')) {
            sqlite.exec('ALTER TABLE "SyncState" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0;');
          }
          if (cols.size > 0 && !cols.has('dataVersion')) {
            sqlite.exec('ALTER TABLE "SyncState" ADD COLUMN "dataVersion" INTEGER NOT NULL DEFAULT 0;');
          }
        } else {
          execSqlScript(sqlite, sql);
        }
        const nowIso = new Date().toISOString();
        sqlite.prepare(`
          INSERT INTO "_prisma_migrations" ("id", "checksum", "finished_at", "migration_name", "logs", "rolled_back_at", "started_at", "applied_steps_count")
          VALUES (?, ?, ?, ?, NULL, NULL, ?, 1)
        `).run(randomUUID(), checksum, nowIso, name, nowIso);
        sqlite.exec('COMMIT');
        applied.push(name);
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    }
    return { skipped: false, applied };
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
  } catch (err) {
    console.error('[startup] SQLite migration failed:', err instanceof Error ? err.message : 'unknown');
    process.exit(1);
  }
  await import('./server.js');
}
