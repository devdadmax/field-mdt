# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-14

First working slice.

### Added

- Sync protocol version 1: client-generated op ids, server sequence numbers,
  an append-only log, and conflict rules R1 to R7 (see
  `docs/sync-protocol.md`).
- Board engine shared by the Durable Object and the tests.
- `BoardDO` Durable Object with a SQLite op log, a rebuildable projection,
  and WebSocket broadcast to dispatch consoles.
- Installable MDT: IndexedDB outbox, optimistic projection, foreground sync
  scheduler with backoff, Background Sync from the service worker, app-shell
  precaching, simulated dead zone, day and night themes, glove-sized
  controls, two-tap clear, explicit conflict resolution.
- Dispatch board: units, calls, conflicts, live operation log.
- Side-by-side demo page.
- Unit, property-based, Worker integration, and Playwright E2E and
  accessibility tests; GitHub Actions CI.
