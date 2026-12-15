import { describe, expect, it } from 'vitest';
import { replay } from '../../src/shared/engine';
import { demoRoster } from '../../src/shared/seed';
import { MemoryBoard, SEED_TIME } from './helpers/memory-board';
import { assign, CHEST, close, create, MVC, note, resolve, SEED_HEAD, status } from './helpers/ops';

const M12 = 'unit:M12' as const;

describe('idempotency (R1)', () => {
  it('returns the stored result for a repeated op id and changes nothing', () => {
    const board = new MemoryBoard();
    const op = status('M12', 'ENR', 'DISP', CHEST);
    const [first] = board.send(M12, op);
    const before = structuredClone(board.state);
    const [second] = board.send(M12, op);

    expect(first).toMatchObject({ outcome: 'applied', seq: SEED_HEAD + 1 });
    expect(second).toEqual({ ...first, duplicate: true });
    expect(board.state).toEqual(before);
    expect(board.entries.filter((e) => e.opId === op.opId)).toHaveLength(1);
  });

  it('dedupes within a single batch too', () => {
    const board = new MemoryBoard();
    const op = note(CHEST, 'Patient contact');
    const results = board.send(M12, op, op);
    expect(results.map((r) => r.duplicate ?? false)).toEqual([false, true]);
    expect(board.state.incidents[CHEST]?.timeline.filter((e) => e.text === 'Patient contact')).toHaveLength(
      1,
    );
  });

  it('logs invalid ops as rejected so the audit trail is complete', () => {
    const board = new MemoryBoard();
    const [result] = board.send(M12, { opId: 'bad-1', at: SEED_TIME, type: 'unit.status', unitId: 'M12' });
    expect(result).toMatchObject({ outcome: 'rejected', reason: 'invalid_status' });
    expect(board.entries.at(-1)).toMatchObject({ opId: 'bad-1', outcome: 'rejected' });
  });
});

describe('unit status, no concurrent change', () => {
  it('applies in order and records each step on the incident', () => {
    const board = new MemoryBoard();
    const results = board.send(
      M12,
      status('M12', 'ENR', 'DISP', CHEST),
      status('M12', 'ONS', 'ENR', CHEST),
      status('M12', 'TRN', 'ONS', CHEST),
    );
    expect(results.map((r) => r.outcome)).toEqual(['applied', 'applied', 'applied']);
    expect(board.state.units.M12?.status).toBe('TRN');
    const texts = board.state.incidents[CHEST]?.timeline.map((e) => e.text) ?? [];
    expect(texts).toEqual(
      expect.arrayContaining(['Medic 12 En route', 'Medic 12 On scene', 'Medic 12 Transporting']),
    );
  });

  it('AVL clears the unit from its incident', () => {
    const board = new MemoryBoard();
    board.send(M12, status('M12', 'AVL', 'DISP', CHEST));
    expect(board.state.units.M12).toMatchObject({ status: 'AVL', incidentId: null });
    expect(board.state.incidents[CHEST]?.unitIds).not.toContain('M12');
  });

  it('does not bump foreignSeq for the unit’s own changes', () => {
    const board = new MemoryBoard();
    board.send(M12, status('M12', 'ENR', 'DISP', CHEST));
    expect(board.state.units.M12?.foreignSeq).toBe(3);
  });
});

describe('authorisation and validation', () => {
  it('a unit cannot send dispatch-only ops', () => {
    const board = new MemoryBoard();
    const [result] = board.send(M12, assign('M12', MVC));
    expect(result).toMatchObject({ outcome: 'rejected', reason: 'forbidden' });
  });

  it('a unit cannot change another unit', () => {
    const board = new MemoryBoard();
    const [result] = board.send(M12, status('E7', 'ENR', 'DISP', CHEST));
    expect(result).toMatchObject({ outcome: 'rejected', reason: 'forbidden' });
  });

  it('a unit cannot set DISP itself', () => {
    const board = new MemoryBoard();
    const [result] = board.send(M12, status('M12', 'DISP', 'DISP', CHEST));
    expect(result).toMatchObject({ outcome: 'rejected', reason: 'status_not_allowed' });
  });

  it('incident statuses need an assignment', () => {
    const board = new MemoryBoard();
    const [result] = board.send('unit:L3', status('L3', 'ENR', 'AVL', null));
    expect(result).toMatchObject({ outcome: 'rejected', reason: 'no_assignment' });
  });

  it('rejects a claim on an incident the unit was never on (R3, no foreign change)', () => {
    const board = new MemoryBoard();
    const [result] = board.send(M12, status('M12', 'ONS', 'DISP', MVC));
    expect(result).toMatchObject({ outcome: 'rejected', reason: 'not_assigned' });
  });
});

describe('notes (R2)', () => {
  it('appends a note and attributes it to the unit', () => {
    const board = new MemoryBoard();
    const [result] = board.send(M12, note(CHEST, 'Patient contact'));
    expect(result?.outcome).toBe('applied');
    expect(board.state.incidents[CHEST]?.timeline.at(-1)).toMatchObject({
      kind: 'note',
      text: 'Patient contact',
      unitId: 'M12',
      actor: M12,
    });
  });

  it('accepts a late note on a closed incident and marks it late', () => {
    const board = new MemoryBoard();
    board.dispatch(close(CHEST));
    const [result] = board.send(M12, note(CHEST, 'Written in the dead zone'));
    expect(result?.outcome).toBe('applied');
    expect(board.state.incidents[CHEST]?.timeline.at(-1)).toMatchObject({ late: true });
  });

  it('rejects a note for an unknown incident', () => {
    const board = new MemoryBoard();
    const [result] = board.send(M12, note('nope', 'x'));
    expect(result).toMatchObject({ outcome: 'rejected', reason: 'unknown_incident' });
  });
});

describe('reassigned while offline (R3)', () => {
  function reassignedScenario() {
    const board = new MemoryBoard();
    // Dispatch moves M12 to the crash while M12 is in a dead zone…
    board.dispatch(assign('M12', MVC));
    // …and M12, still looking at the chest pain call, catches up afterwards.
    const offline = [
      status('M12', 'ENR', 'DISP', CHEST),
      status('M12', 'ONS', 'ENR', CHEST),
      note(CHEST, 'Pt contact, 2nd floor'),
    ];
    const results = board.send(M12, ...offline);
    return { board, results, offline };
  }

  it('keeps the dispatcher’s assignment and holds the stale reports as one conflict', () => {
    const { board, results } = reassignedScenario();
    expect(results.map((r) => r.outcome)).toEqual(['conflict', 'conflict', 'applied']);
    expect(results[0]?.conflictId).toBe(results[1]?.conflictId);
    expect(board.state.units.M12).toMatchObject({ status: 'DISP', incidentId: MVC });

    const conflict = board.state.conflicts[results[0]?.conflictId ?? ''];
    expect(conflict).toMatchObject({
      kind: 'reassigned',
      incidentId: CHEST,
      board: { status: 'DISP', incidentId: MVC },
      claim: { status: 'ONS' },
      resolution: null,
    });
    expect(conflict?.claim.opIds).toHaveLength(2);
  });

  it('records the late reports and the note on the old incident', () => {
    const { board } = reassignedScenario();
    const timeline = board.state.incidents[CHEST]?.timeline ?? [];
    expect(timeline.filter((e) => e.kind === 'late-status')).toHaveLength(2);
    expect(timeline.find((e) => e.kind === 'note' && e.text === 'Pt contact, 2nd floor')).toMatchObject({
      late: true,
    });
  });

  it('shows the conflict in the unit snapshot with labels for both incidents', () => {
    const { board } = reassignedScenario();
    const snap = board.snapshot('M12');
    expect(snap.conflicts).toHaveLength(1);
    expect(Object.keys(snap.refs).sort()).toEqual([CHEST, MVC].sort());
  });

  it('can only be acknowledged, and only once', () => {
    const { board, results } = reassignedScenario();
    const id = results[0]?.conflictId ?? '';
    expect(board.send(M12, resolve(id, 'unit'))[0]).toMatchObject({ reason: 'invalid_choice' });
    expect(board.send(M12, resolve(id, 'ack'))[0]?.outcome).toBe('applied');
    expect(board.dispatch(resolve(id, 'ack'))[0]).toMatchObject({
      outcome: 'rejected',
      reason: 'already_resolved',
    });
    expect(board.snapshot('M12').conflicts).toEqual([]);
  });

  it('treats a closed incident the same way', () => {
    const board = new MemoryBoard();
    board.dispatch(close(CHEST));
    const [result] = board.send(M12, status('M12', 'ONS', 'DISP', CHEST));
    expect(result).toMatchObject({ outcome: 'conflict', reason: 'reassigned' });
    expect(board.state.units.M12).toMatchObject({ status: 'AVL', incidentId: null });
  });

  it('another unit cannot resolve M12’s conflict', () => {
    const { board, results } = reassignedScenario();
    const [r] = board.send('unit:E7', resolve(results[0]?.conflictId ?? '', 'ack'));
    expect(r).toMatchObject({ outcome: 'rejected', reason: 'forbidden' });
  });
});

describe('status disagreement on the same incident (R4, R5)', () => {
  it('does not raise a conflict when dispatch relayed the same progress', () => {
    const board = new MemoryBoard();
    // M12 radios "en route"; dispatch keys it in while the MDT is offline.
    board.dispatch(status('M12', 'ENR', 'DISP', CHEST));
    const results = board.send(M12, status('M12', 'ENR', 'DISP', CHEST), status('M12', 'ONS', 'ENR', CHEST));
    expect(results.map((r) => r.outcome)).toEqual(['applied', 'applied']);
    expect(board.state.units.M12?.status).toBe('ONS');
    expect(Object.keys(board.state.conflicts)).toHaveLength(0);
  });

  function divergedScenario() {
    const board = new MemoryBoard();
    board.dispatch(status('M12', 'ONS', 'DISP', CHEST));
    const results = board.send(M12, status('M12', 'ENR', 'DISP', CHEST), status('M12', 'TRN', 'ENR', CHEST));
    return { board, results, id: results[0]?.conflictId ?? '' };
  }

  it('holds the unit’s reports when the board diverged, keeping the board value', () => {
    const { board, results } = divergedScenario();
    expect(results.map((r) => [r.outcome, r.reason])).toEqual([
      ['conflict', 'status_diverged'],
      ['conflict', 'conflict_open'],
    ]);
    expect(board.state.units.M12?.status).toBe('ONS');
    const conflict = Object.values(board.state.conflicts)[0];
    expect(conflict).toMatchObject({ kind: 'status', board: { status: 'ONS' }, claim: { status: 'TRN' } });
  });

  it('resolving for the unit applies its latest claim without making its later reports stale', () => {
    const { board, id } = divergedScenario();
    expect(board.send(M12, resolve(id, 'unit'))[0]?.outcome).toBe('applied');
    expect(board.state.units.M12?.status).toBe('TRN');
    // The MDT has not seen the resolution yet; its next report still applies.
    expect(board.send(M12, status('M12', 'HOS', 'TRN', CHEST))[0]?.outcome).toBe('applied');
  });

  it('resolving for the board keeps the board value', () => {
    const { board, id } = divergedScenario();
    board.dispatch(resolve(id, 'board'));
    expect(board.state.units.M12?.status).toBe('ONS');
    expect(board.state.conflicts[id]?.resolution).toMatchObject({ choice: 'board', by: 'dispatch' });
  });

  it('is superseded when the unit leaves the incident (R6)', () => {
    const { board, id } = divergedScenario();
    board.dispatch(assign('M12', MVC));
    expect(board.state.conflicts[id]?.resolution).toMatchObject({ choice: 'superseded' });
    expect(board.send(M12, resolve(id, 'unit'))[0]).toMatchObject({ reason: 'already_resolved' });
  });
});

describe('dispatch ops', () => {
  it('create, assign, close', () => {
    const board = new MemoryBoard();
    board.dispatch(create('inc-x'), assign('L3', 'inc-x'));
    expect(board.state.incidents['inc-x']).toMatchObject({ number: 'INC-0003', unitIds: ['L3'] });
    expect(board.state.units.L3).toMatchObject({ status: 'DISP', incidentId: 'inc-x' });
    board.dispatch(close('inc-x'));
    expect(board.state.units.L3).toMatchObject({ status: 'AVL', incidentId: null });
    expect(board.dispatch(assign('L3', 'inc-x'))[0]).toMatchObject({ reason: 'incident_closed' });
  });

  it('rejects a duplicate incident id', () => {
    const board = new MemoryBoard();
    expect(board.dispatch(create(CHEST))[0]).toMatchObject({ reason: 'incident_exists' });
  });

  it('moving a unit records it on both incidents', () => {
    const board = new MemoryBoard();
    board.dispatch(assign('M12', MVC));
    expect(board.state.incidents[CHEST]?.unitIds).not.toContain('M12');
    expect(board.state.incidents[MVC]?.unitIds).toContain('M12');
    expect(board.state.incidents[CHEST]?.timeline.at(-1)?.text).toBe('Medic 12 reassigned');
  });
});

describe('the log is the source of truth', () => {
  it('replaying the log onto the roster reproduces the projection', () => {
    const board = new MemoryBoard();
    board.dispatch(assign('M12', MVC), create('inc-y'), assign('L3', 'inc-y'));
    board.send(M12, status('M12', 'ONS', 'DISP', CHEST), note(CHEST, 'late'));
    board.send('unit:L3', status('L3', 'ENR', 'DISP', 'inc-y', 100), { opId: 'junk', at: 'x' });
    board.dispatch(close('inc-y'));
    expect(replay(demoRoster(SEED_TIME), board.entries)).toEqual(board.state);
  });
});
