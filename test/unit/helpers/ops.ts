import type {
  ConflictResolveOp,
  IncidentCloseOp,
  IncidentCreateOp,
  IncidentNoteOp,
  ResolveChoice,
  UnitAssignOp,
  UnitStatus,
  UnitStatusOp,
} from '../../../src/shared/protocol';

let n = 0;
const id = (prefix: string): string => `${prefix}-${++n}`;
const AT = '2026-06-01T12:30:00.000Z';

export const CHEST = 'demo-chest-pain';
export const MVC = 'demo-mvc';
/** Board head right after seeding (6 seed ops). */
export const SEED_HEAD = 6;

export const status = (
  unitId: string,
  to: UnitStatus,
  from: UnitStatus,
  incidentId: string | null,
  baseSeq = SEED_HEAD,
): UnitStatusOp => ({
  type: 'unit.status',
  opId: id('st'),
  at: AT,
  unitId,
  status: to,
  fromStatus: from,
  incidentId,
  baseSeq,
});

export const note = (incidentId: string, text: string): IncidentNoteOp => ({
  type: 'incident.note',
  opId: id('note'),
  at: AT,
  incidentId,
  text,
});

export const assign = (unitId: string, incidentId: string | null): UnitAssignOp => ({
  type: 'unit.assign',
  opId: id('as'),
  at: AT,
  unitId,
  incidentId,
});

export const close = (incidentId: string): IncidentCloseOp => ({
  type: 'incident.close',
  opId: id('cl'),
  at: AT,
  incidentId,
});

export const create = (incidentId: string, nature = 'Fall', address = '9 Elm St'): IncidentCreateOp => ({
  type: 'incident.create',
  opId: id('cr'),
  at: AT,
  incidentId,
  nature,
  address,
  priority: 2,
});

export const resolve = (conflictId: string, choice: ResolveChoice): ConflictResolveOp => ({
  type: 'conflict.resolve',
  opId: id('rs'),
  at: AT,
  conflictId,
  choice,
});
