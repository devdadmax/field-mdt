import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { replay } from '../../src/shared/engine';
import type {
  BoardView,
  DispatchResponse,
  LogEntry,
  Op,
  SyncResponse,
  UnitStatus,
} from '../../src/shared/protocol';
import type { BoardDO } from '../../src/worker/board';
import { ALARM_SLACK_MS, IDLE_TTL_MS, MAX_BOARD_OPS } from '../../src/worker/limits';

const ORIGIN = 'http://mdt.test';
const AT = '2026-06-01T12:30:00.000Z';
const CHEST = 'demo-chest-pain';
const MVC = 'demo-mvc';

let boards = 0;
/** Each test gets its own board, i.e. its own Durable Object. */
const newBoard = (): string => `t${Date.now().toString(36)}-${++boards}`;
let ids = 0;
const opId = (): string => `w-${++ids}-${crypto.randomUUID().slice(0, 8)}`;

const call = (path: string, init?: RequestInit) => exports.default.fetch(`${ORIGIN}${path}`, init);

const post = (path: string, ops: unknown[], protocol = 1) =>
  call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol, ops }),
  });

async function sync(board: string, unit: string, ops: Op[]): Promise<SyncResponse> {
  const res = await post(`/api/boards/${board}/units/${unit}/sync`, ops);
  expect(res.status).toBe(200);
  return res.json();
}

async function dispatch(board: string, ops: Op[]): Promise<DispatchResponse> {
  const res = await post(`/api/boards/${board}/dispatch`, ops);
  expect(res.status).toBe(200);
  return res.json();
}

async function view(board: string): Promise<BoardView> {
  return (await call(`/api/boards/${board}/board`)).json();
}

const status = (
  unitId: string,
  to: UnitStatus,
  from: UnitStatus,
  incidentId: string | null,
  baseSeq: number,
): Op => ({
  type: 'unit.status',
  opId: opId(),
  at: AT,
  unitId,
  status: to,
  fromStatus: from,
  incidentId,
  baseSeq,
});

describe('routing and validation', () => {
  it('reports health', async () => {
    const res = await call('/api/health');
    expect(await res.json()).toEqual({ ok: true, protocol: 1 });
  });

  it('seeds a new board with the demo roster', async () => {
    const v = await view(newBoard());
    expect(v.head).toBe(6);
    expect(v.units.map((u) => u.id)).toEqual(['BC1', 'E7', 'L3', 'M12', 'M15', 'M21']);
    expect(v.incidents.map((i) => i.number)).toEqual(['INC-0001', 'INC-0002']);
  });

  it.each([
    ['/api/boards/Bad_Name/board', 'GET', 400],
    ['/api/boards/ok/nothing', 'GET', 404],
    ['/api/elsewhere', 'GET', 404],
    ['/api/boards/ok/units/NOPE/sync', 'POST', 404],
  ])('%s %s -> %i', async (path, method, expected) => {
    const res = await call(path, {
      method,
      ...(method === 'POST' ? { body: JSON.stringify({ protocol: 1, ops: [] }) } : {}),
    });
    expect(res.status).toBe(expected);
  });

  it('refuses malformed envelopes before they reach the board', async () => {
    const board = newBoard();
    const path = `/api/boards/${board}/units/M12/sync`;
    expect((await post(path, [], 99)).status).toBe(400);
    expect((await post(path, [{ type: 'incident.note' }])).status).toBe(400);
    expect(
      (
        await post(
          path,
          Array.from({ length: 101 }, () => ({ opId: opId() })),
        )
      ).status,
    ).toBe(400);
    expect((await call(path, { method: 'POST', body: '{nope' })).status).toBe(400);
    expect((await view(board)).head).toBe(6);
  });

  it('logs a well-identified but invalid op as rejected instead of failing the batch', async () => {
    const board = newBoard();
    const good = status('M12', 'ENR', 'DISP', CHEST, 6);
    const body = await sync(board, 'M12', [
      { opId: 'junk-1', at: AT, type: 'unit.status' } as unknown as Op,
      good,
    ]);
    expect(body.results.map((r) => r.outcome)).toEqual(['rejected', 'applied']);
    expect(body.snapshot.unit.status).toBe('ENR');
  });
});

describe('sync protocol over HTTP', () => {
  it('is idempotent across requests', async () => {
    const board = newBoard();
    const op = status('M12', 'ENR', 'DISP', CHEST, 6);
    const first = await sync(board, 'M12', [op]);
    const second = await sync(board, 'M12', [op]);
    expect(second.results[0]).toEqual({ ...first.results[0], duplicate: true });
    expect(second.snapshot.head).toBe(first.snapshot.head);
    const { entries } = (await (await call(`/api/boards/${board}/log?since=6`)).json()) as {
      entries: LogEntry[];
    };
    expect(entries.filter((e) => e.opId === op.opId)).toHaveLength(1);
  });

  it('returns the unit snapshot with its incident and partners', async () => {
    const board = newBoard();
    const { snapshot } = await sync(board, 'M12', []);
    expect(snapshot).toMatchObject({
      board,
      head: 6,
      unit: { id: 'M12', status: 'DISP', incidentId: CHEST },
    });
    expect(snapshot.incident?.number).toBe('INC-0001');
    expect(snapshot.partners).toEqual([{ id: 'E7', callsign: 'Engine 7', status: 'DISP' }]);
  });

  it('surfaces a reassignment made while the unit was offline as a conflict on both sides', async () => {
    const board = newBoard();
    await dispatch(board, [{ type: 'unit.assign', opId: opId(), at: AT, unitId: 'M12', incidentId: MVC }]);
    const { results, snapshot } = await sync(board, 'M12', [
      status('M12', 'ONS', 'DISP', CHEST, 6),
      { type: 'incident.note', opId: opId(), at: AT, incidentId: CHEST, text: 'Pt contact' },
    ]);
    expect(results.map((r) => r.outcome)).toEqual(['conflict', 'applied']);
    expect(snapshot.unit).toMatchObject({ status: 'DISP', incidentId: MVC });
    expect(snapshot.conflicts).toHaveLength(1);

    const v = await view(board);
    expect(v.conflicts.map((c) => c.kind)).toEqual(['reassigned']);
    const resolved = await dispatch(board, [
      { type: 'conflict.resolve', opId: opId(), at: AT, conflictId: v.conflicts[0]?.id ?? '', choice: 'ack' },
    ]);
    expect(resolved.results[0]?.outcome).toBe('applied');
    expect((await sync(board, 'M12', [])).snapshot.conflicts).toEqual([]);
  });

  it('pages the log with since and limit', async () => {
    const board = newBoard();
    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6), status('M12', 'ONS', 'ENR', CHEST, 6)]);
    const page = async (q: string) =>
      ((await (await call(`/api/boards/${board}/log${q}`)).json()) as { entries: LogEntry[] }).entries.map(
        (e) => e.seq,
      );
    expect(await page('?since=0&limit=3')).toEqual([1, 2, 3]);
    expect(await page('?since=6')).toEqual([7, 8]);
    expect(await page('?limit=2')).toEqual([7, 8]);
    expect((await call(`/api/boards/${board}/log?since=-1`)).status).toBe(400);
  });

  it('resets a board to the demo seed', async () => {
    const board = newBoard();
    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6)]);
    expect((await call(`/api/boards/${board}/reset`, { method: 'POST' })).status).toBe(200);
    const v = await view(board);
    expect(v.head).toBe(6);
    expect(v.units.find((u) => u.id === 'M12')?.status).toBe('DISP');
  });
});

describe('Durable Object storage', () => {
  it('keeps the projection consistent with its append-only log', async () => {
    const board = newBoard();
    await dispatch(board, [{ type: 'unit.assign', opId: opId(), at: AT, unitId: 'L3', incidentId: CHEST }]);
    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6), status('M12', 'ONS', 'ENR', CHEST, 6)]);
    await sync(board, 'L3', [status('L3', 'AVL', 'DISP', CHEST, 7)]);

    const stub = env.BOARD.getByName(board);
    const [roster, projection, rawEntries] = await Promise.all([
      stub.roster(),
      stub.projection(),
      stub.entries(0, 500),
    ]);
    // `op` is typed unknown, which RPC typings cannot express; the value is plain JSON.
    const entries = rawEntries as unknown as LogEntry[];
    expect(entries.map((e) => e.seq)).toEqual(entries.map((_, i) => i + 1));
    expect(replay(roster, entries)).toEqual(projection);
  });

  it('reloads the same state after the object is evicted', async () => {
    const board = newBoard();
    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6)]);
    const before = await view(board);
    const stub = env.BOARD.getByName(board);
    await evictDurableObject(stub);
    expect(await view(board)).toEqual(before);
    const rows = await runInDurableObject(stub, (_instance: BoardDO, state) =>
      state.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM log').one(),
    );
    expect(rows.n).toBe(7);
  });

  it('a duplicate after eviction is still recognised from SQLite', async () => {
    const board = newBoard();
    const op = status('M12', 'ENR', 'DISP', CHEST, 6);
    await sync(board, 'M12', [op]);
    await evictDurableObject(env.BOARD.getByName(board));
    const again = await sync(board, 'M12', [op]);
    expect(again.results[0]).toMatchObject({ duplicate: true, outcome: 'applied', seq: 7 });
  });
});

describe('bounded, disposable boards', () => {
  const note = (text: string): Op => ({
    type: 'incident.note',
    opId: opId(),
    at: AT,
    incidentId: CHEST,
    text,
  });

  it(`refuses new ops past ${MAX_BOARD_OPS} but still answers retries`, async () => {
    const board = newBoard();
    // Fill the board to the cap with maximum-length notes: the worst case for the projection size.
    const long = 'x'.repeat(1000);
    let head = 6;
    let last: Op | undefined;
    while (head < MAX_BOARD_OPS) {
      const batch = Array.from({ length: Math.min(100, MAX_BOARD_OPS - head) }, () => note(long));
      head = (await dispatch(board, batch)).head;
      last = batch.at(-1);
    }
    expect(head).toBe(MAX_BOARD_OPS);

    const full = await post(`/api/boards/${board}/units/M12/sync`, [note('one more')]);
    expect(full.status).toBe(409);
    expect(await full.json()).toEqual({ error: 'board_full' });
    expect((await post(`/api/boards/${board}/dispatch`, [note('one more')])).status).toBe(409);

    // An op the board already has is still acknowledged, so a device can clear its outbox.
    const retry = await post(`/api/boards/${board}/dispatch`, [last]);
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as DispatchResponse).results[0]).toMatchObject({ duplicate: true });
    // Pulls keep working.
    expect((await sync(board, 'M12', [])).snapshot.head).toBe(MAX_BOARD_OPS);
    expect((await view(board)).incidents.find((i) => i.id === CHEST)?.timeline.length).toBeGreaterThan(990);
  });

  it('schedules idle cleanup on use, without rewriting the alarm on every request', async () => {
    const board = newBoard();
    const stub = env.BOARD.getByName(board);
    const before = Date.now();
    await view(board);
    const first = await runInDurableObject(stub, (_i: BoardDO, state) => state.storage.getAlarm());
    expect(first).toBeGreaterThanOrEqual(before + IDLE_TTL_MS);
    expect(first).toBeLessThanOrEqual(Date.now() + IDLE_TTL_MS);
    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6)]);
    const second = await runInDurableObject(stub, (_i: BoardDO, state) => state.storage.getAlarm());
    expect(second).toBe(first);
    expect((second ?? 0) - Date.now()).toBeGreaterThan(IDLE_TTL_MS - ALARM_SLACK_MS);
  });

  it('an idle board deletes all of its storage, and comes back freshly seeded', async () => {
    const board = newBoard();
    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6)]);
    const stub = env.BOARD.getByName(board);
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    const after = await runInDurableObject(stub, async (_i: BoardDO, state) => ({
      tables: state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('log', 'meta')",
        )
        .toArray().length,
      alarm: await state.storage.getAlarm(),
    }));
    expect(after).toEqual({ tables: 0, alarm: null });

    // The next visitor gets the demo seed again, with the board name unchanged.
    const v = await view(board);
    expect(v.head).toBe(6);
    expect(v.units.find((u) => u.id === 'M12')?.status).toBe('DISP');
    expect(await runInDurableObject(stub, (_i: BoardDO, state) => state.storage.getAlarm())).not.toBeNull();
  });

  it('a board with an open socket is kept', async () => {
    const board = newBoard();
    const res = await call(`/api/boards/${board}/ws`, { headers: { Upgrade: 'websocket' } });
    const ws = res.webSocket;
    if (!ws) throw new Error('no websocket');
    ws.accept();
    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6)]);
    const stub = env.BOARD.getByName(board);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await view(board)).units.find((u) => u.id === 'M12')?.status).toBe('ENR');
    expect(await runInDurableObject(stub, (_i: BoardDO, state) => state.storage.getAlarm())).not.toBeNull();
    ws.close(1000, 'done');
  });
});

describe('live board over WebSocket', () => {
  it('sends the board on connect and broadcasts each change', async () => {
    const board = newBoard();
    const res = await call(`/api/boards/${board}/ws`, { headers: { Upgrade: 'websocket' } });
    expect(res.status).toBe(101);
    const ws = res.webSocket;
    if (!ws) throw new Error('no websocket');
    const messages: { type: string; view: BoardView }[] = [];
    const next = (count: number) =>
      new Promise<void>((resolveWait) => {
        const check = () => (messages.length >= count ? resolveWait() : setTimeout(check, 5));
        check();
      });
    ws.addEventListener('message', (e) => {
      messages.push(JSON.parse(e.data as string));
    });
    ws.accept();
    await next(1);
    expect(messages[0]?.view.head).toBe(6);

    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6)]);
    await next(2);
    expect(messages[1]?.view.units.find((u) => u.id === 'M12')?.status).toBe('ENR');
    ws.close(1000, 'done');
  });

  it('rejects a non-upgrade request', async () => {
    const res = await call(`/api/boards/${newBoard()}/ws`);
    expect(res.status).toBe(426);
  });
});
