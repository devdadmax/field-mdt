# Field MDT

An offline-first mobile data terminal (MDT) for responding units, built as an
installable web app. A crew sees its assigned call, changes status (en route,
on scene, transporting, available) and adds notes. All of it keeps working
with no signal, and syncs back to the dispatch board when coverage returns.

The board is a Cloudflare Durable Object with an append-only operation log.
The device and the board talk through a small, documented sync protocol
([docs/sync-protocol.md](docs/sync-protocol.md)) with idempotent operations,
server sequence numbers and explicit conflict rules.

> Demo software with synthetic data. It is not a certified public-safety
> system and must not be used for real emergencies.

## Why

Coverage drops out exactly where responders work: rural roads, parking
garages, basements, the inside of large buildings. An MDT that spins while it
waits for the network, or silently loses a status change made in a dead
zone, is worse than the radio it is supposed to back up. Two rules follow
from that:

1. **Never wait on the network.** Every tap is written to an on-device outbox
   first, and the screen updates from local state immediately.
2. **Never resolve a real disagreement silently.** If dispatch and the crew
   both changed the same thing while the crew was offline, both sides see it
   and a person decides. Changes that do not actually disagree (dispatch
   keying in the same "en route" the crew radioed in) merge without fuss.

## What you can do

- **MDT** (`/`): sign on as a unit; see the assigned call (priority, nature,
  address, other units on it); set status with six large buttons; add notes
  by typing or with one-tap quick notes; read the call log; resolve
  conflicts. Clearing yourself from a call (Available or Out of service)
  takes a second tap so a glove brush cannot do it.
- **Dispatch board** (`/dispatch`): units with status and assignment; create,
  assign and close calls; set a unit's status on its behalf; add notes; see
  and resolve open conflicts; watch the operation log. Updates live over a
  WebSocket.
- **Side-by-side demo** (`/demo`): the MDT and the board next to each other.
  Turn on **Dead zone** in the MDT, make changes on both sides, turn
  it off and watch them reconcile.

Every page takes `?board=<name>`; each board name is its own Durable Object
seeded with the same demo roster (six units, two calls). The default is
`demo`.

## Architecture

```
 Device (PWA)                                   Cloudflare
 ┌───────────────────────────────┐              ┌──────────────────────────────────┐
 │ UI ── tap ──▶ outbox          │  POST /sync  │ Worker (routing, envelope checks) │
 │  ▲          (IndexedDB)       │ ───────────▶ │            │ RPC                  │
 │  │            │               │              │            ▼                      │
 │  └─ snapshot + pending ops    │ ◀─────────── │ BoardDO (one per board)           │
 │     (optimistic projection)   │  results +   │  ├ log: append-only, SQLite       │
 │                               │  snapshot    │  ├ projection (rebuildable)       │
 │ Service worker:               │              │  └ engine: rules R1–R7            │
 │  app shell cache,             │              │            │ WebSocket broadcast  │
 │  Background Sync of outbox    │              └────────────┼──────────────────────┘
 └───────────────────────────────┘                           ▼
                                                   Dispatch board (browser)
```

- **`src/shared/`** holds the protocol types, op validation and the board
  engine. The engine is a pure state machine: no I/O, no clock. The Durable
  Object persists what it produces, and the tests run it in memory.
- **`src/worker/`** is the Worker and the `BoardDO` Durable Object. Each
  batch runs in one SQLite transaction: append to the log, rewrite the
  projection. The log is the source of truth, and tests replay it to prove
  the projection can be rebuilt from it.
- **`src/client/sync/`** is the device side: the IndexedDB outbox and
  snapshot store, the optimistic projection, and the sync round. The round
  is DOM-free, so the page and the service worker run the same code.
- **`src/client/mdt/`**, **`src/client/dispatch/`** are the two UIs, in plain
  TypeScript with a tiny element helper. No framework: the MDT's first load
  happens on whatever signal the crew has, and the bundle is small.
- **`src/client/sw.ts`** precaches the exact files of each build (the list is
  injected at build time), serves pages cache-first, leaves `/api/*` to the
  network, and drains the outbox on Background Sync.

### Key decision: a server-ordered op log, not CRDTs

A CRDT would let devices merge without a server, but the domain does not
want that. Assignments come from dispatch, and a disagreement about where an
ambulance is should reach a person, not be merged by a rule. So the board
orders everything, devices only predict the outcome of their own actions,
and the next snapshot replaces the prediction. The tradeoff: devices cannot
sync with each other directly, and two units on the same call only see each
other's updates once both have reached the board.

## Sync protocol and conflict rules

Full detail, including request and response shapes, is in
[docs/sync-protocol.md](docs/sync-protocol.md). In short:

| Rule | Situation                                                                     | What happens                                                                                                                                             |
| ---- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1   | The same `opId` arrives again (retry after a lost reply)                      | Nothing changes; the stored result comes back marked `duplicate`                                                                                         |
| R2   | A note, even for a closed call or after reassignment                          | Always appended; marked `late` when after the fact                                                                                                       |
| R3   | The unit reports status for a call dispatch moved it off while it was offline | Not applied; logged on the old call; `reassigned` conflict to acknowledge                                                                                |
| R4   | Status on the same call, and the board changed meanwhile                      | Three-way check against what the crew was looking at: applies if the board did not diverge, otherwise a `status` conflict, resolved as "board" or "unit" |
| R5   | More offline reports while a conflict is open                                 | Join the open conflict; the crew answers one question, not one per tap                                                                                   |
| R6   | The unit leaves the call while a status conflict is open                      | The conflict is closed as `superseded`                                                                                                                   |
| R7   | A second resolution of the same conflict                                      | Rejected: first resolution wins                                                                                                                          |

Ordering comes from server sequence numbers; device clocks are recorded and
shown but never used to order anything. Dispatch ops are applied as sent,
because the dispatcher works from the live board.

The protocol is the only coupling between the MDT and the board. Another
backend (a CAD system, for example) can serve the MDT by implementing one
endpoint with the same shapes and rules.

## Designed for the cab

- Status buttons are at least 88 px tall and half the screen wide; every
  other MDT control is at least 48 px. The E2E suite checks the status button
  size.
- **Day** theme is black on white for direct sunlight. **Night** theme uses
  dark surfaces and muted colours so the screen does not light up the cab.
  The OS preference picks the first one; the toggle remembers the choice.
  Both themes pass axe (WCAG 2.2 AA rules) in the E2E suite, including the
  conflict banner.
- Status is never colour alone: each button has a code and a label, the
  current one is outlined and says "Current", and the connection indicator
  uses text and shape.
- Changes and conflicts are announced to screen readers through live
  regions. Motion is limited to a press effect, and only when the OS allows
  motion.

## Running it

Requirements: Node 22.18 or later and pnpm (the version is pinned in
`package.json`). Everything runs locally; no Cloudflare account is needed.

```sh
pnpm install
pnpm dev          # builds the client, then wrangler dev on http://localhost:8851
```

Open <http://localhost:8851/demo>, or `/` and `/dispatch` in separate
windows. The service worker only registers in the production build that
`pnpm dev` serves, so offline behaviour works there too. In Chrome DevTools,
the Network panel's "Offline" option works as well as the dead-zone switch.

## Testing

```sh
pnpm lint         # Biome: lint and format check
pnpm typecheck    # tsc over the client, service worker, Worker and test configs
pnpm test:unit    # engine rules, projection, outbox and sync loop, property tests (Node + fake-indexeddb)
pnpm test:worker  # Worker and Durable Object integration tests inside workerd
pnpm test:e2e     # Playwright on a mobile Chromium profile, including axe checks
pnpm check        # all of the above
```

What the suites prove:

- **Unit** (`test/unit/`): every conflict rule, idempotency, validation and
  authorisation, and that replaying the log reproduces the board. The sync
  loop is tested against an in-memory board: failed syncs, a reload between
  tap and sync, a reply lost after the board committed, batching, the dead
  zone, rejections.
- **Property-based** (`test/unit/convergence.property.test.ts`): fast-check
  generates random histories in which three MDTs (running the real outbox
  and sync code) and a dispatcher act in random order while devices drop in
  and out of coverage and replies get lost. After everyone reconnects it
  checks that every device shows exactly what the board has; that every op
  reached the log exactly once and in the order it was taken; that no note
  was lost or duplicated; that no unit report ever overwrote a board value
  the crew had not seen; and that the log replays to the same board. Set
  `PROPERTY_RUNS` to change the number of runs (default 200).
- **Worker** (`test/worker/`): the HTTP API, envelope validation,
  idempotency across requests, conflicts over HTTP, log paging, state
  surviving Durable Object eviction (duplicates are still recognised from
  SQLite afterwards), and the WebSocket broadcast.
- **E2E** (`e2e/`): with `context.setOffline(true)` the test changes status
  and adds a note, **reloads the page with no network** (served by the
  service worker, outbox intact), checks nothing reached the board, goes back
  online and asserts the board and the dispatch screen converge. Other tests
  cover reassignment while offline, a status disagreement resolved from the
  MDT, a reply cut mid-sync (no duplicate note), the dead-zone switch making
  no requests, the two-tap clear, assignment delivery, installability, and
  axe in both themes.

The E2E suite starts its own `wrangler dev` on port 8851 (inspector on
8852) and reuses one that is already running.

## Project layout

```
src/shared/      protocol types, validation, engine, demo seed
src/worker/      Worker routes and the BoardDO Durable Object
src/client/      MDT, dispatch board, demo page, service worker, styles
src/client/sync/ outbox store, projection, sync round, scheduler
test/unit/       engine, projection, sync and property tests
test/worker/     Worker and Durable Object integration tests
e2e/             Playwright tests
docs/            sync protocol specification
public/          manifest, icons, static headers
```

## Limitations

- **No authentication.** Any client can sign on as any unit or act as
  dispatch. A real deployment needs per-device credentials and a dispatcher
  login, and the unit id would come from the credential, not the URL.
- **Sign-on needs a connection once.** After that the MDT opens and works
  offline indefinitely.
- **Background Sync is Chromium-only.** Elsewhere (Safari, Firefox) the
  outbox drains when the app is next open and online, which the foreground
  scheduler handles.
- **Assignments are pulled, not pushed.** The MDT polls every 5 seconds while
  open; the dispatch board gets WebSocket pushes.
- **The projection is one JSON row** rewritten per batch, and incident
  timelines grow without bound. That is fine for a demo shift, not for a
  year of history; see the roadmap.
- **Device-local data is not encrypted** beyond what the browser and OS
  provide. Real call data would need that, plus a wipe-on-sign-off policy.
- **One Durable Object per board** means one board's throughput is bounded by
  a single object. That is the intended shape for one dispatch center.
- The `reset` endpoint is enabled through `ALLOW_RESET` for the demo and the
  tests.

## Roadmap

- Device and dispatcher authentication.
- Point the MDT at the CAD-MCP board by implementing this protocol there.
- Push assignments to the MDT over a WebSocket while it is online.
- Log compaction: periodic projection checkpoints so replay starts from a
  checkpoint, and archived timelines for closed calls.
- Unit location (AVL) and a map, with the same offline rules.
- A recorded walkthrough for the project page.

## License

[MIT](LICENSE)
