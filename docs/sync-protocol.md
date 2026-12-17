# Field MDT sync protocol (version 1)

This is the contract between a device (the MDT) and a board (the Durable
Object). It is deliberately small so that another board, for example a CAD
system, can implement the server side without sharing any code. The
TypeScript version of every type below is in `src/shared/protocol.ts`; the
rules are implemented in `src/shared/engine.ts`.

## Model

- A **board** is one dispatch center's live picture: units, incidents
  (calls), open conflicts, and an **append-only operation log**.
- Every change, from a device or from dispatch, is an **op**. Ops are
  created on the device, stored in the device's outbox first, and sent later.
- The board gives every op it processes the next **sequence number** (`seq`)
  and writes it to the log with its outcome. The log is the source of truth;
  the board's current state is a projection that can be rebuilt by replaying
  the log (tests check this).
- Device clocks are recorded (`at`, shown as "device time") but never used for
  ordering. Order is the order in which ops reach the board, and within one
  device, the order the crew took them.

## Endpoints

All bodies are JSON. `:board` matches `^[a-z0-9][a-z0-9-]{0,39}$`.

| Method | Path                                   | Body                                        | Response                                                                                             |
| ------ | -------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `POST` | `/api/boards/:board/units/:unit/sync`  | `{ protocol: 1, ops: Op[] }` (0 to 100 ops) | `{ protocol, results: OpResult[], snapshot: UnitSnapshot }`                                          |
| `POST` | `/api/boards/:board/dispatch`          | `{ protocol: 1, ops: Op[] }`                | `{ protocol, results: OpResult[], head }`                                                            |
| `GET`  | `/api/boards/:board/board`             |                                             | `BoardView` (units, open and recently closed incidents, open conflicts, head)                        |
| `GET`  | `/api/boards/:board/log?since=&limit=` |                                             | `{ entries: LogEntry[] }`; with `since`, entries after it, oldest first; without, the newest `limit` |
| `GET`  | `/api/boards/:board/units/:unit/ws`    | WebSocket upgrade                           | Messages `{ type: "unit", snapshot: UnitSnapshot }` on connect and after every change                |
| `GET`  | `/api/boards/:board/ws`                | WebSocket upgrade                           | Messages `{ type: "board", view: BoardView, log: LogEntry[] }` (newest 40 entries), same timing      |
| `POST` | `/api/boards/:board/reset`             | `{}`, header `x-board-owner: <secret>`      | Re-seeds a visitor's own board. Only when `ALLOW_RESET` is `"true"`; see "Visitor boards" below      |

A sync with an empty `ops` array is a pull: it returns the current snapshot.
The device does this when it starts, after an event (back online, page shown)
and, only while its live socket is down, on a slow fallback timer.

On either socket a client may send the text `ping`; the board answers `pong`
without waking up. Anything else a client sends is ignored. A pushed
`UnitSnapshot` is exactly what an empty sync at that moment would return.

A request is refused as a whole (HTTP 400) only when the envelope is wrong:
bad JSON, wrong `protocol`, more than 100 ops, or an op without a usable
`opId`. Any other problem with an op is reported per op as `rejected`, so one
bad op can never block the rest of a queue.

Other refusals of a whole request, each with a body `{ "error": "<code>" }`.
None of them consumes or logs any op, so the device keeps them queued and
retries:

| Status | `error`                | When                                                                                    |
| ------ | ---------------------- | --------------------------------------------------------------------------------------- |
| 403    | `cross_origin`         | A write or socket upgrade carries another site's `Origin`                               |
| 403    | `not_owner`            | Reset without the board owner's secret, or of a board that is not a visitor board       |
| 409    | `board_full`           | The ops would take the board past its cap (1000 on the public demo); retries still work |
| 415    | `expected_json`        | A POST without `content-type: application/json`                                         |
| 429    | `rate_limited`         | The client is over its request or op rate; `retry-after` says when to try again         |
| 429    | `too_many_connections` | Socket upgrade on a board that already has its maximum of open sockets                  |

## Visitor boards

`:board` can be any valid name, and opening an unused name seeds a new board.
The reference client picks one per browser: it keeps a random 32-hex-digit
owner secret and uses `v-` followed by the first 20 hex digits of
`SHA-256("field-mdt board " + secret)` as its board name
(`src/shared/visitor.ts`). Reset is only accepted for such a name, and only
with the secret that produces it in `x-board-owner`. Sharing a board's name
lets others use it but not reset it.

A board that has had no requests and no open sockets for about a day deletes
all of its storage; the next request seeds it again, so its `head` starts
over at the seed's. Devices handle that like a reset: see rule 3 under
"Device behaviour".

## Ops

Every op has `opId` (client-generated, unique; the device uses
`crypto.randomUUID()`), `at` (device time, ISO 8601) and `type`.

| Type               | Who                            | Fields                                                                                                                                                                                                          |
| ------------------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unit.status`      | unit, dispatch                 | `unitId`, `status`, `incidentId` (what the sender believed the unit was on), `fromStatus` (what the sender was looking at, including its own unsynced changes), `baseSeq` (board head the sender had last seen) |
| `incident.note`    | unit, dispatch                 | `incidentId`, `text` (1 to 1000 chars)                                                                                                                                                                          |
| `conflict.resolve` | unit (own conflicts), dispatch | `conflictId`, `choice`: `board`, `unit` or `ack`                                                                                                                                                                |
| `incident.create`  | dispatch                       | `incidentId` (client-generated), `nature`, `address`, `priority` 1 to 3                                                                                                                                         |
| `unit.assign`      | dispatch                       | `unitId`, `incidentId` or `null` to clear                                                                                                                                                                       |
| `incident.close`   | dispatch                       | `incidentId`                                                                                                                                                                                                    |

Statuses: `AVL` available, `DISP` dispatched (set by assignment only), `ENR`
en route, `ONS` on scene, `TRN` transporting, `HOS` at hospital, `OOS` out of
service. `DISP`, `ENR`, `ONS`, `TRN` and `HOS` need an incident. `AVL` and
`OOS` take the unit off its incident.

## Results

Each op gets an `OpResult`: `{ opId, seq, outcome, reason?, conflictId?, duplicate? }`.

- `applied`: the op changed the board (or was already true; an op that
  changes nothing is still `applied`).
- `conflict`: the op was recorded but not applied; it is held in the
  conflict named by `conflictId`, which someone must resolve.
- `rejected`: the op was recorded and refused; `reason` says why
  (`unknown_incident`, `no_assignment`, `forbidden`, `invalid_*`, ...).
- `duplicate: true`: this `opId` was processed before; the result is the
  stored one, with the original `seq`, and nothing changed.

All three outcomes are final. The device removes the op from its outbox on
any result and shows rejections to the crew.

## Conflict rules

The board processes ops one at a time, in arrival order, with these rules.
Each rule has a label used in code comments and tests.

**R1, idempotency.** An `opId` the board has already processed is never
applied again. The stored result is returned with `duplicate: true`. This is
what makes retries safe: if the connection drops after the board commits a
batch but before the device hears back, the device sends the same ops again
and gets the same answers.

**R2, notes never conflict.** A note is an append-only fact. It is added to
its incident even if the incident has been closed or the unit has been moved
to another call in the meantime; in those cases it is marked `late`. A note
is rejected only if the incident does not exist.

**R3, reassigned while offline.** A unit sends a status for an incident it is
no longer on (`op.incidentId` differs from the board's assignment):

- If someone other than the unit changed the unit after `baseSeq` (dispatch
  reassigned it, cleared it or closed the call), the report is **not applied**:
  dispatch is the authority on assignments. The report is written to the old
  incident's timeline as a `late-status` entry, and a `reassigned` conflict is
  opened so both the crew and dispatch see what happened. It can only be
  acknowledged (`ack`), by either side.
- Otherwise the unit is claiming a call it was never on, and the op is
  rejected (`not_assigned`).

**R4, three-way status check.** For a status on the unit's current incident,
the board compares three values: what the crew was looking at
(`fromStatus`), what it now reports (`status`), and what the board has.

- Board equals `fromStatus`: nobody else changed it, so apply.
- Board equals `status`: both sides already agree, so apply (no change).
- Otherwise the board and the unit disagree. The board keeps its value and
  opens a `status` conflict holding the unit's report. It is resolved with
  `board` (keep the board's value) or `unit` (apply the unit's report).

Dispatch relaying the same progress over the radio ("Medic 12 en route") is
therefore not a conflict, while dispatch marking the unit on scene while the
unit reports en route is.

**R5, one conflict at a time per unit and incident.** While a conflict for a
unit and incident is open, that unit's later status reports for the same
incident join it: the conflict's claim becomes the latest report, and its
`opIds` lists every report it holds. A crew that went ENR, ONS, TRN in a dead
zone gets one question ("board says ONS, you said TRN"), not three.

**R6, superseded.** If the unit leaves the incident (reassigned, cleared,
call closed) while a `status` conflict is open, the conflict is closed as
`superseded`, because the question no longer matters.

**R7, first resolution wins.** A conflict can be resolved once. A second
resolution, from either side, is rejected with `already_resolved`. A `unit`
resolution is credited to the unit, so it does not make the unit's other
in-flight reports look stale.

**Dispatch is online.** Ops from dispatch are applied as sent (subject to
validation). Dispatch works from the live board, so there is no stale view to
reconcile.

## Device behaviour

The reference client in `src/client/sync/` does the following:

1. Every action is written to the IndexedDB outbox before anything else. The
   UI renders the last snapshot with the outbox replayed on top (an
   optimistic projection), so it never waits on the network.
2. A sync round sends the outbox in order, in batches of up to 50, and then
   applies the response in one IndexedDB transaction: remove the
   acknowledged ops and store the new snapshot together.
3. While the page is visible and online it keeps the unit socket open. A
   pushed snapshot is stored only if, in one IndexedDB transaction, the
   outbox is empty and the stored snapshot's `head` is not higher. With ops
   queued, the snapshot plus the queued ops could count an op the board has
   already applied twice, and the next round brings a fresh snapshot anyway.
   A lower `head` means a reordered message or a board that was reset or
   cleaned up; either way the device runs a sync round instead, whose reply
   it always takes.
4. A round runs after each action, when the browser reports it is back
   online, when the app becomes visible (unless the socket is up and nothing
   is queued), when a push could not be taken as is, and from the service
   worker on a Background Sync event where the browser supports it. There is
   no fixed polling: only while the socket is down does the device pull on
   its own, after 20 s and then doubling up to every 160 s, and never while
   the page is hidden. A Web Lock keeps it to one round at a time per device;
   R1 makes an overlap harmless anyway.
5. Failures back off exponentially (1 s doubling to 30 s) and reset when the
   browser reports it is back online. The socket reconnects with its own
   backoff (1 s doubling to 60 s), sends `ping` every 30 s, and closes a
   minute after the page is hidden.
6. The "Dead zone" switch stops all sync and socket traffic from the page and
   the service worker, so the behaviour can be shown on a desk with working
   Wi-Fi.

## Pointing a device at another board

A different backend only has to implement the unit sync endpoint with the
same request and response shapes and rules R1 to R7. The unit socket is
optional: without it the device falls back to pulling, as described above.
`UnitSnapshot` is the full contract for what the MDT shows.
