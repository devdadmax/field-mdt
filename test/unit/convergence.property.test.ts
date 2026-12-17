/**
 * Randomised offline/online histories. Several MDTs (running the real client
 * sync code against an in-memory IndexedDB) and a dispatcher act in random
 * order while devices drop in and out of coverage and replies get lost.
 * The board also pushes snapshots over each device's live socket, and those
 * arrive late and out of step with the sync replies. Afterwards everyone
 * reconnects, and the test checks that both sides agree and nothing was lost
 * or applied twice.
 */
import fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { noteOp, resolveOp, statusOp } from '../../src/client/sync/actions';
import { project } from '../../src/client/sync/project';
import { Store } from '../../src/client/sync/store';
import { syncNow } from '../../src/client/sync/sync';
import { type OpLog, replay, submit } from '../../src/shared/engine';
import {
  FIELD_STATUSES,
  INCIDENT_STATUSES,
  type Op,
  type ResolveChoice,
  UNIT_STATUSES,
  type UnitSnapshot,
} from '../../src/shared/protocol';
import { demoRoster } from '../../src/shared/seed';
import { MemoryBoard, SEED_TIME, uniqueName } from './helpers/memory-board';

const DEVICE_UNITS = ['M12', 'M15', 'E7'] as const;
const ALL_UNITS = ['M12', 'M15', 'E7', 'L3', 'M21'] as const;

type Command =
  | { kind: 'toggle'; device: number }
  | { kind: 'status'; device: number; status: (typeof FIELD_STATUSES)[number] }
  | { kind: 'note'; device: number }
  | { kind: 'sync'; device: number; loseReply: boolean }
  | { kind: 'deliver'; device: number }
  | { kind: 'resolve'; device: number; choice: ResolveChoice }
  | { kind: 'assign'; unit: number; incident: number | null }
  | { kind: 'boardStatus'; unit: number; status: (typeof UNIT_STATUSES)[number] }
  | { kind: 'close'; incident: number }
  | { kind: 'create' }
  | { kind: 'boardResolve'; choice: ResolveChoice };

const device = fc.integer({ min: 0, max: DEVICE_UNITS.length - 1 });
const command: fc.Arbitrary<Command> = fc.oneof(
  { arbitrary: fc.record({ kind: fc.constant('toggle' as const), device }), weight: 3 },
  {
    arbitrary: fc.record({
      kind: fc.constant('status' as const),
      device,
      status: fc.constantFrom(...FIELD_STATUSES),
    }),
    weight: 5,
  },
  { arbitrary: fc.record({ kind: fc.constant('note' as const), device }), weight: 3 },
  // The board pushes after every change (see below); this delivers the oldest push still on the wire.
  { arbitrary: fc.record({ kind: fc.constant('deliver' as const), device }), weight: 4 },
  {
    arbitrary: fc.record({ kind: fc.constant('sync' as const), device, loseReply: fc.boolean() }),
    weight: 4,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant('resolve' as const),
      device,
      choice: fc.constantFrom<ResolveChoice>('board', 'unit', 'ack'),
    }),
    weight: 2,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant('assign' as const),
      unit: fc.integer({ min: 0, max: ALL_UNITS.length - 1 }),
      incident: fc.option(fc.nat(10), { nil: null }),
    }),
    weight: 3,
  },
  {
    arbitrary: fc.record({
      kind: fc.constant('boardStatus' as const),
      unit: fc.integer({ min: 0, max: ALL_UNITS.length - 1 }),
      status: fc.constantFrom(...UNIT_STATUSES),
    }),
    weight: 3,
  },
  { arbitrary: fc.record({ kind: fc.constant('close' as const), incident: fc.nat(10) }), weight: 1 },
  { arbitrary: fc.record({ kind: fc.constant('create' as const) }), weight: 1 },
  {
    arbitrary: fc.record({
      kind: fc.constant('boardResolve' as const),
      choice: fc.constantFrom<ResolveChoice>('board', 'unit', 'ack'),
    }),
    weight: 1,
  },
);

interface Device {
  unitId: string;
  store: Store;
  online: boolean;
  ops: Op[];
  /** Pushed snapshots still on the wire, oldest first. */
  socket: UnitSnapshot[];
}

const openStores: Store[] = [];
afterAll(() => {
  for (const s of openStores) s.close();
});

const offlineFetch = async (): Promise<Response> => {
  throw new TypeError('Failed to fetch');
};

async function viewOf(d: Device) {
  const snapshot = await d.store.getSnapshot();
  if (!snapshot) throw new Error('device never synced');
  return project(snapshot, await d.store.pending());
}

async function enqueue(d: Device, op: Op): Promise<void> {
  d.ops.push(op);
  await d.store.enqueue(op);
}

async function run(commands: Command[]): Promise<void> {
  const board = new MemoryBoard('prop');
  const devices: Device[] = [];
  for (const unitId of DEVICE_UNITS) {
    const store = await Store.open(uniqueName(`prop-${unitId}`));
    openStores.push(store);
    await store.setConfig({ board: 'prop', unitId });
    const d: Device = { unitId, store, online: true, ops: [], socket: [] };
    await syncNow({ store, fetch: board.fetch });
    devices.push(d);
  }
  let notes = 0;
  let created = 0;
  const now = () => board.now();
  const incidents = () => Object.keys(board.state.incidents).sort();

  let pushedHead = board.state.seq;
  for (const cmd of commands) {
    // Like the Durable Object, the board pushes every change to every connected device.
    if (board.state.seq !== pushedHead) {
      pushedHead = board.state.seq;
      for (const d of devices) if (d.online) d.socket.push(board.snapshot(d.unitId));
    }
    switch (cmd.kind) {
      case 'toggle': {
        const d = devices[cmd.device] as Device;
        d.online = !d.online;
        // Losing coverage drops the socket and whatever was still on it.
        if (!d.online) d.socket = [];
        break;
      }
      case 'deliver': {
        const d = devices[cmd.device] as Device;
        const snapshot = d.socket.shift();
        if (!snapshot) break;
        await d.store.receiveSnapshot(snapshot);
        // Whatever the push did, the crew never sees one of its notes twice.
        const texts = (await viewOf(d)).timeline.map((e) => e.text).filter((t) => t.startsWith('note-'));
        expect(new Set(texts).size).toBe(texts.length);
        break;
      }
      case 'status': {
        const d = devices[cmd.device] as Device;
        const view = await viewOf(d);
        // Mirrors the UI: incident statuses are disabled without a call, and re-tapping the current one is a no-op.
        if (INCIDENT_STATUSES.includes(cmd.status) && !view.incident) break;
        if (view.unit.status === cmd.status) break;
        await enqueue(d, statusOp(view, cmd.status, now()));
        break;
      }
      case 'note': {
        const d = devices[cmd.device] as Device;
        const view = await viewOf(d);
        if (!view.incident) break;
        await enqueue(d, noteOp(view.incident.id, `note-${++notes}`, now()));
        break;
      }
      case 'sync': {
        const d = devices[cmd.device] as Device;
        const fetch = !d.online
          ? offlineFetch
          : cmd.loseReply
            ? async (input: RequestInfo | URL, init?: RequestInit) => {
                await board.fetch(input, init);
                throw new TypeError('reply lost');
              }
            : board.fetch;
        await syncNow({ store: d.store, fetch });
        break;
      }
      case 'resolve': {
        const d = devices[cmd.device] as Device;
        const conflict = (await viewOf(d)).conflicts[0];
        if (!conflict) break;
        const choice = conflict.kind === 'reassigned' ? 'ack' : cmd.choice === 'ack' ? 'board' : cmd.choice;
        await enqueue(d, resolveOp(conflict.id, choice, now()));
        break;
      }
      case 'assign': {
        const list = incidents();
        const incidentId = cmd.incident === null ? null : (list[cmd.incident % list.length] ?? null);
        board.dispatch({
          type: 'unit.assign',
          opId: crypto.randomUUID(),
          at: now(),
          unitId: ALL_UNITS[cmd.unit] as string,
          incidentId,
        });
        break;
      }
      case 'boardStatus': {
        const unit = board.state.units[ALL_UNITS[cmd.unit] as string];
        if (!unit) break;
        board.dispatch({
          type: 'unit.status',
          opId: crypto.randomUUID(),
          at: now(),
          unitId: unit.id,
          status: cmd.status,
          incidentId: unit.incidentId,
          fromStatus: unit.status,
          baseSeq: board.state.seq,
        });
        break;
      }
      case 'close': {
        const list = incidents();
        const incidentId = list[cmd.incident % list.length];
        if (incidentId)
          board.dispatch({ type: 'incident.close', opId: crypto.randomUUID(), at: now(), incidentId });
        break;
      }
      case 'create': {
        created += 1;
        board.dispatch({
          type: 'incident.create',
          opId: crypto.randomUUID(),
          at: now(),
          incidentId: `prop-inc-${created}`,
          nature: 'Test call',
          address: `${created} Test St`,
          priority: 2,
        });
        break;
      }
      case 'boardResolve': {
        const conflict = Object.values(board.state.conflicts).find((c) => c.resolution === null);
        if (!conflict) break;
        const choice = conflict.kind === 'reassigned' ? 'ack' : cmd.choice === 'ack' ? 'unit' : cmd.choice;
        board.dispatch({
          type: 'conflict.resolve',
          opId: crypto.randomUUID(),
          at: now(),
          conflictId: conflict.id,
          choice,
        });
        break;
      }
    }
  }

  // Coverage returns everywhere. Two rounds: the first pushes, the second
  // pulls whatever the other devices pushed after this one's first round.
  for (const round of [1, 2]) {
    for (const d of devices) {
      d.online = true;
      expect(await syncNow({ store: d.store, fetch: board.fetch }), `round ${round}`).toMatchObject({
        kind: 'synced',
      });
    }
  }

  // Pushes still on the wire arrive after the final sync. None of them is newer
  // than what the device now has, so none may change what it shows.
  for (const d of devices) {
    for (const snapshot of d.socket) await d.store.receiveSnapshot(snapshot);
  }

  // 1. Every outbox drained, and every device shows exactly what the board has.
  for (const d of devices) {
    expect(await d.store.pendingCount()).toBe(0);
    const local = await d.store.getSnapshot();
    expect(local).toEqual(board.snapshot(d.unitId));
    expect((await viewOf(d)).unit).toEqual(board.state.units[d.unitId]);
  }

  // 2. Every device op reached the log exactly once, in the order it was taken.
  const seqByOp = new Map(board.entries.map((e) => [e.opId, e.seq]));
  expect(seqByOp.size).toBe(board.entries.length);
  for (const d of devices) {
    const seqs = d.ops.map((op) => seqByOp.get(op.opId));
    expect(seqs.every((s) => s !== undefined)).toBe(true);
    expect([...(seqs as number[])].sort((a, b) => a - b)).toEqual(seqs);
  }

  // 3. The log is gap-free, and replaying it reproduces the board.
  expect(board.entries.map((e) => e.seq)).toEqual(board.entries.map((_, i) => i + 1));
  expect(replay(demoRoster(SEED_TIME), board.entries)).toEqual(board.state);

  // 4. Never silently: a unit report only changed the board if the board
  // still showed what the crew was looking at (or already agreed with it).
  const step = demoRoster(SEED_TIME);
  const seen = new Set<string>();
  const stepLog: OpLog = { find: () => undefined, append: (e) => seen.add(e.opId) };
  for (const entry of board.entries) {
    const op = entry.op as Op;
    if (entry.actor.startsWith('unit:') && op.type === 'unit.status' && entry.outcome === 'applied') {
      const before = step.units[op.unitId];
      expect(before?.incidentId).toBe(op.incidentId);
      expect([op.fromStatus, op.status]).toContain(before?.status);
    }
    step.seq = entry.seq - 1;
    submit(step, stepLog, entry.actor, [entry.op], entry.serverAt);
  }

  // 5. Notes are never lost or duplicated, whatever happened around them.
  const allNotes = Object.values(board.state.incidents).flatMap((i) =>
    i.timeline.filter((e) => e.kind === 'note' && e.actor.startsWith('unit:')).map((e) => e.text),
  );
  for (const d of devices) {
    for (const op of d.ops) {
      if (op.type === 'incident.note') expect(allNotes.filter((t) => t === op.text)).toHaveLength(1);
    }
  }

  // 6. Board invariants.
  for (const unit of Object.values(board.state.units)) {
    if (unit.incidentId === null) {
      expect(INCIDENT_STATUSES).not.toContain(unit.status);
    } else {
      const incident = board.state.incidents[unit.incidentId];
      expect(incident?.closedAt).toBeNull();
      expect(incident?.unitIds).toContain(unit.id);
      expect(['AVL', 'OOS']).not.toContain(unit.status);
    }
  }
  for (const incident of Object.values(board.state.incidents)) {
    for (const unitId of incident.unitIds) expect(board.state.units[unitId]?.incidentId).toBe(incident.id);
    if (incident.closedAt !== null) expect(incident.unitIds).toEqual([]);
  }
  for (const entry of board.entries) {
    if (entry.outcome === 'conflict') expect(board.state.conflicts[entry.conflictId ?? '']).toBeDefined();
  }
}

describe('convergence under random offline histories', () => {
  it('devices and board agree, and no op is lost or applied twice', async () => {
    await fc.assert(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 60 }), run), {
      numRuns: Number(process.env.PROPERTY_RUNS ?? 200),
    });
  }, 120_000);
});
