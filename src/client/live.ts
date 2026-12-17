/**
 * A board WebSocket that stays up while it is useful and costs nothing
 * while it is not. It connects while the page is visible and online,
 * reconnects with backoff, sends a small keepalive so idle connections are
 * not dropped, and closes after the page has been hidden for a while. A
 * hidden tab left open therefore makes no requests at all; coming back
 * reconnects, and the board sends its current state on connect.
 */
export interface LiveSocketOptions {
  /** Where to connect, or null to stay disconnected (no sign-on yet). */
  url: () => string | null;
  onMessage: (data: string) => void;
  onChange: (live: boolean) => void;
  pingMs?: number;
  hiddenGraceMs?: number;
  maxBackoffMs?: number;
}

export class LiveSocket {
  private ws: WebSocket | null = null;
  private live = false;
  private paused = false;
  private stopped = true;
  private failures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private hiddenTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pingMs: number;
  private readonly hiddenGraceMs: number;
  private readonly maxBackoffMs: number;

  constructor(private readonly options: LiveSocketOptions) {
    this.pingMs = options.pingMs ?? 30_000;
    this.hiddenGraceMs = options.hiddenGraceMs ?? 60_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 60_000;
  }

  get isLive(): boolean {
    return this.live;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    window.addEventListener('online', this.onOnline);
    window.addEventListener('offline', this.onOffline);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener('online', this.onOnline);
    window.removeEventListener('offline', this.onOffline);
    document.removeEventListener('visibilitychange', this.onVisibility);
    this.disconnect();
  }

  /** Disconnects and stays down until `resume`: the simulated dead zone. */
  pause(): void {
    this.paused = true;
    this.disconnect();
  }

  resume(): void {
    this.paused = false;
    this.failures = 0;
    this.connect();
  }

  private readonly onOnline = (): void => {
    this.failures = 0;
    this.connect();
  };

  private readonly onOffline = (): void => this.disconnect();

  private readonly onVisibility = (): void => {
    if (document.visibilityState === 'visible') {
      if (this.hiddenTimer) clearTimeout(this.hiddenTimer);
      this.hiddenTimer = null;
      this.failures = 0;
      this.connect();
    } else if (!this.hiddenTimer) {
      this.hiddenTimer = setTimeout(() => {
        this.hiddenTimer = null;
        if (document.visibilityState !== 'visible') this.disconnect();
      }, this.hiddenGraceMs);
    }
  };

  private canConnect(): boolean {
    return !this.stopped && !this.paused && navigator.onLine && document.visibilityState === 'visible';
  }

  private connect(): void {
    if (this.ws || !this.canConnect()) return;
    const url = this.options.url();
    if (!url) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;

    const ws = new WebSocket(url);
    this.ws = ws;
    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.failures = 0;
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send('ping');
      }, this.pingMs);
      this.setLive(true);
    });
    ws.addEventListener('message', (event: MessageEvent<unknown>) => {
      if (this.ws !== ws || typeof event.data !== 'string' || event.data === 'pong') return;
      this.options.onMessage(event.data);
    });
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearPing();
      this.setLive(false);
      this.scheduleReconnect();
    });
  }

  private disconnect(): void {
    const ws = this.ws;
    this.ws = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.clearPing();
    ws?.close(1000, 'idle');
    this.setLive(false);
  }

  private scheduleReconnect(): void {
    if (!this.canConnect()) return;
    this.failures += 1;
    const delay = Math.min(1000 * 2 ** (this.failures - 1), this.maxBackoffMs);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delay);
  }

  private clearPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private setLive(live: boolean): void {
    if (this.live === live) return;
    this.live = live;
    this.options.onChange(live);
  }
}

/** ws: or wss: URL for an API path on this origin. */
export const socketUrl = (path: string): string =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
