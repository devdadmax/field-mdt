# Field MDT

**Live demo: <https://mdt.hardenwallace.dev/demo>** (the MDT and the dispatch
board side by side). Project page:
<https://hardenwallace.dev/projects/field-mdt>.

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

Each board is its own Durable Object, seeded with the same demo roster (six
units, two calls). By default every browser gets **its own board**: a random
owner secret is kept in `localStorage` and the board name (`v-` and 20 hex
characters) is derived from it with SHA-256, so visitors to the public demo
never see or reset each other's changes. Every page also takes
`?board=<name>` to open a board deliberately, for example one someone shared
with **Share this board** on the dispatch console. Only the browser holding a
board's owner secret can reset it; a shared or named board cannot be reset
at all. Boards delete themselves after a day without use (see
[Limits on the public demo](#limits-on-the-public-demo)).

## Architecture

```
 Device (PWA)                                   Cloudflare
 ┌───────────────────────────────┐              ┌──────────────────────────────────┐
 │ UI ── tap ──▶ outbox          │  POST /sync  │ Worker (routing, limits, checks)  │
 │  ▲          (IndexedDB)       │ ───────────▶ │            │ RPC                  │
 │  │            │               │              │            ▼                      │
 │  └─ snapshot + pending ops    │ ◀─────────── │ BoardDO (one per board)           │
 │     (optimistic projection)   │  results +   │  ├ log: append-only, SQLite       │
 │                               │  snapshot    │  ├ projection (rebuildable)       │
 │                               │ ◀ ─ ─ ─ ─ ─  │  ├ engine: rules R1–R7            │
 │ Service worker:               │  pushed      │  └ idle alarm: delete when unused │
 │  app shell cache,             │  snapshot    │            │ WebSocket broadcast  │
 │  Background Sync of outbox    │  (WebSocket) └────────────┼──────────────────────┘
 └───────────────────────────────┘                           ▼
                                                   Dispatch board (browser)
```

- **`src/shared/`** holds the protocol types, op validation and the board
  engine. The engine is a pure state machine: no I/O, no clock. The Durable
  Object persists what it produces, and the tests run it in memory.
- **`src/worker/`** is the Worker and the `BoardDO` Durable Object. Each
  batch runs in one SQLite transaction: append to the log, rewrite the
  projection. The log is the source of truth, and tests replay it to prove
  the projection can be rebuilt from it. After every change the board pushes
  each connected MDT its unit snapshot and each dispatch console the board,
  over hibernatable WebSockets.
- **`src/client/sync/`** is the device side: the IndexedDB outbox and
  snapshot store, the optimistic projection, the sync round and its
  scheduler. The round is DOM-free, so the page and the service worker run
  the same code. A pushed snapshot is taken only when the outbox is empty
  and it is not older than the stored one, so a push can never make the
  screen count an op twice or go back in time; otherwise it triggers a
  normal sync round.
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
  zone, rejections, and pushed snapshots (taken, held back while ops are
  queued, ignored when older). The scheduler's request budget is tested with
  fake timers: no requests while the socket is up, the fallback pull and its
  backoff while it is down, nothing while the page is hidden. Owner secrets
  and visitor board names have their own tests.
- **Property-based** (`test/unit/convergence.property.test.ts`): fast-check
  generates random histories in which three MDTs (running the real outbox
  and sync code) and a dispatcher act in random order while devices drop in
  and out of coverage and replies get lost. The board pushes every change to
  each connected device, and pushes arrive late and out of step with sync
  replies; at no point may a device show one of its notes twice. After
  everyone reconnects, and the pushes still in flight have arrived, it
  checks that every device shows exactly what the board has; that every op
  reached the log exactly once and in the order it was taken; that no note
  was lost or duplicated; that no unit report ever overwrote a board value
  the crew had not seen; and that the log replays to the same board. Set
  `PROPERTY_RUNS` to change the number of runs (default 200).
- **Worker** (`test/worker/`): the HTTP API, envelope validation,
  idempotency across requests, conflicts over HTTP, log paging, state
  surviving Durable Object eviction (duplicates are still recognised from
  SQLite afterwards), WebSocket pushes to MDTs and dispatch consoles
  (including after eviction, and keepalive pings), owner-only reset, the
  per-client rate limits, the socket cap, the per-board op cap (filled with
  maximum-length notes, retries still answered), and idle cleanup: the alarm
  is scheduled without being rewritten on every request, deletes all
  storage, spares a board with an open socket, and the board comes back
  freshly seeded.
- **E2E** (`e2e/`): with `context.setOffline(true)` the test changes status
  and adds a note, **reloads the page with no network** (served by the
  service worker, outbox intact), checks nothing reached the board, goes back
  online and asserts the board and the dispatch screen converge. Other tests
  cover reassignment while offline, a status disagreement resolved from the
  MDT, a reply cut mid-sync (no duplicate note), the dead-zone switch making
  no requests, the two-tap clear, installability, and axe in both themes
  and on the demo page. An assignment reaches an idle MDT by push, with no
  API request at all over 25 seconds. Per-visitor boards: two browsers get
  different boards, the demo frames share one, a visitor can reset their own
  board but not one shared with them. Serving: security headers on the
  static pages, cache headers, the static 404 page, Open Graph tags and
  canonical URLs, and the credit footer.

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

## Limits on the public demo

The live demo runs on the Cloudflare Workers Free plan, in an account shared
with other projects: 100,000 Worker requests a day for the whole account,
and daily allowances for Durable Object requests, rows written and storage.
The app is built to stay small inside that:

- **Pages cost nothing.** Only `/api/*` runs the Worker
  (`run_worker_first`); the pages, scripts, service worker, `robots.txt` and
  the 404 page for unknown paths are static assets, which are not Worker
  requests.
- **No polling.** While the MDT is open, visible and online it holds a
  WebSocket and the board pushes changes to it; outgoing WebSocket messages
  are free. A keepalive `ping` every 30 seconds is answered by the Durable
  Object's auto-response without waking it. Only while the socket is down
  does the MDT pull on its own: after 20 s, doubling to every 160 s, and
  never while the page is hidden. Sockets close a minute after the page is
  hidden and reconnect when it is shown again.
- **Per-client rate limits** (Workers rate limiting bindings, keyed by
  client IP, counted per Cloudflare location and approximate): 120 requests
  a minute to `/api/boards/*` including socket upgrades, and 300 submitted
  ops a minute, counted per op. Over the limit the API answers 429 with
  `retry-after: 60`; the MDT keeps the ops queued and retries with backoff.
- **Bounded requests**: at most 100 ops and 256 KB per request, notes up to
  1000 characters, call nature 80 and address 160.
- **Bounded boards**: at most 1000 ops per board, seed included. A full board
  answers new ops with 409 `board_full` (the MDT says so and keeps them
  queued) until its owner resets it; ops the board already has are still
  acknowledged. At most 16 open sockets per board.
- **Disposable boards**: every request pushes an alarm a day ahead (written
  at most once an hour). When it fires and no socket is open, the board
  deletes all of its storage; the next visit seeds it again under the same
  name. So a board is gone between 23 and 24 hours after its last use.
- **Same-origin writes only**: writes and socket upgrades with another
  site's `Origin` are refused, and POST bodies must be JSON, which makes a
  cross-site request need a CORS preflight that the API never grants.

### Free-plan budget (estimates)

These are estimates from how the client behaves, not measurements of the
live site.

| Activity                                      | Worker requests                                                      |
| --------------------------------------------- | -------------------------------------------------------------------- |
| Opening `/demo` (MDT and dispatch frames)     | about 3: one sync, two socket upgrades                               |
| Each MDT action or dispatch action            | 1 (the other side gets it by push)                                   |
| Turning the dead zone off                     | 2: one sync (one more per 50 queued ops) and a socket reconnect      |
| Coming back to the tab after a minute or more | up to 3: socket reconnects and one sync                              |
| An open, idle, visible demo                   | 0 Worker requests; about 240 keepalive messages an hour to the board |
| A hidden or closed tab                        | 0                                                                    |

An active demo session with one action every 10 seconds comes to roughly
360 Worker requests an hour; a typical visit of a few minutes, a few dozen.
For comparison, polling every 5 seconds, as version 0.1.0 did, costs 720
requests an hour for each open MDT tab, about 17,000 a day, whether anyone is
looking or not.

Durable Object requests are roughly the Worker requests to `/api/boards/*`,
plus one alarm per board per day, plus incoming keepalive messages, which
Cloudflare bills at 20 messages to one request (whether that ratio applies
to the free daily allowance is not stated, so count up to 240 an hour per
open demo as the worst case). Each op writes its log row (plus its op id
index entry) and each batch rewrites the projection row, so roughly 2 to 3
rows written per op; a new board's seed writes about 15. Storage per board
is a few tens of KB in normal use; a board filled to the cap with
maximum-length notes is a few MB at most, and every board is deleted after
a day without use.

## Deploying

Production is the Worker `field-mdt` on the custom domain
`mdt.hardenwallace.dev` (see `wrangler.jsonc`). The `hardenwallace.dev` zone
must be on the same Cloudflare account. The `workers.dev` and preview URLs are
turned off, so the custom domain is the only way in.

One-time, on a machine with the repo:

```sh
pnpm install --frozen-lockfile
pnpm check                        # optional: everything CI runs
pnpm exec wrangler login          # once per machine; opens a browser
pnpm run deploy                   # vite build, then wrangler deploy
curl https://mdt.hardenwallace.dev/api/health   # {"ok":true,"protocol":1}
```

`wrangler deploy` creates everything the app needs in one go: the Worker,
the `BoardDO` Durable Object class (migration `v1`, SQLite storage), the
custom domain with its DNS record and certificate, and the two rate limiting
bindings. There are no secrets, KV namespaces or databases to create. The
rate limit `namespace_id`s (`4101`, `4102`) must not be used by another
Worker in the same account with different settings; change them in
`wrangler.jsonc` if they are.

Later deploys are `pnpm run deploy` again. `pnpm exec wrangler rollback`
returns to the previous version. Durable Object data survives deploys;
visitor boards clean themselves up.

Optional, outside this repo: a Cloudflare WAF rate limiting rule on the zone
for `mdt.hardenwallace.dev/api/*` blocks a flood before the Worker runs at
all, which the in-Worker limits cannot do (a request the Worker refuses still
counts as a Worker request).

## Limitations

- **No authentication.** Any client can sign on as any unit or act as
  dispatch on any board whose name it knows. A real deployment needs
  per-device credentials and a dispatcher login, and the unit id would come
  from the credential, not the URL. The per-visitor owner secret only guards
  reset.
- **Sign-on needs a connection once.** After that the MDT opens and works
  offline indefinitely.
- **Background Sync is Chromium-only.** Elsewhere (Safari, Firefox) the
  outbox drains when the app is next open and online, which the foreground
  scheduler handles.
- **Pushes only reach an open page.** Assignments and board changes are
  pushed over a WebSocket while the MDT is open, visible and online. A hidden
  or closed MDT learns about them the next time it is shown (or from a
  Background Sync round); there are no push notifications.
- **The projection is one JSON row** rewritten per batch. On the public demo
  a board is capped at 1000 ops, which keeps it small; without the cap,
  incident timelines would grow without bound, which suits a demo shift but
  not a year of history (see the roadmap).
- **Rate limits are approximate and per location**, and a refused request
  still counts against the Workers request allowance. They stop one client
  from using up the shared budget by accident; a determined flood needs a
  WAF rule in front (see [Deploying](#deploying)).
- **Device-local data is not encrypted** beyond what the browser and OS
  provide. Real call data would need that, plus a wipe-on-sign-off policy.
- **One Durable Object per board** means one board's throughput is bounded by
  a single object. That is the intended shape for one dispatch center.
- The `reset` endpoint is enabled through `ALLOW_RESET` and needs the board
  owner's secret; it only exists so a visitor can start their own board over.

## Roadmap

- Device and dispatcher authentication.
- Point the MDT at the CAD-MCP board by implementing this protocol there.
- Web Push notifications, so a closed MDT still hears about a new assignment.
- Log compaction: periodic projection checkpoints so replay starts from a
  checkpoint, and archived timelines for closed calls.
- Unit location (AVL) and a map, with the same offline rules.
- A recorded walkthrough for the project page.

## License

[MIT](LICENSE)
