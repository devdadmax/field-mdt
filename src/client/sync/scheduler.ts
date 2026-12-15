/**
 * Foreground sync timing for the page. Background Sync in the service worker
 * covers the case where the app is closed before coverage returns; this
 * covers everything while it is open, including browsers without Background
 * Sync.
 */
import type { Store } from './store';
import { type SyncOutcome, syncNow } from './sync';

export interface SchedulerOptions {
  store: Store;
  onResult: (outcome: SyncOutcome) => void;
  pollMs?: number;
  maxBackoffMs?: number;
}

export class SyncScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;
  private failures = 0;
  private readonly pollMs: number;
  private readonly maxBackoffMs: number;

  constructor(private readonly options: SchedulerOptions) {
    this.pollMs = options.pollMs ?? 5000;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
  }

  start(): void {
    window.addEventListener('online', this.onOnline);
    document.addEventListener('visibilitychange', this.onVisible);
    this.kick();
  }

  stop(): void {
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('visibilitychange', this.onVisible);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Sync as soon as possible. Calls during a round are coalesced into one follow-up round. */
  kick(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    void this.run();
  }

  private readonly onOnline = (): void => {
    this.failures = 0;
    this.kick();
  };

  private readonly onVisible = (): void => {
    if (document.visibilityState === 'visible') this.kick();
  };

  private async run(): Promise<void> {
    this.running = true;
    let outcome: SyncOutcome;
    try {
      outcome = await syncNow({ store: this.options.store });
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
    const delay =
      this.failures > 0 ? Math.min(1000 * 2 ** (this.failures - 1), this.maxBackoffMs) : this.pollMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (document.visibilityState === 'visible') void this.run();
    }, delay);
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
