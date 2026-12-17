/**
 * Request budget of the foreground scheduler: no polling while the live
 * socket is up, a slow fallback with backoff while it is down, nothing at
 * all while the page is hidden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SyncScheduler } from '../../src/client/sync/scheduler';
import type { Store } from '../../src/client/sync/store';
import type { SyncOutcome } from '../../src/client/sync/sync';

let doc: EventTarget & { visibilityState: DocumentVisibilityState };
let pending = 0;
let live = false;
let outcome: SyncOutcome = { kind: 'synced', sent: 0 };
let rounds: number[] = [];
let scheduler: SyncScheduler;

const store = { pendingCount: async () => pending } as unknown as Store;
const MINUTE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  doc = Object.assign(new EventTarget(), { visibilityState: 'visible' as DocumentVisibilityState });
  vi.stubGlobal('document', doc);
  pending = 0;
  live = false;
  outcome = { kind: 'synced', sent: 0 };
  rounds = [];
  scheduler = new SyncScheduler({
    store,
    isLive: () => live,
    onResult: () => {},
    sync: async () => {
      rounds.push(Date.now());
      return outcome;
    },
  });
});

afterEach(() => {
  scheduler.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const setVisibility = (state: DocumentVisibilityState) => {
  doc.visibilityState = state;
  doc.dispatchEvent(new Event('visibilitychange'));
};

describe('sync scheduler', () => {
  it('makes no requests on its own while the live socket is up', async () => {
    live = true;
    scheduler.start();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(rounds).toHaveLength(1);
  });

  it('falls back to a slow pull with backoff while the socket is down', async () => {
    const start = Date.now();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const gaps = rounds.map((t) => (t - start) / 1000);
    // 0, then 20, 40, 80 and 160 seconds apart, then every 160 seconds.
    expect(gaps.slice(0, 6)).toEqual([0, 20, 60, 140, 300, 460]);
    expect(rounds.length).toBeLessThanOrEqual(8);
  });

  it('stops pulling once the socket comes up', async () => {
    scheduler.start();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(rounds).toHaveLength(2);
    live = true;
    scheduler.liveChanged();
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(rounds).toHaveLength(2);
    // And starts again, from the short interval, when it drops.
    live = false;
    scheduler.liveChanged();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(rounds).toHaveLength(3);
  });

  it('does nothing while the page is hidden, and catches up when it is shown', async () => {
    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(rounds).toHaveLength(1);
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(10);
    expect(rounds).toHaveLength(2);
  });

  it('coming back to a page with a live socket and nothing queued costs no request', async () => {
    live = true;
    scheduler.start();
    setVisibility('hidden');
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(rounds).toHaveLength(1);
  });

  it('retries a failed round with backoff until the outbox drains, even with the socket up', async () => {
    live = true;
    pending = 2;
    outcome = { kind: 'failed', error: 'rate_limited' };
    const start = Date.now();
    scheduler.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(rounds.map((t) => (t - start) / 1000)).toEqual([0, 1, 3, 7, 15]);
    outcome = { kind: 'synced', sent: 2 };
    pending = 0;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(rounds).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(30 * MINUTE);
    expect(rounds).toHaveLength(6);
  });

  it('a nudge from the socket runs a round, but not while backing off', async () => {
    live = true;
    scheduler.start();
    await vi.advanceTimersByTimeAsync(10);
    scheduler.nudge();
    await vi.advanceTimersByTimeAsync(10);
    expect(rounds).toHaveLength(2);
    outcome = { kind: 'failed', error: 'HTTP 503' };
    pending = 1;
    scheduler.kick();
    await vi.advanceTimersByTimeAsync(10);
    scheduler.nudge();
    await vi.advanceTimersByTimeAsync(10);
    expect(rounds).toHaveLength(3);
  });
});
