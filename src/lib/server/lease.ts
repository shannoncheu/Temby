import type { Prisma } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { db } from './db';

const DEFAULT_LEASE_MS = 10 * 60 * 1000;

export function makeLeaseToken(durationMs = DEFAULT_LEASE_MS, minAfterMs = 0): Date {
  const target = Math.max(Date.now() + durationMs + randomInt(1000, 10000), minAfterMs + 1);
  return new Date(target);
}

/**
 * Acquires the per-owner SyncState mutex lease atomically using a unique expiration timestamp token.
 * Returns the held lease token on success, or null when another active lease is still valid.
 */
export async function acquireOwnerLease(ownerId: string, durationMs = DEFAULT_LEASE_MS): Promise<Date | null> {
  await db.syncState.upsert({ where: { ownerId }, create: { ownerId }, update: {} });
  const token = makeLeaseToken(durationMs);
  const res = await db.syncState.updateMany({
    where: {
      ownerId,
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: new Date() } }],
    },
    data: { leaseExpiresAt: token },
  });
  return res.count > 0 ? token : null;
}

/**
 * Atomically extends the lease only if the caller still owns the exact unexpired lease token.
 * Throws SYNC_BUSY if the lease expired or was already claimed by another task.
 */
export async function renewOwnerLease(
  ownerId: string,
  currentLease: Date,
  durationMs = DEFAULT_LEASE_MS
): Promise<Date> {
  const nextToken = makeLeaseToken(durationMs, currentLease.getTime());
  const now = new Date();
  const res = await db.syncState.updateMany({
    where: {
      AND: [{ ownerId }, { leaseExpiresAt: currentLease }, { leaseExpiresAt: { gt: now } }],
    },
    data: { leaseExpiresAt: nextToken },
  });
  if (res.count === 0) {
    throw new Error('SYNC_BUSY');
  }
  return nextToken;
}

/**
 * Checks whether the caller still holds the exact unexpired SyncState lease token.
 */
export async function stillHoldsOwnerLease(ownerId: string, currentLease: Date | null, tx: Prisma.TransactionClient = db): Promise<boolean> {
  if (!currentLease) return false;
  const state = await tx.syncState.findUnique({
    where: { ownerId },
    select: { leaseExpiresAt: true },
  });
  return (
    !!state?.leaseExpiresAt &&
    state.leaseExpiresAt.getTime() === currentLease.getTime() &&
    state.leaseExpiresAt.getTime() > Date.now()
  );
}

/**
 * Releases the SyncState lease only if it still matches the caller's lease token.
 */
export async function releaseOwnerLease(ownerId: string, currentLease: Date | null): Promise<void> {
  if (!currentLease) return;
  await db.syncState.updateMany({
    where: { ownerId, leaseExpiresAt: currentLease },
    data: { leaseExpiresAt: null },
  });
}

export async function withOwnerLease<T>(
  ownerId: string,
  token: Date | null,
  write: (tx: Prisma.TransactionClient) => Promise<T>,
  opts?: { timeout?: number; maxWait?: number },
): Promise<T> {
  return db.$transaction(async tx => {
    if (!(await stillHoldsOwnerLease(ownerId, token, tx))) throw new Error('SYNC_BUSY');
    return write(tx);
  }, opts);
}
