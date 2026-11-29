import type { FeedbackTarget } from '../../model/change-review';
import type { ApproveRequest } from './review-targets';

export type WriteResult = { ok: true } | { ok: false; error: string };

async function send(url: string, init: RequestInit): Promise<WriteResult> {
  try {
    const res = await fetch(url, init);
    if (res.ok) return { ok: true };
    const text = (await res.text()).trim();
    return { ok: false, error: text || `${res.status} ${res.statusText}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Waits for `write`, then `refresh`; a failed refresh is reported as a failed write so the caller can show it. */
export async function writeThenRefresh(write: Promise<WriteResult>, refresh: () => Promise<void>): Promise<WriteResult> {
  const result = await write;
  if (!result.ok) return result;
  try {
    await refresh();
    return result;
  } catch (err) {
    return { ok: false, error: `Refresh failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

const JSON_HEADERS = { 'content-type': 'application/json' };

/** No `request` approves everything except rejected targets. */
export function approve(request?: ApproveRequest): Promise<WriteResult> {
  return send('/api/approve', request === undefined
    ? { method: 'POST' }
    : { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(request) });
}

export function postFeedback(kind: 'comment' | 'reject', target: FeedbackTarget, body: string): Promise<WriteResult> {
  return send('/api/feedback', { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ kind, target, body }) });
}

export function resolveFeedback(id: string): Promise<WriteResult> {
  return send(`/api/feedback/${id}`, { method: 'DELETE' });
}
