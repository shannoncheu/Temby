import { PrismaClient } from '@prisma/client';
import { sqliteDatabaseUrl } from './config';

const globalDb = globalThis as unknown as { cinemaDb?: PrismaClient };
const effectiveUrl = sqliteDatabaseUrl();
export const db =
  globalDb.cinemaDb ??
  new PrismaClient({
    log: [],
    ...(effectiveUrl ? { datasources: { db: { url: effectiveUrl } } } : {}),
  });
globalDb.cinemaDb = db;

/** Applies connection-level WAL and busy_timeout pragmas for the active SQLite connection. */
export async function configureSqliteConnection() {
  await db.$queryRawUnsafe('PRAGMA journal_mode=WAL');
  await db.$queryRawUnsafe('PRAGMA busy_timeout=15000');
  await db.$queryRawUnsafe('PRAGMA synchronous=NORMAL');
}

/**
 * Ensures incremental schema upgrades (indexes and additive SyncState columns) exist on
 * existing SQLite databases even when started without running Prisma CLI migrations first.
 */
export async function ensureSchemaUpgrades() {
  await db.$executeRawUnsafe('DROP INDEX IF EXISTS "Episode_showId_season_number_key"');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "Episode_showId_season_number_idx" ON "Episode"("showId", "season", "number")');
  await db.$executeRawUnsafe('DROP INDEX IF EXISTS "WatchEvent_ownerId_watchedAt_idx"');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "WatchEvent_ownerId_importedAt_idx" ON "WatchEvent"("ownerId", "importedAt")');
  await db.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "Media_metadataAt_idx" ON "Media"("metadataAt")');
  const cols = await db.$queryRawUnsafe<{ name: string }[]>('PRAGMA table_info("SyncState")');
  const colNames = new Set(cols.map(c => c.name));
  if (colNames.size > 0 && !colNames.has('consecutiveFailures')) {
    await db.$executeRawUnsafe('ALTER TABLE "SyncState" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0');
  }
  if (colNames.size > 0 && !colNames.has('dataVersion')) {
    await db.$executeRawUnsafe('ALTER TABLE "SyncState" ADD COLUMN "dataVersion" INTEGER NOT NULL DEFAULT 0');
  }
}
