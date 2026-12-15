/**
 * The board's rules, as a pure state machine. The Durable Object persists
 * what this produces; the property tests run it in memory against simulated
 * devices. No I/O and no clock: callers pass `now`.
 */
import {
  type Actor,
  type BoardView,
  type Conflict,
  type ConflictKind,
  type ConflictResolveOp,
  FIELD_STATUSES,
  INCIDENT_STATUSES,
  type Incident,
  type IncidentCloseOp,
  type IncidentCreateOp,
  type IncidentNoteOp,
  type LogEntry,
  type Op,
  type OpResult,
  STATUS_LABELS,
  type TimelineEntry,
  UNIT_OP_TYPES,
  type Unit,
  type UnitAssignOp,
  type UnitSnapshot,
  type UnitStatus,
  type UnitStatusOp,
  unitActor,
} from './protocol';
import { parseOp } from './validate';

export interface BoardState {
  seq: number;
  nextIncidentNumber: number;
  units: Record<string, Unit>;
  incidents: Record<string, Incident>;
  conflicts: Record<string, Conflict>;
}

/** Where processed ops are recorded. SQL in the Durable Object, an array in tests. */
export interface OpLog {
  find(opId: string): OpResult | undefined;
  append(entry: LogEntry): void;
}

type Verdict = Pick<OpResult, 'outcome' | 'reason' | 'conflictId'>;

const applied = (): Verdict => ({ outcome: 'applied' });
const rejected = (reason: string): Verdict => ({ outcome: 'rejected', reason });

export function emptyBoard(): BoardState {
  return { seq: 0, nextIncidentNumber: 1, units: {}, incidents: {}, conflicts: {} };
}

/**
 * Processes a batch in order. Each op is deduplicated by opId, then applied
 * or rejected; every non-duplicate op gets a new seq and a log entry,
 * including rejected ones, so the log is a complete audit trail.
 */
export function submit(
  state: BoardState,
  log: OpLog,
  actor: Actor,
  rawOps: readonly unknown[],
  now: string,
): OpResult[] {
  const results: OpResult[] = [];
  for (const raw of rawOps) {
    const parsed = parseOp(raw);
    const opId = parsed.ok ? parsed.op.opId : parsed.opId;
    if (opId === null) {
      // Without an id we cannot dedupe or log it; the caller validates
      // envelopes up front, so this only guards direct engine use.
      continue;
    }
    const previous = log.find(opId);
    if (previous) {
      results.push({ ...previous, duplicate: true });
      continue;
    }
    const seq = ++state.seq;
    const verdict = parsed.ok ? applyOp(state, actor, parsed.op, seq, now) : rejected(parsed.reason);
    const result: OpResult = { opId, seq, ...verdict };
    log.append({
      seq,
      opId,
      actor,
      type: parsed.ok ? parsed.op.type : rawType(raw),
      op: raw,
      outcome: verdict.outcome,
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      ...(verdict.conflictId ? { conflictId: verdict.conflictId } : {}),
      serverAt: now,
    });
    results.push(result);
  }
  return results;
}

function rawType(raw: unknown): string {
  const type = (raw as { type?: unknown }).type;
  return typeof type === 'string' ? type.slice(0, 32) : 'unknown';
}

function applyOp(state: BoardState, actor: Actor, op: Op, seq: number, now: string): Verdict {
  const fromUnit = actor.startsWith('unit:');
  if (fromUnit && !UNIT_OP_TYPES.includes(op.type)) return rejected('forbidden');

  switch (op.type) {
    case 'unit.status':
      if (fromUnit && actor !== unitActor(op.unitId)) return rejected('forbidden');
      return fromUnit ? unitReportsStatus(state, op, seq, now) : boardSetsStatus(state, actor, op, seq, now);
    case 'incident.note':
      return addNote(state, actor, op, seq, now);
    case 'conflict.resolve':
      return resolveConflict(state, actor, op, seq, now);
    case 'incident.create':
      return createIncident(state, actor, op, seq, now);
    case 'unit.assign':
      return assignUnit(state, actor, op, seq, now);
    case 'incident.close':
      return closeIncident(state, actor, op, seq, now);
  }
}

/**
 * A status change sent by the unit itself, possibly long after it happened.
 * See "Conflict rules" in docs/sync-protocol.md for the reasoning.
 */
function unitReportsStatus(state: BoardState, op: UnitStatusOp, seq: number, now: string): Verdict {
  const unit = state.units[op.unitId];
  if (!unit) return rejected('unknown_unit');
  if (!(FIELD_STATUSES as readonly string[]).includes(op.status)) return rejected('status_not_allowed');
  const actor = unitActor(unit.id);

  // R3: the unit acted on an incident it is no longer on.
  if (op.incidentId !== unit.incidentId) {
    if (unit.foreignSeq <= op.baseSeq) return rejected('not_assigned');
    const conflict = openConflict(state, 'reassigned', unit, op, seq);
    const old = op.incidentId ? state.incidents[op.incidentId] : undefined;
    if (old) {
      addEntry(old, {
        seq,
        at: now,
        deviceAt: op.at,
        actor,
        kind: 'late-status',
        unitId: unit.id,
        text: `${unit.callsign} reported ${STATUS_LABELS[op.status]} after being reassigned; not applied`,
        late: true,
      });
    }
    return { outcome: 'conflict', reason: 'reassigned', conflictId: conflict.id };
  }

  if (INCIDENT_STATUSES.includes(op.status) && unit.incidentId === null) {
    return rejected('no_assignment');
  }

  // R5: while a conflict on this incident is open, later reports join it.
  const existing = findOpenConflict(state, unit.id, op.incidentId);
  if (existing) {
    existing.claim = { status: op.status, deviceAt: op.at, opIds: [...existing.claim.opIds, op.opId] };
    return { outcome: 'conflict', reason: 'conflict_open', conflictId: existing.id };
  }

  // R4: three-way check. Only a board value that differs from both what the
  // unit was looking at and what it now claims is a real disagreement.
  if (unit.status !== op.fromStatus && unit.status !== op.status) {
    const conflict = openConflict(state, 'status', unit, op, seq);
    if (unit.incidentId) {
      const incident = state.incidents[unit.incidentId];
      if (incident) {
        addEntry(incident, {
          seq,
          at: now,
          deviceAt: op.at,
          actor,
          kind: 'conflict',
          unitId: unit.id,
          text: `${unit.callsign} reported ${STATUS_LABELS[op.status]} but the board has ${STATUS_LABELS[unit.status]}; held for review`,
        });
      }
    }
    return { outcome: 'conflict', reason: 'status_diverged', conflictId: conflict.id };
  }

  if (unit.status === op.status) return applied();
  setStatus(state, unit, op.status, actor, seq, now, op.at);
  return applied();
}

/** Dispatch is the authority for the board and is online by definition, so its changes always apply. */
function boardSetsStatus(
  state: BoardState,
  actor: Actor,
  op: UnitStatusOp,
  seq: number,
  now: string,
): Verdict {
  const unit = state.units[op.unitId];
  if (!unit) return rejected('unknown_unit');
  if (INCIDENT_STATUSES.includes(op.status) && unit.incidentId === null) {
    return rejected('no_assignment');
  }
  if (unit.status === op.status) return applied();
  setStatus(state, unit, op.status, actor, seq, now, op.at);
  return applied();
}

function addNote(state: BoardState, actor: Actor, op: IncidentNoteOp, seq: number, now: string): Verdict {
  const incident = state.incidents[op.incidentId];
  if (!incident) return rejected('unknown_incident');
  const unitId = actor.startsWith('unit:') ? actor.slice(5) : undefined;
  const unit = unitId ? state.units[unitId] : undefined;
  // R2: notes are append-only facts and never conflict, even when late.
  const late = incident.closedAt !== null || (unit !== undefined && unit.incidentId !== incident.id);
  addEntry(incident, {
    seq,
    at: now,
    deviceAt: op.at,
    actor,
    kind: 'note',
    text: op.text,
    ...(unit ? { unitId: unit.id } : {}),
    ...(late ? { late: true } : {}),
  });
  return applied();
}

function resolveConflict(
  state: BoardState,
  actor: Actor,
  op: ConflictResolveOp,
  seq: number,
  now: string,
): Verdict {
  const conflict = state.conflicts[op.conflictId];
  if (!conflict) return rejected('unknown_conflict');
  if (actor.startsWith('unit:') && actor !== unitActor(conflict.unitId)) return rejected('forbidden');
  // R7: first resolution wins.
  if (conflict.resolution) return rejected('already_resolved');
  const unit = state.units[conflict.unitId];
  if (!unit) return rejected('unknown_unit');

  if (conflict.kind === 'reassigned') {
    if (op.choice !== 'ack') return rejected('invalid_choice');
  } else {
    if (op.choice !== 'board' && op.choice !== 'unit') return rejected('invalid_choice');
    if (op.choice === 'unit') {
      if (unit.incidentId !== conflict.incidentId) return rejected('assignment_changed');
      if (INCIDENT_STATUSES.includes(conflict.claim.status) && unit.incidentId === null) {
        return rejected('no_assignment');
      }
      // Credited to the unit: it is the unit's own report being accepted, so
      // it must not make the unit's other in-flight reports look stale.
      if (unit.status !== conflict.claim.status) {
        setStatus(state, unit, conflict.claim.status, unitActor(unit.id), seq, now, conflict.claim.deviceAt);
      }
    }
  }

  conflict.resolution = { choice: op.choice, by: actor, seq };
  const incident = conflict.incidentId ? state.incidents[conflict.incidentId] : undefined;
  if (incident) {
    const what =
      op.choice === 'ack'
        ? 'acknowledged'
        : op.choice === 'unit'
          ? `resolved: kept ${unit.callsign}'s ${STATUS_LABELS[conflict.claim.status]}`
          : `resolved: kept the board's ${STATUS_LABELS[conflict.board.status]}`;
    addEntry(incident, { seq, at: now, actor, kind: 'resolved', unitId: unit.id, text: `Conflict ${what}` });
  }
  return applied();
}

function createIncident(
  state: BoardState,
  actor: Actor,
  op: IncidentCreateOp,
  seq: number,
  now: string,
): Verdict {
  if (state.incidents[op.incidentId]) return rejected('incident_exists');
  const number = `INC-${String(state.nextIncidentNumber++).padStart(4, '0')}`;
  state.incidents[op.incidentId] = {
    id: op.incidentId,
    number,
    nature: op.nature,
    address: op.address,
    priority: op.priority,
    createdAt: now,
    closedAt: null,
    unitIds: [],
    timeline: [{ seq, at: now, actor, kind: 'created', text: `${op.nature} at ${op.address}` }],
  };
  return applied();
}

function assignUnit(state: BoardState, actor: Actor, op: UnitAssignOp, seq: number, now: string): Verdict {
  const unit = state.units[op.unitId];
  if (!unit) return rejected('unknown_unit');
  if (op.incidentId !== null) {
    const incident = state.incidents[op.incidentId];
    if (!incident) return rejected('unknown_incident');
    if (incident.closedAt !== null) return rejected('incident_closed');
  }
  if (unit.incidentId === op.incidentId) return applied();

  if (unit.incidentId !== null) detach(state, unit, actor, seq, now, 'reassigned');
  if (op.incidentId === null) {
    setStatus(state, unit, 'AVL', actor, seq, now, op.at);
    return applied();
  }
  const incident = state.incidents[op.incidentId] as Incident;
  unit.incidentId = incident.id;
  incident.unitIds.push(unit.id);
  addEntry(incident, {
    seq,
    at: now,
    actor,
    kind: 'assigned',
    unitId: unit.id,
    text: `${unit.callsign} assigned`,
  });
  // The "assigned" entry already says it; no separate "Dispatched" status line.
  unit.status = 'DISP';
  unit.statusAt = now;
  touch(unit, actor, seq);
  return applied();
}

function closeIncident(
  state: BoardState,
  actor: Actor,
  op: IncidentCloseOp,
  seq: number,
  now: string,
): Verdict {
  const incident = state.incidents[op.incidentId];
  if (!incident) return rejected('unknown_incident');
  if (incident.closedAt !== null) return applied();
  for (const unitId of [...incident.unitIds]) {
    const unit = state.units[unitId];
    if (unit) setStatus(state, unit, 'AVL', actor, seq, now, op.at);
  }
  incident.closedAt = now;
  addEntry(incident, { seq, at: now, actor, kind: 'closed', text: 'Incident closed' });
  return applied();
}

/** Applies a status, clearing the unit from its incident on AVL or OOS. */
function setStatus(
  state: BoardState,
  unit: Unit,
  status: UnitStatus,
  actor: Actor,
  seq: number,
  now: string,
  deviceAt: string,
): void {
  const incident = unit.incidentId ? state.incidents[unit.incidentId] : undefined;
  unit.status = status;
  unit.statusAt = now;
  touch(unit, actor, seq);
  if (incident) {
    addEntry(incident, {
      seq,
      at: now,
      ...(actor.startsWith('unit:') ? { deviceAt } : {}),
      actor,
      kind: 'status',
      unitId: unit.id,
      text: `${unit.callsign} ${STATUS_LABELS[status]}`,
    });
    if (status === 'AVL' || status === 'OOS') detach(state, unit, actor, seq, now, 'cleared');
  }
}

function detach(state: BoardState, unit: Unit, actor: Actor, seq: number, now: string, why: string): void {
  const incident = unit.incidentId ? state.incidents[unit.incidentId] : undefined;
  if (incident) {
    incident.unitIds = incident.unitIds.filter((id) => id !== unit.id);
    addEntry(incident, {
      seq,
      at: now,
      actor,
      kind: 'cleared',
      unitId: unit.id,
      text: `${unit.callsign} ${why}`,
    });
  }
  // R6: a held status disagreement is moot once the unit leaves the incident.
  for (const conflict of Object.values(state.conflicts)) {
    if (
      conflict.resolution === null &&
      conflict.kind === 'status' &&
      conflict.unitId === unit.id &&
      conflict.incidentId === unit.incidentId
    ) {
      conflict.resolution = { choice: 'superseded', by: actor, seq };
    }
  }
  unit.incidentId = null;
  touch(unit, actor, seq);
}

function touch(unit: Unit, actor: Actor, seq: number): void {
  unit.seq = seq;
  if (actor !== unitActor(unit.id)) unit.foreignSeq = seq;
}

function openConflict(
  state: BoardState,
  kind: ConflictKind,
  unit: Unit,
  op: UnitStatusOp,
  seq: number,
): Conflict {
  const existing = findOpenConflict(state, unit.id, op.incidentId);
  if (existing) {
    existing.claim = { status: op.status, deviceAt: op.at, opIds: [...existing.claim.opIds, op.opId] };
    return existing;
  }
  const conflict: Conflict = {
    id: `c-${op.opId}`.slice(0, 64),
    kind,
    unitId: unit.id,
    incidentId: op.incidentId,
    openedSeq: seq,
    board: { status: unit.status, incidentId: unit.incidentId },
    claim: { status: op.status, deviceAt: op.at, opIds: [op.opId] },
    resolution: null,
  };
  state.conflicts[conflict.id] = conflict;
  return conflict;
}

function findOpenConflict(
  state: BoardState,
  unitId: string,
  incidentId: string | null,
): Conflict | undefined {
  return Object.values(state.conflicts).find(
    (c) => c.resolution === null && c.unitId === unitId && c.incidentId === incidentId,
  );
}

function addEntry(incident: Incident, entry: TimelineEntry): void {
  incident.timeline.push(entry);
}

export function addUnit(state: BoardState, unit: Pick<Unit, 'id' | 'callsign' | 'kind'>, now: string): void {
  state.units[unit.id] = {
    ...unit,
    status: 'AVL',
    incidentId: null,
    statusAt: now,
    seq: 0,
    foreignSeq: 0,
  };
}

export function unitSnapshot(state: BoardState, board: string, unitId: string): UnitSnapshot | null {
  const unit = state.units[unitId];
  if (!unit) return null;
  const incident = unit.incidentId ? (state.incidents[unit.incidentId] ?? null) : null;
  const conflicts = Object.values(state.conflicts).filter(
    (c) => c.unitId === unitId && c.resolution === null,
  );
  const refs: UnitSnapshot['refs'] = {};
  for (const c of conflicts) {
    for (const id of [c.incidentId, c.board.incidentId]) {
      const ref = id ? state.incidents[id] : undefined;
      if (ref) refs[ref.id] = { id: ref.id, number: ref.number, nature: ref.nature, address: ref.address };
    }
  }
  return {
    board,
    head: state.seq,
    unit,
    incident,
    conflicts,
    refs,
    partners: incident
      ? incident.unitIds
          .filter((id) => id !== unitId)
          .map((id) => state.units[id])
          .filter((u): u is Unit => u !== undefined)
          .map(({ id, callsign, status }) => ({ id, callsign, status }))
      : [],
  };
}

/** Open incidents plus those closed within the last `recentClosed` closings. */
export function boardView(state: BoardState, board: string, recentClosed = 5): BoardView {
  const incidents = Object.values(state.incidents);
  const open = incidents.filter((i) => i.closedAt === null);
  const closed = incidents
    .filter((i) => i.closedAt !== null)
    .sort((a, b) => (b.closedAt as string).localeCompare(a.closedAt as string))
    .slice(0, recentClosed);
  return {
    board,
    head: state.seq,
    units: Object.values(state.units).sort((a, b) => a.callsign.localeCompare(b.callsign)),
    incidents: [...open, ...closed],
    conflicts: Object.values(state.conflicts).filter((c) => c.resolution === null),
  };
}

/** Rebuilds a board by replaying its log. Used to prove the projection is derivable. */
export function replay(seed: BoardState, entries: readonly LogEntry[]): BoardState {
  const state = structuredClone(seed);
  const memo = new Map<string, OpResult>();
  const log: OpLog = {
    find: (id) => memo.get(id),
    append: (e) => memo.set(e.opId, { opId: e.opId, seq: e.seq, outcome: e.outcome }),
  };
  for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
    state.seq = entry.seq - 1;
    submit(state, log, entry.actor, [entry.op], entry.serverAt);
  }
  return state;
}
