import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noteOp, statusOp } from '../../src/client/sync/actions';
import { project } from '../../src/client/sync/project';
import { Store } from '../../src/client/sync/store';
import { BATCH_SIZE, syncNow } from '../../src/client/sync/sync';
import { MemoryBoard, uniqueName } from './helpers/memory-board';
import { assign, CHEST, MVC } from './helpers/ops';

let board: MemoryBoard;
let store: Store;
let dbName: string;

const offline = vi.fn(async () => {
  throw new TypeError('Failed to fetch');
});

async function currentView() {
  const snapshot = await store.getSnapshot();
  if (!snapshot) throw new Error('no snapshot yet');
  return project(snapshot, await store.pending());
}

beforeEach(async () => {
  board = new MemoryBoard();
  dbName = uniqueName('mdt');
  store = await Store.open(dbName);
  await store.setConfig({ board: 'test', unitId: 'M12' });
  expect(await syncNow({ store, fetch: board.fetch })).toEqual({ kind: 'synced', sent: 0 });
});

afterEach(() => {
  store.close();
  offline.mockClear();
});

describe('outbox', () => {
  it('keeps every action through a failed sync and a reload', async () => {
    let view = await currentView();
    await store.enqueue(statusOp(view, 'ENR'));
    view = await currentView();
    await store.enqueue(statusOp(view, 'ONS'));
    await store.enqueue(noteOp(CHEST, 'Pt contact'));

    expect(await syncNow({ store, fetch: offline })).toMatchObject({ kind: 'failed' });
    expect((await store.getSyncState()).lastError).toBe('Failed to fetch');

    // A reload is a fresh connection to the same database.
    store.close();
    store = await Store.open(dbName);
    expect(await store.pendingCount()).toBe(3);
    expect((await currentView()).unit.status).toBe('ONS');

    expect(await syncNow({ store, fetch: board.fetch })).toEqual({ kind: 'synced', sent: 3 });
    expect(await store.pendingCount()).toBe(0);
    expect(board.state.units.M12?.status).toBe('ONS');
    expect((await store.getSnapshot())?.unit.status).toBe('ONS');
  });

  it('sends ops in the order they were taken', async () => {
    const texts = ['one', 'two', 'three', 'four'];
    for (const t of texts) await store.enqueue(noteOp(CHEST, t));
    await syncNow({ store, fetch: board.fetch });
    const notes = board.state.incidents[CHEST]?.timeline.filter(
      (e) => e.kind === 'note' && e.actor === 'unit:M12',
    );
    expect(notes?.map((e) => e.text)).toEqual(texts);
  });

  it('survives a lost response: the retry is deduplicated by the board', async () => {
    await store.enqueue(noteOp(CHEST, 'only once'));
    // The board applies the batch, then the connection drops before the reply arrives.
    const lossy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      await board.fetch(input, init);
      throw new TypeError('network connection was lost');
    });
    expect(await syncNow({ store, fetch: lossy })).toMatchObject({ kind: 'failed' });
    expect(await store.pendingCount()).toBe(1);

    expect(await syncNow({ store, fetch: board.fetch })).toEqual({ kind: 'synced', sent: 1 });
    const matches = board.state.incidents[CHEST]?.timeline.filter((e) => e.text === 'only once');
    expect(matches).toHaveLength(1);
    expect(board.entries.filter((e) => e.type === 'incident.note' && e.actor === 'unit:M12')).toHaveLength(1);
  });

  it('pages through a large outbox in batches', async () => {
    const total = BATCH_SIZE * 2 + 7;
    for (let i = 0; i < total; i++) await store.enqueue(noteOp(CHEST, `n${i}`));
    const spy = vi.fn(board.fetch);
    expect(await syncNow({ store, fetch: spy })).toEqual({ kind: 'synced', sent: total });
    expect(spy).toHaveBeenCalledTimes(3);
    expect(await store.pendingCount()).toBe(0);
  });

  it('does not touch the network in a simulated dead zone', async () => {
    await store.setDeadZone(true);
    await store.enqueue(noteOp(CHEST, 'queued'));
    const spy = vi.fn(board.fetch);
    expect(await syncNow({ store, fetch: spy })).toEqual({ kind: 'skipped', reason: 'dead-zone' });
    expect(spy).not.toHaveBeenCalled();
    expect(await store.pendingCount()).toBe(1);
  });

  it('treats a server error like no signal', async () => {
    await store.enqueue(noteOp(CHEST, 'queued'));
    const failing = vi.fn(async () => new Response('boom', { status: 503 }));
    expect(await syncNow({ store, fetch: failing })).toEqual({ kind: 'failed', error: 'HTTP 503' });
    expect(await store.pendingCount()).toBe(1);
  });

  it('turns rejections into notices and removes them from the outbox', async () => {
    await store.enqueue(noteOp('gone', 'for a call that does not exist'));
    await syncNow({ store, fetch: board.fetch });
    expect(await store.pendingCount()).toBe(0);
    const notices = await store.getNotices();
    expect(notices[0]?.text).toMatch(/Note was not accepted: the call no longer exists/);
    await store.dismissNotice(notices[0]?.id ?? '');
    expect(await store.getNotices()).toEqual([]);
  });

  it('pulls a reassignment made by dispatch while the outbox is empty', async () => {
    board.dispatch(assign('M12', MVC));
    await syncNow({ store, fetch: board.fetch });
    expect((await currentView()).incident?.id).toBe(MVC);
  });

  it('refuses to sign off while ops are queued', async () => {
    await store.enqueue(noteOp(CHEST, 'queued'));
    expect(await store.signOff()).toBe(false);
    expect(await store.getConfig()).not.toBeNull();
    await syncNow({ store, fetch: board.fetch });
    expect(await store.signOff()).toBe(true);
    expect(await store.getConfig()).toBeNull();
  });
});

describe('snapshots pushed over the live socket', () => {
  it('takes a pushed assignment when nothing is queued', async () => {
    board.dispatch(assign('M12', MVC));
    expect(await store.receiveSnapshot(board.snapshot('M12'))).toBe('applied');
    expect((await currentView()).incident?.id).toBe(MVC);
  });

  it('holds a push back while ops are queued, so an op is never counted twice', async () => {
    await store.enqueue(noteOp(CHEST, 'in flight'));
    // The board applied the batch and pushed, but the sync reply has not arrived yet.
    board.send('unit:M12', ...(await store.pending()));
    const before = await store.getSnapshot();
    expect(await store.receiveSnapshot(board.snapshot('M12'))).toBe('pending');
    expect(await store.getSnapshot()).toEqual(before);
    const notes = (await currentView()).timeline.filter((e) => e.text === 'in flight');
    expect(notes).toHaveLength(1);
  });

  it('ignores a push older than what it has, and one for another unit or board', async () => {
    const old = board.snapshot('M12');
    board.dispatch(assign('M12', MVC));
    await syncNow({ store, fetch: board.fetch });
    expect(await store.receiveSnapshot(old)).toBe('stale');
    expect((await currentView()).incident?.id).toBe(MVC);
    expect(await store.receiveSnapshot(board.snapshot('M15'))).toBe('other');
    expect(await store.receiveSnapshot({ ...board.snapshot('M12'), board: 'elsewhere' })).toBe('other');
    expect((await store.getSnapshot())?.unit.id).toBe('M12');
  });
});

describe('sync errors', () => {
  it('reports the board error code when there is one', async () => {
    await store.enqueue(noteOp(CHEST, 'queued'));
    const full = vi.fn(async () => Response.json({ error: 'board_full' }, { status: 409 }));
    expect(await syncNow({ store, fetch: full })).toEqual({ kind: 'failed', error: 'board_full' });
    expect(await store.pendingCount()).toBe(1);
  });
});
