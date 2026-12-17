import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { replay } from '../../src/shared/engine';
import type {
  BoardView,
  DispatchResponse,
  LiveMessage,
  LogEntry,
  Op,
  SyncResponse,
  UnitStatus,
} from '../../src/shared/protocol';
import { boardForOwner, newOwnerSecret } from '../../src/shared/visitor';
import type { BoardDO } from '../../src/worker/board';
import { ALARM_SLACK_MS, IDLE_TTL_MS, MAX_BOARD_OPS, MAX_SOCKETS_PER_BOARD } from '../../src/worker/limits';

const ORIGIN = 'http://mdt.test';
const AT = '2026-06-01T12:30:00.000Z';
const CHEST = 'demo-chest-pain';
const MVC = 'demo-mvc';

let boards = 0;
/** Each test gets its own board, i.e. its own Durable Object. */
const newBoard = (): string => `t${Date.now().toString(36)}-${++boards}`;
let ids = 0;
const opId = (): string => `w-${++ids}-${crypto.randomUUID().slice(0, 8)}`;

let clients = 0;
/**
 * Every request comes from a new client address unless the test names one,
 * so the per-client rate limits only come into play where a test wants them.
 */
const call = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (!headers.has('cf-connecting-ip')) headers.set('cf-connecting-ip', `198.51.100.${++clients}`);
  return exports.default.fetch(`${ORIGIN}${path}`, { ...init, headers });
};

const JSON_HEADERS = { 'content-type': 'application/json' };

const post = (path: string, ops: unknown[], protocol = 1, headers: Record<string, string> = {}) =>
  call(path, {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...headers },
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
      ...(method === 'POST' ? { headers: JSON_HEADERS, body: JSON.stringify({ protocol: 1, ops: [] }) } : {}),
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
    expect((await call(path, { method: 'POST', headers: JSON_HEADERS, body: '{nope' })).status).toBe(400);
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

  it("resets a visitor's board for its owner, and nobody else", async () => {
    const secret = newOwnerSecret();
    const board = await boardForOwner(secret);
    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6)]);
    const reset = (owner?: string) =>
      call(`/api/boards/${board}/reset`, {
        method: 'POST',
        headers: { ...JSON_HEADERS, ...(owner ? { 'x-board-owner': owner } : {}) },
      });

    expect((await reset()).status).toBe(403);
    expect((await reset(newOwnerSecret())).status).toBe(403);
    expect((await view(board)).head).toBe(7);

    expect((await reset(secret)).status).toBe(200);
    const v = await view(board);
    expect(v.head).toBe(6);
    expect(v.units.find((u) => u.id === 'M12')?.status).toBe('DISP');
  });

  it('never resets a named, shared board', async () => {
    const res = await call(`/api/boards/${newBoard()}/reset`, {
      method: 'POST',
      headers: { ...JSON_HEADERS, 'x-board-owner': newOwnerSecret() },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'not_owner' });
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

describe('limits for a public demo', () => {
  it('answers with data-only security headers', async () => {
    const res = await call(`/api/boards/${newBoard()}/board`);
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('refuses writes that are not JSON or come from another site', async () => {
    const board = newBoard();
    const path = `/api/boards/${board}/units/M12/sync`;
    const form = await call(path, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ protocol: 1, ops: [] }),
    });
    expect(form.status).toBe(415);
    expect((await post(path, [], 1, { origin: 'https://elsewhere.example' })).status).toBe(403);
    expect((await post(path, [], 1, { origin: ORIGIN })).status).toBe(200);
    const ws = await call(`/api/boards/${board}/ws`, {
      headers: { Upgrade: 'websocket', origin: 'https://elsewhere.example' },
    });
    expect(ws.status).toBe(403);
    // Reading a board from another site is harmless and stays allowed.
    expect(
      (await call(`/api/boards/${board}/board`, { headers: { origin: 'https://x.example' } })).status,
    ).toBe(200);
  });

  it('rate limits requests per client', async () => {
    const board = newBoard();
    const me = { 'cf-connecting-ip': '203.0.113.7' };
    // Windows are aligned to the clock, so a boundary may reset the count once mid-test.
    let ok = 0;
    let limited: Response | undefined;
    for (let i = 0; i < 2 * 120 + 2 && !limited; i++) {
      const res = await call(`/api/boards/${board}/board`, { headers: me });
      if (res.status === 429) limited = res;
      else ok += 1;
    }
    expect(limited?.status).toBe(429);
    expect(limited?.headers.get('retry-after')).toBe('60');
    expect(await limited?.json()).toEqual({ error: 'rate_limited' });
    expect(ok).toBeGreaterThanOrEqual(120);
    // Other clients are unaffected, and so is the health check.
    expect((await call(`/api/boards/${board}/board`)).status).toBe(200);
    expect((await call('/api/health', { headers: me })).status).toBe(200);
  });

  it('rate limits ops per client, weighted by batch size', async () => {
    const board = newBoard();
    const me = { 'cf-connecting-ip': '203.0.113.8' };
    const batch = () =>
      Array.from({ length: 100 }, () => ({
        type: 'incident.note',
        opId: opId(),
        at: AT,
        incidentId: CHEST,
        text: 'x',
      }));
    let accepted = 0;
    let limited = false;
    for (let i = 0; i < 7 && !limited; i++) {
      const res = await post(`/api/boards/${board}/dispatch`, batch(), 1, me);
      if (res.status === 429) limited = true;
      else accepted += 1;
    }
    expect(limited).toBe(true);
    expect(accepted).toBeGreaterThanOrEqual(3);
    // Empty pulls are not charged to the op budget.
    expect((await post(`/api/boards/${board}/units/M12/sync`, [], 1, me)).status).toBe(200);
  });

  it('caps open sockets per board', async () => {
    const board = newBoard();
    const sockets: WebSocket[] = [];
    for (let i = 0; i < MAX_SOCKETS_PER_BOARD; i++) {
      const res = await call(`/api/boards/${board}/ws`, { headers: { Upgrade: 'websocket' } });
      expect(res.status).toBe(101);
      const ws = res.webSocket;
      if (!ws) throw new Error('no websocket');
      ws.accept();
      sockets.push(ws);
    }
    const over = await call(`/api/boards/${board}/ws`, { headers: { Upgrade: 'websocket' } });
    expect(over.status).toBe(429);
    for (const ws of sockets) ws.close(1000, 'done');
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

/** Opens a socket through the Worker and collects what the board pushes. */
async function openSocket(path: string) {
  const res = await call(path, { headers: { Upgrade: 'websocket' } });
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error('no websocket');
  const messages: LiveMessage[] = [];
  const raw: string[] = [];
  ws.addEventListener('message', (e) => {
    const data = e.data as string;
    raw.push(data);
    if (data !== 'pong') messages.push(JSON.parse(data));
  });
  ws.accept();
  const next = (count: number) =>
    new Promise<void>((resolveWait, reject) => {
      const deadline = Date.now() + 2000;
      const check = () => {
        if (messages.length >= count) resolveWait();
        else if (Date.now() > deadline) reject(new Error(`only ${messages.length} of ${count} messages`));
        else setTimeout(check, 5);
      };
      check();
    });
  return { ws, messages, raw, next };
}

describe('live board over WebSocket', () => {
  it('sends a dispatch console the board and log on connect, and after each change', async () => {
    const board = newBoard();
    const { ws, messages, next } = await openSocket(`/api/boards/${board}/ws`);
    await next(1);
    const first = messages[0];
    if (first?.type !== 'board') throw new Error('expected a board message');
    expect(first.view.head).toBe(6);
    expect(first.log.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);

    await sync(board, 'M12', [status('M12', 'ENR', 'DISP', CHEST, 6)]);
    await next(2);
    const second = messages[1];
    if (second?.type !== 'board') throw new Error('expected a board message');
    expect(second.view.units.find((u) => u.id === 'M12')?.status).toBe('ENR');
    expect(second.log.at(-1)).toMatchObject({ seq: 7, actor: 'unit:M12', outcome: 'applied' });
    ws.close(1000, 'done');
  });

  it('pushes an MDT its own snapshot, so a new assignment arrives without polling', async () => {
    const board = newBoard();
    const { ws, messages, next } = await openSocket(`/api/boards/${board}/units/L3/ws`);
    await next(1);
    expect(messages[0]).toMatchObject({ type: 'unit', snapshot: { board, head: 6, incident: null } });

    await dispatch(board, [{ type: 'unit.assign', opId: opId(), at: AT, unitId: 'L3', incidentId: MVC }]);
    await next(2);
    const pushed = messages[1];
    if (pushed?.type !== 'unit') throw new Error('expected a unit message');
    expect(pushed.snapshot.head).toBe(7);
    expect(pushed.snapshot.unit).toMatchObject({ id: 'L3', status: 'DISP', incidentId: MVC });
    expect(pushed.snapshot.incident?.number).toBe('INC-0002');
    // The push is exactly what a pull would have returned.
    expect(pushed.snapshot).toEqual((await sync(board, 'L3', [])).snapshot);
    ws.close(1000, 'done');
  });

  it('keeps pushing to sockets after the object is evicted', async () => {
    const board = newBoard();
    const mdt = await openSocket(`/api/boards/${board}/units/M12/ws`);
    const console_ = await openSocket(`/api/boards/${board}/ws`);
    await Promise.all([mdt.next(1), console_.next(1)]);
    await evictDurableObject(env.BOARD.getByName(board));
    await dispatch(board, [{ type: 'unit.assign', opId: opId(), at: AT, unitId: 'M12', incidentId: MVC }]);
    await Promise.all([mdt.next(2), console_.next(2)]);
    expect(mdt.messages[1]).toMatchObject({ type: 'unit', snapshot: { unit: { incidentId: MVC } } });
    expect(console_.messages[1]).toMatchObject({ type: 'board', view: { head: 7 } });
    mdt.ws.close(1000, 'done');
    console_.ws.close(1000, 'done');
  });

  it('answers keepalive pings', async () => {
    const { ws, raw, next } = await openSocket(`/api/boards/${newBoard()}/units/M12/ws`);
    await next(1);
    ws.send('ping');
    await expect.poll(() => raw.includes('pong'), { timeout: 2000 }).toBe(true);
    ws.close(1000, 'done');
  });

  it('refuses sockets for unknown units and plain requests', async () => {
    const board = newBoard();
    const unknown = await call(`/api/boards/${board}/units/NOPE/ws`, { headers: { Upgrade: 'websocket' } });
    expect(unknown.status).toBe(404);
    expect((await call(`/api/boards/${board}/ws`)).status).toBe(426);
  });
});
