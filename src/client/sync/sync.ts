/**
 * One sync round: push the outbox in order, then take the server's snapshot.
 * Runs in the page and in the service worker (Background Sync), so it must
 * not touch the DOM. Safe to run concurrently with itself: a Web Lock keeps
 * one round at a time per device, and the server deduplicates by opId
 * anyway, which is what makes "the response was lost" harmless.
 */
import { type OpResult, PROTOCOL_VERSION, STATUS_LABELS, type SyncResponse } from '../../shared/protocol';
import type { Notice, Store } from './store';

export const BATCH_SIZE = 50;
const REQUEST_TIMEOUT_MS = 10_000;
const LOCK_NAME = 'field-mdt-sync';

export type SyncOutcome =
  | { kind: 'synced'; sent: number }
  | { kind: 'skipped'; reason: 'no-config' | 'dead-zone' | 'busy' }
  | { kind: 'failed'; error: string };

export interface SyncDeps {
  store: Store;
  fetch?: typeof fetch;
  /** Origin for API calls; empty means same origin. */
  baseUrl?: string;
  now?: () => string;
}

interface LockManagerLike {
  request<T>(name: string, options: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<T>): Promise<T>;
}

export async function syncNow(deps: SyncDeps): Promise<SyncOutcome> {
  const locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;
  if (!locks) return syncRound(deps);
  return locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) =>
    lock ? syncRound(deps) : { kind: 'skipped', reason: 'busy' },
  );
}

async function syncRound(deps: SyncDeps): Promise<SyncOutcome> {
  const { store } = deps;
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const now = deps.now ?? (() => new Date().toISOString());
  const config = await store.getConfig();
  if (!config) return { kind: 'skipped', reason: 'no-config' };
  if (await store.getDeadZone()) return { kind: 'skipped', reason: 'dead-zone' };

  const state = await store.getSyncState();
  const attemptAt = now();
  const url = `${deps.baseUrl ?? ''}/api/boards/${encodeURIComponent(config.board)}/units/${encodeURIComponent(config.unitId)}/sync`;
  let sent = 0;

  try {
    // Always at least one request, so an empty outbox still pulls new assignments.
    for (;;) {
      const ops = await store.pending(BATCH_SIZE);
      const response = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ protocol: PROTOCOL_VERSION, ops }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(await errorOf(response));
      const body = (await response.json()) as SyncResponse;
      await store.acknowledge(body.results, body.snapshot, noticesFor(body.results, ops, attemptAt));
      sent += ops.length;
      if (ops.length < BATCH_SIZE) break;
    }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await store.setSyncState({ ...state, lastAttemptAt: attemptAt, lastError: error });
    return { kind: 'failed', error };
  }

  await store.setSyncState({ lastAttemptAt: attemptAt, lastSuccessAt: now(), lastError: null });
  return { kind: 'synced', sent };
}

/** The board's machine-readable error (`board_full`, `rate_limited`, ...), or the HTTP status. */
async function errorOf(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && /^[a-z_]{1,40}$/.test(body.error)) return body.error;
  } catch {
    // Not JSON: a proxy or platform error page.
  }
  return `HTTP ${response.status}`;
}

const REASONS: Record<string, string> = {
  no_assignment: 'the unit has no assigned call',
  not_assigned: 'the unit was not on that call',
  unknown_incident: 'the call no longer exists',
  already_resolved: 'it was already resolved',
  assignment_changed: 'the assignment changed first',
};

/** Rejections are the one outcome the crew must hear about; conflicts show up in the snapshot. */
function noticesFor(results: OpResult[], ops: { opId: string; type: string }[], at: string): Notice[] {
  const notices: Notice[] = [];
  for (const result of results) {
    if (result.outcome !== 'rejected' || result.duplicate) continue;
    const op = ops.find((o) => o.opId === result.opId) as
      | { type: string; status?: keyof typeof STATUS_LABELS }
      | undefined;
    const what =
      op?.type === 'unit.status' && op.status
        ? `Status ${STATUS_LABELS[op.status]}`
        : op?.type === 'incident.note'
          ? 'Note'
          : 'Action';
    const why = REASONS[result.reason ?? ''] ?? result.reason ?? 'unknown reason';
    notices.push({ id: result.opId, at, text: `${what} was not accepted: ${why}.` });
  }
  return notices;
}
