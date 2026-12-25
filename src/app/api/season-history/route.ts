import { after } from 'next/server';
import { db } from '@/lib/server/db';
import { requireSession, checkMutation, apiFailure, privateJson } from '@/lib/server/session';
import { boundedBody } from '@/lib/server/files';
import { object } from '@/lib/server/history';
import { previewSeason, confirmSeason, verifySeasonPending, syncShowBatchHistory, seasonTarget } from '@/lib/server/season-history';
import { executeManualSync } from '@/lib/server/sync';

export const runtime = 'nodejs';

export async function POST(request: Request) {
 try {
  const session = await requireSession(request);
  checkMutation(request, session);
  const body = object(JSON.parse((await boundedBody(request, 4096)).toString('utf8')));
  const target = seasonTarget(body);
  if (body.action === 'preview') return privateJson(await previewSeason(session.ownerId, target));
  if (body.action === 'verify') {
   const includePreview = body.includePreview !== false;
   const res = await verifySeasonPending(session.ownerId, target, includePreview);
   if (res.confirmedCount > 0) {
    after(async () => { await executeManualSync(session.ownerId, 'latest'); });
   }
   return privateJson(res);
  }
  if (body.action !== 'confirm' || typeof body.token !== 'string' || body.confirmed !== true)
   throw new Error('INVALID_INPUT');
  const result = await confirmSeason(session.ownerId, target, body.token);
  if (result.accepted || result.uncertain) {
   after(async () => {
    const remainingPending = await db.manualHistoryIntent.count({
     where: { ownerId: session.ownerId, showTraktId: target.showId, status: 'batch_pending' },
    });
    if (remainingPending > 0 || result.uncertain > 0) {
     try { await syncShowBatchHistory(session.ownerId, target.showId); } catch {}
    }
    await executeManualSync(session.ownerId, 'latest');
   });
  }
  return privateJson(result);
 } catch (error) {
  const code = error instanceof Error ? error.message : '';
  if (['SEASON_PLAN_CHANGED', 'SYNC_BUSY'].includes(code)) return privateJson({ error: code }, 409);
  if (code === 'SEASON_DEADLINE') return privateJson({ error: code }, 408);
  if (['SEASON_TOO_LARGE', 'DRAFT_EXPIRED', 'CONFIRMATION_REQUIRED', 'REMOTE_CHECK_FAILED'].includes(code)) return privateJson({ error: code }, 400);
  return apiFailure(error);
 }
}
