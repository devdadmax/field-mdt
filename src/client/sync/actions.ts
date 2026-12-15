import type {
  ConflictResolveOp,
  FieldStatus,
  IncidentNoteOp,
  ResolveChoice,
  UnitStatusOp,
} from '../../shared/protocol';
import type { MdtView } from './project';

export const newOpId = (): string => crypto.randomUUID();

/**
 * Captures what the crew was looking at when they tapped (incident, status,
 * board head). The server needs exactly that to tell a stale report from a
 * real disagreement.
 */
export function statusOp(view: MdtView, status: FieldStatus, at = new Date().toISOString()): UnitStatusOp {
  return {
    type: 'unit.status',
    opId: newOpId(),
    at,
    unitId: view.unit.id,
    status,
    incidentId: view.unit.incidentId,
    fromStatus: view.unit.status,
    baseSeq: view.head,
  };
}

export function noteOp(incidentId: string, text: string, at = new Date().toISOString()): IncidentNoteOp {
  return { type: 'incident.note', opId: newOpId(), at, incidentId, text: text.trim() };
}

export function resolveOp(
  conflictId: string,
  choice: ResolveChoice,
  at = new Date().toISOString(),
): ConflictResolveOp {
  return { type: 'conflict.resolve', opId: newOpId(), at, conflictId, choice };
}
