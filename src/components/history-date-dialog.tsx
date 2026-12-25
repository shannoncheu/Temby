'use client';
import { useEffect, useRef, useState } from 'react';
import { CalendarDays, Check, LoaderCircle } from 'lucide-react';
import { Dialog } from './dialog';
import { WatchDatePicker } from './watch-date-picker';
import { localMinute } from '@/lib/manual-time';
import { isAbortError, withFetchTimeout } from '@/lib/client-fetch';
import type { Work, WatchEvent } from '@/lib/archive';
import type { DateEditView } from '@/lib/history-date-types';

const messages: Record<string, string> = {
  EVENT_NOT_FOUND: '记录已变化，请刷新后重试。',
  DATE_EDIT_BUSY: '已有日期修改任务，请先查看处理进度。',
  RELEASE_DATE_UNAVAILABLE: '部分单集缺少可靠的首播时间，请选择自定义日期。',
  TOO_MANY_RECORDS: '本季记录过多，请按单集处理。',
  FUTURE_TIME: '不能设置未来的观看时间。',
  INVALID_TIME: '请选择有效日期。',
  INVALID_TIMEZONE: '时区无效。',
  NONEXISTENT_LOCAL_TIME: '该时间因夏令时切换不存在，请调整时间。',
  AMBIGUOUS_LOCAL_TIME: '该时间位于夏令时重复时段，请切换 UTC 后明确填写。',
  DATE_EDIT_IN_PROGRESS: '任务已开始执行，无法直接取消。',
  OPERATION_PAUSED: '任务已暂停，请刷新后查看当前状态。',
  TRAKT_NETWORK_FAILED: '连接 Trakt 时出现网络波动，请稍后重试。',
  TRAKT_SECURITY_CHECK: 'Trakt 暂时拦截了请求，请稍后重试。',
  TRAKT_HTTP_429: 'Trakt 限流，任务会按要求等待后继续。',
  DRAFT_EXPIRED: '预览已过期，请重新核对。',
  WRITES_DISABLED: '日期修改暂时关闭。',
  CONFIRMATION_REQUIRED: '请先核对并勾选确认。',
  SYNC_BUSY: '历史同步中，请稍后再试。',
  REAUTHORIZE_REQUIRED: '请重新登录 Trakt 授权。',
  ORIGINAL_RECORD_CHANGED: 'Trakt 中的原记录已变化，请刷新后重新预览。',
  ORIGINAL_RECORD_MISSING: 'Trakt 已无该原记录，请刷新后重新核对。',
  HISTORY_NOTE_PRESENT: '原记录包含备注，已暂停以保护备注。',
  ACCOUNT_NOT_ALLOWED: 'Trakt 账号校验未通过。',
  AWAITING_REMOTE_CONFIRMATION: '正在等待 Trakt 确认新增结果，不会重复发送。',
  AWAITING_DELETE_CONFIRMATION: '等待 Trakt 确认日期更新进度。',
  REMOTE_CHECK_FAILED: '网络或远端历史发生变化，请重新核验。',
  AMBIGUOUS_REMOTE_RESULT: '远端出现多条可能匹配的记录，已暂停自动处理。',
  RATE_LIMITED: 'Trakt 限流，任务会按要求等待后继续。',
  ABANDONED_BY_USER: '任务已手动结束，同步将按远端最新记录对齐。',
  UNAUTHORIZED: '登录已过期，请重新登录。',
  CSRF_REJECTED: '页面校验未通过，请刷新。',
};

function human(code: string | null) {
  return code ? messages[code] || '暂未完成，请稍后重新核验。' : '';
}

const DATE_EDIT_STALL_MS = 45_000;

export function HistoryDateDialog({
  open,
  onOpenChange,
  event,
  work,
  timezone,
  csrf,
  onUpdated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  event: WatchEvent | null;
  work: Work | null;
  timezone: string;
  csrf: string;
  onUpdated: () => Promise<void>;
}) {
  const [scope, setScope] = useState<'event' | 'season'>('event');
  const [mode, setMode] = useState<'custom' | 'released'>('custom');
  const [time, setTime] = useState('');
  const [nowIso, setNowIso] = useState(() => new Date().toISOString());
  const [operation, setOperation] = useState<DateEditView | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [error, setError] = useState('');
  const progressRef = useRef<{ status: string; completed: number; at: number; failures: number }>({
    status: '',
    completed: 0,
    at: Date.now(),
    failures: 0,
  });

  async function api(body?: unknown, id?: string) {
    try {
      return await withFetchTimeout(
        '/api/history-date-edit' + (id ? '?id=' + encodeURIComponent(id) : ''),
        async r => {
          if (r.status === 401) {
            window.location.href = '/login';
            throw Error(messages.UNAUTHORIZED);
          }
          const d = (await r.json().catch(() => ({}))) as { error?: string; operation?: DateEditView | null };
          if (!r.ok) throw Error(human(d.error || null));
          return d.operation ?? null;
        },
        {
          method: body ? 'POST' : 'GET',
          cache: 'no-store',
          headers: body ? { 'Content-Type': 'application/json', 'x-csrf-token': csrf } : {},
          ...(body ? { body: JSON.stringify(body) } : {}),
        },
      );
    } catch (e) {
      if (isAbortError(e)) {
        const timeoutErr = new Error('请求超时，请稍后重新核验。');
        timeoutErr.name = 'AbortError';
        throw timeoutErr;
      }
      throw e;
    }
  }

  useEffect(() => {
    if (!open) return;
    setNowIso(new Date().toISOString());
    const timer = setInterval(() => setNowIso(new Date().toISOString()), 15000);
    return () => clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setScope('event');
    setMode('custom');
    setTime(localMinute(event?.watchedAt || new Date().toISOString(), timezone));
    setOperation(null);
    setConfirmed(false);
    setRecoveryConfirmed(false);
    setStalled(false);
    setError('');
    if (!event) {
      void api()
        .then(op => {
          if (cancelled) return;
          setOperation(op);
          if (op) progressRef.current = { status: op.status, completed: op.completed, at: Date.now(), failures: 0 };
        })
        .catch(e => {
          if (!cancelled) setError(e.message);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, event?.id]);

  useEffect(() => {
    if (!open || !operation || !['queued', 'running'].includes(operation.status) || stalled) return;
    progressRef.current = { status: operation.status, completed: operation.completed, at: Date.now(), failures: 0 };
    let stopped = false;
    let inFlight = false;
    const timer = setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      void api(undefined, operation.id)
        .then(async op => {
          if (stopped || !op) return;
          const prev = progressRef.current;
          const progressed = op.completed !== prev.completed || op.status !== prev.status;
          if (progressed) {
            progressRef.current = { status: op.status, completed: op.completed, at: Date.now(), failures: 0 };
            setStalled(false);
          } else {
            progressRef.current = { ...prev, failures: 0 };
            if (Date.now() - prev.at >= DATE_EDIT_STALL_MS) {
              setStalled(true);
            }
          }
          setError('');
          setOperation(op);
          if (op.status === 'confirmed' || op.completed !== prev.completed) await onUpdated();
        })
        .catch(e => {
          if (stopped) return;
          progressRef.current.failures += 1;
          if (progressRef.current.failures >= 3) {
            setStalled(true);
          }
          if ((e as Error).name !== 'AbortError') setError((e as Error).message);
        })
        .finally(() => {
          inFlight = false;
        });
    }, 2500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [open, operation?.id, operation?.status, stalled]);

  async function refreshOperation(targetId?: string) {
    setBusy(true);
    setError('');
    try {
      const op = await api(undefined, targetId);
      setOperation(op);
      if (op) {
        progressRef.current = { status: op.status, completed: op.completed, at: Date.now(), failures: 0 };
        setStalled(false);
        if (op.status === 'confirmed') await onUpdated();
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function preview() {
    if (!event) return;
    setBusy(true);
    setError('');
    setStalled(false);
    try {
      const op = await api({ action: 'prepare', eventId: event.id, scope, mode, localTime: time, timezone });
      setOperation(op);
      setConfirmed(false);
      setRecoveryConfirmed(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    if (!operation) return;
    setBusy(true);
    setError('');
    setStalled(false);
    try {
      const next = await api({ action: 'confirm', id: operation.id, confirmed: true });
      setOperation(next);
      if (next) progressRef.current = { status: next.status, completed: next.completed, at: Date.now(), failures: 0 };
      setRecoveryConfirmed(false);
      await onUpdated();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function retryAdd() {
    if (!operation) return;
    setBusy(true);
    setError('');
    setStalled(false);
    try {
      const next = await api({ action: 'retry_add', id: operation.id, confirmed: true });
      setOperation(next);
      if (next) progressRef.current = { status: next.status, completed: next.completed, at: Date.now(), failures: 0 };
      setRecoveryConfirmed(false);
      await onUpdated();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function abandon() {
    if (!operation) return;
    setBusy(true);
    setError('');
    setStalled(false);
    try {
      setOperation(await api({ action: 'abandon', id: operation.id, confirmed: true }));
      setRecoveryConfirmed(false);
      await onUpdated();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!operation) return;
    setBusy(true);
    setError('');
    setStalled(false);
    try {
      setOperation(await api({ action: 'cancel', id: operation.id }));
      await onUpdated();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const episode = work?.kind !== 'movie';
  const stamp = (value: string | null) =>
    value ? localMinute(value, operation?.timezone || timezone).replace('T', ' ') : '日期未知';

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={event ? '修改观看日期' : '日期修改任务'}>
      <div className="date-edit-form">
        {!operation && event && work ? (
          <>
            <p className="manual-selected">
              {work.title}
              {episode ? ` · S${event.season} E${event.episode}` : ''}
            </p>
            <p className="settings-help">
              原观看时间：{stamp(event.watchedAt)} · {timezone}
            </p>
            {episode && (
              <>
                <label>修改范围</label>
                <div className="date-edit-options" role="group" aria-label="修改范围">
                  <button aria-pressed={scope === 'event'} className={scope === 'event' ? 'selected' : ''} onClick={() => setScope('event')}>
                    当前这一次单集观看
                  </button>
                  <button aria-pressed={scope === 'season'} className={scope === 'season' ? 'selected' : ''} onClick={() => setScope('season')}>
                    第 {event.season} 季已观看记录
                  </button>
                </div>
                <div className="date-edit-options" role="group" aria-label="日期选择方式">
                  <button aria-pressed={mode === 'released'} className={mode === 'released' ? 'selected' : ''} onClick={() => setMode('released')}>
                    各集发行日期
                  </button>
                  <button aria-pressed={mode === 'custom'} className={mode === 'custom' ? 'selected' : ''} onClick={() => setMode('custom')}>
                    自定义日期
                  </button>
                </div>
              </>
            )}
            {mode === 'custom' ? (
              <WatchDatePicker value={time} onChange={setTime} onNow={() => { const n = new Date().toISOString(); setNowIso(n); setTime(localMinute(n, timezone)); }} max={localMinute(nowIso, timezone)} />
            ) : (
              <p className="settings-help">按每集各自的首播时间计算（按分钟规整），仅处理已存在的观看记录；缺少首播时间时不会猜测日期。</p>
            )}
            {scope === 'season' && <p className="settings-help">仅修改本季已有观看事件，未观看的集数保持不变。重复观看仍保留为独立记录。</p>}
            <button className="primary-button" disabled={busy || (!time && mode === 'custom')} onClick={() => void preview()}>
              <CalendarDays size={16} />
              预览日期修改
            </button>
            {error === messages.DATE_EDIT_BUSY && (
              <button type="button" className="secondary-button" disabled={busy} onClick={() => void refreshOperation()}>
                查看当前日期修改任务
              </button>
            )}
          </>
        ) : !operation ? (
          <p className="settings-help">{error || '暂无进行中的日期修改任务。'}</p>
        ) : (
          <>
            <p className="settings-help">
              {operation.scope === 'season' ? '整季已观看记录' : '单条观看记录'} · 共 {operation.total} 条 · {operation.timezone}
            </p>
            <div className="date-edit-preview">
              <div className="date-edit-table-head">
                <span>记录</span>
                <span>原日期</span>
                <span>新日期</span>
              </div>
              {operation.items.map(i => (
                <div className="date-edit-preview-row" key={i.id}>
                  <span>
                    {i.season === null ? '电影' : `S${i.season} E${i.episode}`}
                    {i.status === 'confirmed' && <Check size={13} />}
                  </span>
                  <span>{stamp(i.oldWatchedAt)}</span>
                  <span>{stamp(i.newWatchedAt)}</span>
                </div>
              ))}
            </div>
            {operation.status === 'cancelled' ? (
              <p role="status" className="settings-help">
                任务已取消，未修改 Trakt 记录。
              </p>
            ) : operation.status === 'draft' ? (
              <>
                <label className="manual-confirm">
                  <input type="checkbox" aria-label="确认这些观看日期修改" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
                  已核对以上 {operation.total} 条记录，同意将观看日期同步到 Trakt。
                </label>
                <p className="settings-help">后台会自动替换选中的记录。记录 ID 和播放来源标记可能变化。</p>
                <button className="primary-button" disabled={busy || !confirmed} onClick={() => void submit()}>
                  确认修改并同步
                </button>
                <button
                  className="text-button"
                  onClick={() => {
                    setOperation(null);
                    setConfirmed(false);
                  }}
                >
                  重新选择日期
                </button>
              </>
            ) : operation.status === 'confirmed' ? (
              <p className="settings-status" role="status">
                <Check size={16} />
                观看日期已核实并同步，可切换到新日期所在年份查看。
              </p>
            ) : (
              <>
                <p role="status" className="settings-help">
                  已完成 {operation.completed} / {operation.total} 条。
                  {operation.status === 'paused'
                    ? '日期修改已暂停。处理此任务后将恢复普通同步。'
                    : operation.status === 'failed'
                      ? '任务未完成。'
                      : stalled
                        ? '后台进度暂未继续推进，可点击下方按钮重新查询最新进度。'
                        : '后台处理中，可关闭此窗口，稍后查看进度。'}
                </p>
                {operation.errorCode && (
                  <p className="login-error" role="alert">
                    {human(operation.errorCode)}
                  </p>
                )}
                {['queued', 'running'].includes(operation.status) && stalled && (
                  <button type="button" className="secondary-button" disabled={busy} onClick={() => void refreshOperation(operation.id)}>
                    重新查询进度
                  </button>
                )}
                {['paused', 'queued'].includes(operation.status) && (
                  <button className="secondary-button" disabled={busy} onClick={() => void submit()}>
                    重新核验并继续
                  </button>
                )}
                {operation.status === 'paused' && !operation.canCancel && (
                  <>
                    <label className="manual-confirm">
                      <input
                        type="checkbox"
                        aria-label="确认已核实远端记录，执行人工恢复"
                        checked={recoveryConfirmed}
                        onChange={e => setRecoveryConfirmed(e.target.checked)}
                      />
                      我已核实远端记录状态，确认执行人工恢复操作。
                    </label>
                    {operation.canRetryAdd && (
                      <button className="secondary-button" disabled={busy || !recoveryConfirmed} onClick={() => void retryAdd()}>
                        核实未写入并重发新增
                      </button>
                    )}
                    <button className="text-button" disabled={busy || !recoveryConfirmed} onClick={() => void abandon()}>
                      结束异常任务并恢复同步
                    </button>
                  </>
                )}
                {operation.canCancel && (
                  <button className="text-button" disabled={busy} onClick={() => void cancel()}>
                    取消未执行的任务
                  </button>
                )}
              </>
            )}
          </>
        )}
        {busy && (
          <p className="settings-help" role="status">
            <LoaderCircle size={14} className="spin" />
            正在核对…
          </p>
        )}
        {error && (
          <p className="login-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </Dialog>
  );
}
