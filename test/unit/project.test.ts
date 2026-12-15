import { describe, expect, it } from 'vitest';
import { statusOp } from '../../src/client/sync/actions';
import { project } from '../../src/client/sync/project';
import { MemoryBoard } from './helpers/memory-board';
import { assign, CHEST, MVC, note, resolve, status } from './helpers/ops';

describe('optimistic projection', () => {
  it('shows queued status changes on top of the snapshot', () => {
    const board = new MemoryBoard();
    const view = project(board.snapshot('M12'), [
      status('M12', 'ENR', 'DISP', CHEST),
      status('M12', 'ONS', 'ENR', CHEST),
    ]);
    expect(view.unit.status).toBe('ONS');
    expect(view.pending).toBe(2);
    expect(view.timeline.filter((e) => e.pending).map((e) => e.text)).toEqual([
      'Medic 12 En route',
      'Medic 12 On scene',
    ]);
  });

  it('drops the incident locally when the unit clears itself', () => {
    const board = new MemoryBoard();
    const view = project(board.snapshot('M12'), [status('M12', 'AVL', 'DISP', CHEST)]);
    expect(view.unit).toMatchObject({ status: 'AVL', incidentId: null });
    expect(view.incident).toBeNull();
  });

  it('shows queued notes as pending entries', () => {
    const board = new MemoryBoard();
    const view = project(board.snapshot('M12'), [note(CHEST, 'Pt contact')]);
    expect(view.timeline.at(-1)).toMatchObject({ text: 'Pt contact', pending: true });
  });

  it('ignores queued reports for a call the snapshot says the unit is no longer on', () => {
    const board = new MemoryBoard();
    board.dispatch(assign('M12', MVC));
    const view = project(board.snapshot('M12'), [status('M12', 'ONS', 'DISP', CHEST), note(CHEST, 'x')]);
    expect(view.unit).toMatchObject({ status: 'DISP', incidentId: MVC });
    expect(view.timeline.some((e) => e.pending)).toBe(false);
    expect(view.pending).toBe(2);
  });

  it('does not predict a status the server will hold in an open conflict', () => {
    const board = new MemoryBoard();
    board.dispatch(status('M12', 'ONS', 'DISP', CHEST));
    board.send('unit:M12', status('M12', 'ENR', 'DISP', CHEST));
    const snap = board.snapshot('M12');
    expect(snap.conflicts).toHaveLength(1);
    const view = project(snap, [status('M12', 'TRN', 'ENR', CHEST)]);
    expect(view.unit.status).toBe('ONS');
  });

  it('hides a conflict once a resolution is queued and predicts the chosen value', () => {
    const board = new MemoryBoard();
    board.dispatch(status('M12', 'ONS', 'DISP', CHEST));
    const [r] = board.send('unit:M12', status('M12', 'TRN', 'DISP', CHEST));
    const view = project(board.snapshot('M12'), [resolve(r?.conflictId ?? '', 'unit')]);
    expect(view.conflicts).toEqual([]);
    expect(view.unit.status).toBe('TRN');
  });

  it('statusOp captures what the crew was looking at', () => {
    const board = new MemoryBoard();
    const view = project(board.snapshot('M12'), [status('M12', 'ENR', 'DISP', CHEST)]);
    const op = statusOp(view, 'ONS', '2026-06-01T12:00:00.000Z');
    expect(op).toMatchObject({
      unitId: 'M12',
      status: 'ONS',
      fromStatus: 'ENR',
      incidentId: CHEST,
      baseSeq: board.state.seq,
    });
  });
});
