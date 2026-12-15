/// <reference lib="webworker" />
/**
 * App-shell service worker. Precaches the build so the MDT opens with no
 * network at all, leaves /api/* alone, and drains the outbox on Background
 * Sync when the browser supports it. The precache list and build id are
 * injected at build time (see vite.config.ts).
 */
import { Store } from './sync/store';
import { syncNow } from './sync/sync';

declare const self: ServiceWorkerGlobalScope;
declare const __PRECACHE__: string[];
declare const __BUILD_ID__: string;

const CACHE = `field-mdt-${__BUILD_ID__}`;

interface SyncEvent extends ExtendableEvent {
  readonly tag: string;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((cache) => cache.addAll(__PRECACHE__))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys.filter((k) => k.startsWith('field-mdt-') && k !== CACHE).map((k) => caches.delete(k)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;

  if (request.mode === 'navigate') {
    // Cache first: on a weak signal, waiting for the network to time out is
    // exactly the delay an MDT cannot have. New builds arrive via SW update.
    event.respondWith(navigationResponse(url));
    return;
  }
  event.respondWith(caches.match(request, { cacheName: CACHE }).then((hit) => hit ?? fetch(request)));
});

/** Pages are precached under their canonical URLs ("/", "/dispatch"), matching how assets are served. */
async function navigationResponse(url: URL): Promise<Response> {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(url.pathname, { ignoreSearch: true });
  if (hit) return hit;
  try {
    return await fetch(url);
  } catch {
    return (await cache.match('/')) ?? Response.error();
  }
}

self.addEventListener('sync', (event) => {
  const syncEvent = event as SyncEvent;
  if (syncEvent.tag !== 'outbox') return;
  syncEvent.waitUntil(drainOutbox());
});

async function drainOutbox(): Promise<void> {
  const store = await Store.open();
  try {
    const outcome = await syncNow({ store });
    const clients = await self.clients.matchAll({ type: 'window' });
    for (const client of clients) client.postMessage({ type: 'synced', outcome });
    // Throwing tells the browser to retry this sync later with its own backoff.
    if (outcome.kind === 'failed') throw new Error(outcome.error);
  } finally {
    store.close();
  }
}
