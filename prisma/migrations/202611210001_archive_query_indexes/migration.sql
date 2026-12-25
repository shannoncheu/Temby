-- Improve ordering performance for archive timeline and pending manual check lookup
CREATE INDEX IF NOT EXISTS "WatchEvent_ownerId_watchedAt_id_idx" ON "WatchEvent"("ownerId", "watchedAt", "id");
CREATE INDEX IF NOT EXISTS "ManualHistoryIntent_ownerId_status_confirmedAt_idx" ON "ManualHistoryIntent"("ownerId", "status", "confirmedAt");
