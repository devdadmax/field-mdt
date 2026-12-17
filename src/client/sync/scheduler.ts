/**
 * Foreground sync timing for the page. Background Sync in the service worker
 * covers the case where the app is closed before coverage returns; this
 * covers everything while it is open, including browsers without Background
 * Sync.
 *
 * There is no fixed polling. A round runs after each action, when the
 * browser comes back online, when the page becomes visible, and to retry a
 * failure (with backoff). While the live socket is up the board pushes every
 * change, so nothing else is needed. Only while it is down does the
 * scheduler pull on its own, starting at `fallbackMs` and doubling up to
 * `maxFallbackMs`, and never while the page is hidden.
 */
import type { Store } from './store';
import { type SyncOutcome, syncNow } from './sync';

export interface SchedulerOptions {
  store: Store;
  onResult: (outcome: SyncOutcome) => void;
  /** True while a live socket keeps the snapshot current. */
  isLive?: () => boolean;
  fallbackMs?: number;
  maxFallbackMs?: number;
  maxBackoffMs?: number;
  /** Injected in tests. */
  sync?: () => Promise<SyncOutcome>;
}

const BUSY_RETRY_MS = 2000;

export class SyncScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;
  private failures = 0;
  private fallback: number;
  private readonly fallbackMs: number;
  private readonly maxFallbackMs: number;
  private readonly maxBackoffMs: number;
  private readonly isLive: () => boolean;

  constructor(private readonly options: SchedulerOptions) {
    this.fallbackMs = options.fallbackMs ?? 20_000;
    this.maxFallbackMs = options.maxFallbackMs ?? 160_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.fallback = this.fallbackMs;
    this.isLive = options.isLive ?? (() => false);
  }

  start(): void {
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisible);
    this.kick();
  }

  stop(): void {
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisible);
    this.clearTimer();
  }

  /** Sync as soon as possible. Calls during a round are coalesced into one follow-up round. */
  kick(): void {
    this.fallback = this.fallbackMs;
    if (this.running) {
      this.again = true;
      return;
    }
    this.clearTimer();
    void this.run();
  }

  /**
   * A hint from the live socket that the board changed in a way the device
   * could not take as is. Ignored while a round is running (its reply is at
   * least as new) or backing off after a failure (the retry is scheduled).
   */
  nudge(): void {
    if (this.running || this.failures > 0) return;
    this.kick();
  }

  /** The live socket opened or closed. */
  liveChanged(): void {
    if (this.running || this.failures > 0) return;
    if (this.isLive()) {
      // The socket sent the current snapshot on connect; no pull is due.
      this.clearTimer();
    } else if (!this.timer) {
      this.fallback = this.fallbackMs;
      this.schedule(this.nextFallback());
    }
  }

  private readonly onOnline = (): void => {
    this.failures = 0;
    this.kick();
  };

  private readonly onVisible = (): void => {
    if (document.visibilityState !== 'visible') return;
    void this.options.store.pendingCount().then((pending) => {
      if (pending > 0 || !this.isLive()) this.kick();
    });
  };

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      if (document.visibilityState === 'visible') void this.run();
    }, delay);
  }

  private nextFallback(): number {
    const delay = this.fallback;
    this.fallback = Math.min(this.fallback * 2, this.maxFallbackMs);
    return delay;
  }

  private async run(): Promise<void> {
    this.running = true;
    let outcome: SyncOutcome;
    try {
      outcome = await (this.options.sync ?? (() => syncNow({ store: this.options.store })))();
    } catch (err) {
      outcome = { kind: 'failed', error: err instanceof Error ? err.message : String(err) };
    }
    this.running = false;
    this.failures = outcome.kind === 'failed' ? this.failures + 1 : 0;
    this.options.onResult(outcome);

    if (this.again) {
      this.again = false;
      if (outcome.kind !== 'failed') {
        this.kick();
        return;
      }
    }
    const delay = await this.nextDelay(outcome);
    if (delay !== null) this.schedule(delay);
  }

  /** When to run again on our own, or null to wait for an action, a push or an event. */
  private async nextDelay(outcome: SyncOutcome): Promise<number | null> {
    switch (outcome.kind) {
      case 'failed':
        // Nothing queued and the socket is up: pushes keep the view current, no retry needed.
        if (this.isLive() && (await this.options.store.pendingCount()) === 0) {
          this.failures = 0;
          return null;
        }
        return Math.min(1000 * 2 ** (this.failures - 1), this.maxBackoffMs);
      case 'skipped':
        // Dead zone and sign-off end with an explicit kick; another round holding the lock does not.
        return outcome.reason === 'busy' ? BUSY_RETRY_MS : null;
      case 'synced':
        return this.isLive() ? null : this.nextFallback();
    }
  }
}

interface SyncManagerLike {
  register(tag: string): Promise<void>;
}

/** Asks the browser to run the outbox from the service worker once it has connectivity. */
export async function requestBackgroundSync(): Promise<void> {
  if (!('serviceWorker' in navigator)) return;
  try {
    const registration = (await navigator.serviceWorker.ready) as ServiceWorkerRegistration & {
      sync?: SyncManagerLike;
    };
    await registration.sync?.register('outbox');
  } catch {
    // Unsupported or denied: the foreground scheduler still covers it.
  }
}
