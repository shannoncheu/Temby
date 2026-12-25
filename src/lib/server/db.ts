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
