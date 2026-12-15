/**
 * What the MDT shows: the last server snapshot with the unit's unsynced ops
 * replayed on top. The server stays the authority; this only predicts the
 * outcome of the unit's own actions, and the next snapshot replaces it.
 */
import type { Conflict, Incident, Op, TimelineEntry, Unit, UnitSnapshot } from '../../shared/protocol';
import { STATUS_LABELS, unitActor } from '../../shared/protocol';

export interface ViewEntry extends TimelineEntry {
  pending?: boolean;
}

export interface MdtView {
  head: number;
  unit: Unit;
  incident: Incident | null;
  timeline: ViewEntry[];
  conflicts: Conflict[];
  partners: UnitSnapshot['partners'];
  refs: UnitSnapshot['refs'];
  pending: number;
}

export function project(snapshot: UnitSnapshot, pending: readonly Op[]): MdtView {
  const unit: Unit = { ...snapshot.unit };
  let incident = snapshot.incident;
  const timeline: ViewEntry[] = [...(incident?.timeline ?? [])];
  let conflicts = [...snapshot.conflicts];
  const actor = unitActor(unit.id);

  for (const op of pending) {
    switch (op.type) {
      case 'unit.status': {
        if (op.unitId !== unit.id || op.incidentId !== unit.incidentId) break;
        // The server will fold this into the open conflict rather than apply it.
        if (conflicts.some((c) => c.incidentId === op.incidentId)) break;
        unit.status = op.status;
        if (incident) {
          timeline.push(
            pendingEntry(op.at, actor, 'status', `${unit.callsign} ${STATUS_LABELS[op.status]}`, unit.id),
          );
        }
        if (op.status === 'AVL' || op.status === 'OOS') {
          unit.incidentId = null;
          incident = null;
        }
        break;
      }
      case 'incident.note':
        if (incident && op.incidentId === incident.id) {
          timeline.push(pendingEntry(op.at, actor, 'note', op.text, unit.id));
        }
        break;
      case 'conflict.resolve': {
        const conflict = conflicts.find((c) => c.id === op.conflictId);
        conflicts = conflicts.filter((c) => c.id !== op.conflictId);
        if (conflict?.kind === 'status' && op.choice === 'unit' && conflict.incidentId === unit.incidentId) {
          unit.status = conflict.claim.status;
        }
        break;
      }
      default:
        break;
    }
  }

  return {
    head: snapshot.head,
    unit,
    incident: incident && incident.id === unit.incidentId ? incident : null,
    timeline: incident ? timeline : [],
    conflicts,
    partners: snapshot.partners,
    refs: snapshot.refs,
    pending: pending.length,
  };
}

function pendingEntry(
  at: string,
  actor: ViewEntry['actor'],
  kind: ViewEntry['kind'],
  text: string,
  unitId: string,
): ViewEntry {
  return { seq: Number.POSITIVE_INFINITY, at, deviceAt: at, actor, kind, text, unitId, pending: true };
}
