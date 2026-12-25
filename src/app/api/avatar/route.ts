import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { db } from '@/lib/server/db';
import { apiFailure, requireSession, checkMutation, privateJson } from '@/lib/server/session';
import { atomicFile, boundedBody, dataDir } from '@/lib/server/files';
import { avatarImage } from '@/lib/server/avatar';
import { IMMUTABLE_PRIVATE, REVALIDATE_PRIVATE, avatarVersion } from '@/lib/server/config';
export const runtime='nodejs';
const valid = (s: string) => /^[a-f0-9-]{36}\.webp$/.test(s);
const avatarLocks = ((globalThis as unknown as { cinemaAvatarLocks?: Map<string, Promise<void>> }).cinemaAvatarLocks ??= new Map());

async function withOwnerAvatarLock<T>(ownerId: string, fn: () => Promise<T>): Promise<T> {
  const prev = avatarLocks.get(ownerId) ?? Promise.resolve();
  let release!: () => void;
  const tail = new Promise<void>(resolve => { release = resolve; });
  avatarLocks.set(ownerId, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    if (avatarLocks.get(ownerId) === tail) avatarLocks.delete(ownerId);
    release();
  }
}

const isEnoent = (err: unknown) => !!err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT';

export async function GET(request: Request) {
  try {
    const session = await requireSession(request);
    const owner = await db.owner.findUnique({ where: { id: session.ownerId }, select: { avatarPath: true } });
    if (!owner?.avatarPath || !valid(owner.avatarPath)) {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
    }
    const v = new URL(request.url).searchParams.get('v') || '';
    const expected = avatarVersion(owner.avatarPath);
    const cache = expected && (v === expected || v.startsWith(`${expected}-`)) ? IMMUTABLE_PRIVATE : REVALIDATE_PRIVATE;
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(join(dataDir(), 'avatars', owner.avatarPath)));
    } catch (err) {
      if (isEnoent(err)) {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' } });
      }
      throw err;
    }
    return new Response(bytes as BodyInit, {
      status: 200,
      headers: {
        'Content-Type': 'image/webp',
        'Cache-Control': cache,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return apiFailure(error);
  }
}

export async function POST(request: Request) {
  try {
    const session = await requireSession(request);
    checkMutation(request, session);
    const url = new URL(request.url);
    const x = Number(url.searchParams.get('x'));
    const y = Number(url.searchParams.get('y'));
    const size = Number(url.searchParams.get('size'));
    const image = await avatarImage(await boundedBody(request, 5 * 1024 * 1024), request.headers.get('content-type') || '', { x, y, size });
    return await withOwnerAvatarLock(session.ownerId, async () => {
      const name = randomUUID() + '.webp';
      await atomicFile('avatars', name, image);
      let previousPath: string | null = null;
      try {
        previousPath = await db.$transaction(async tx => {
          const current = await tx.owner.findUnique({ where: { id: session.ownerId }, select: { avatarPath: true } });
          if (!current) throw new Error('UNAUTHORIZED');
          await tx.owner.update({ where: { id: session.ownerId }, data: { avatarPath: name } });
          return current.avatarPath;
        });
      } catch (error) {
        await unlink(join(dataDir(), 'avatars', name)).catch(() => {});
        throw error;
      }
      if (previousPath && previousPath !== name && valid(previousPath)) {
        await unlink(join(dataDir(), 'avatars', previousPath)).catch(() => {});
      }
      return privateJson({ ok: true });
    });
  } catch (error) {
    return apiFailure(error);
  }
}

export async function DELETE(request: Request) {
  try {
    const session = await requireSession(request);
    checkMutation(request, session);
    return await withOwnerAvatarLock(session.ownerId, async () => {
      const previousPath = await db.$transaction(async tx => {
        const current = await tx.owner.findUnique({ where: { id: session.ownerId }, select: { avatarPath: true } });
        if (!current) throw new Error('UNAUTHORIZED');
        await tx.owner.update({ where: { id: session.ownerId }, data: { avatarPath: null } });
        return current.avatarPath;
      });
      if (previousPath && valid(previousPath)) {
        await unlink(join(dataDir(), 'avatars', previousPath)).catch(() => {});
      }
      return privateJson({ ok: true });
    });
  } catch (error) {
    return apiFailure(error);
  }
}
