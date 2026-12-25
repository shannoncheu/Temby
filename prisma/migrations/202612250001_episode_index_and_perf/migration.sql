-- Relax Episode unique constraint to a non-unique index so Trakt/TMDB episode renumbering
-- or episode ID replacements never cause permanent P2002 sync retry loops.
DROP INDEX IF EXISTS "Episode_showId_season_number_key";
CREATE INDEX IF NOT EXISTS "Episode_showId_season_number_idx" ON "Episode"("showId", "season", "number");

-- Replace redundant (ownerId, watchedAt) prefix index with (ownerId, importedAt) for archive ETag checks.
DROP INDEX IF EXISTS "WatchEvent_ownerId_watchedAt_idx";
CREATE INDEX IF NOT EXISTS "WatchEvent_ownerId_importedAt_idx" ON "WatchEvent"("ownerId", "importedAt");

-- Speed up background metadata hydration queue selection.
CREATE INDEX IF NOT EXISTS "Media_metadataAt_idx" ON "Media"("metadataAt");

-- Track consecutive sync failures for exponential backoff and dataVersion for lightweight ETag invalidation.
ALTER TABLE "SyncState" ADD COLUMN "consecutiveFailures" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SyncState" ADD COLUMN "dataVersion" INTEGER NOT NULL DEFAULT 0;
