# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

Preparation for the public demo at <https://mdt.hardenwallace.dev>.

### Added

- Unit socket `/api/boards/:board/units/:unit/ws`: the board pushes each MDT
  its snapshot on connect and after every change. Dispatch consoles also
  receive the newest log entries with each board message.
- Per-visitor boards: each browser gets its own board, derived from an owner
  secret kept in `localStorage`. `?board=` still opens a shared board.
- Idle cleanup: a board unused for about a day deletes its storage and is
  seeded again on its next use.
- Limits for a public demo: per-client rate limits on requests and on ops,
  at most 1000 ops per board (HTTP 409 `board_full`), at most 16 sockets per
  board, same-origin writes and JSON-only POST bodies.
- Production configuration for the `mdt.hardenwallace.dev` custom domain, a
  static 404 page, `robots.txt`, security headers, Open Graph tags,
  canonical URLs, and a small credit footer with the synthetic-data notice.
- README sections on the demo's limits, a free-plan budget estimate, and
  deploying.

### Changed

- The MDT no longer polls every 5 seconds. With its socket up it makes no
  requests of its own; with the socket down it pulls after 20 s, doubling
  to every 160 s, and never while hidden. Sockets close a minute after the
  page is hidden.
- Reset needs the board owner's secret and only applies to visitor boards.
- Sync errors carry the board's error code, and the MDT names a full board
  and rate limiting instead of reporting no connection.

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
