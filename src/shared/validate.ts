import {
  FIELD_STATUSES,
  MAX_NOTE_LENGTH,
  type Op,
  type ResolveChoice,
  UNIT_STATUSES,
  type UnitStatus,
} from './protocol';

export type ParseResult = { ok: true; op: Op } | { ok: false; opId: string | null; reason: string };

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is string => typeof v === 'string' && ID_PATTERN.test(v);

const isIso = (v: unknown): v is string =>
  typeof v === 'string' && v.length <= 40 && !Number.isNaN(Date.parse(v));

export const isValidId = isId;

/**
 * Turns untrusted JSON into a typed op. An op with a usable opId but a bad
 * body is still logged (as rejected), so the caller gets the opId back.
 */
export function parseOp(raw: unknown): ParseResult {
  if (!isRecord(raw)) return { ok: false, opId: null, reason: 'not_an_object' };
  const opId = isId(raw.opId) ? raw.opId : null;
  if (!opId) return { ok: false, opId: null, reason: 'invalid_op_id' };
  const fail = (reason: string): ParseResult => ({ ok: false, opId, reason });
  if (!isIso(raw.at)) return fail('invalid_at');
  const at = raw.at;

  switch (raw.type) {
    case 'unit.status': {
      if (!isId(raw.unitId)) return fail('invalid_unit_id');
      if (!UNIT_STATUSES.includes(raw.status as UnitStatus)) return fail('invalid_status');
      if (!UNIT_STATUSES.includes(raw.fromStatus as UnitStatus)) return fail('invalid_from_status');
      if (raw.incidentId !== null && !isId(raw.incidentId)) return fail('invalid_incident_id');
      if (!Number.isSafeInteger(raw.baseSeq) || (raw.baseSeq as number) < 0) {
        return fail('invalid_base_seq');
      }
      return {
        ok: true,
        op: {
          type: 'unit.status',
          opId,
          at,
          unitId: raw.unitId,
          status: raw.status as UnitStatus,
          incidentId: raw.incidentId,
          fromStatus: raw.fromStatus as UnitStatus,
          baseSeq: raw.baseSeq as number,
        },
      };
    }
    case 'incident.note': {
      if (!isId(raw.incidentId)) return fail('invalid_incident_id');
      if (typeof raw.text !== 'string') return fail('invalid_text');
      const text = raw.text.trim();
      if (text.length === 0 || text.length > MAX_NOTE_LENGTH) return fail('invalid_text');
      return { ok: true, op: { type: 'incident.note', opId, at, incidentId: raw.incidentId, text } };
    }
    case 'conflict.resolve': {
      if (!isId(raw.conflictId)) return fail('invalid_conflict_id');
      if (!['board', 'unit', 'ack'].includes(raw.choice as string)) return fail('invalid_choice');
      return {
        ok: true,
        op: {
          type: 'conflict.resolve',
          opId,
          at,
          conflictId: raw.conflictId,
          choice: raw.choice as ResolveChoice,
        },
      };
    }
    case 'incident.create': {
      if (!isId(raw.incidentId)) return fail('invalid_incident_id');
      const nature = typeof raw.nature === 'string' ? raw.nature.trim() : '';
      const address = typeof raw.address === 'string' ? raw.address.trim() : '';
      if (!nature || nature.length > 80) return fail('invalid_nature');
      if (!address || address.length > 160) return fail('invalid_address');
      if (raw.priority !== 1 && raw.priority !== 2 && raw.priority !== 3) {
        return fail('invalid_priority');
      }
      return {
        ok: true,
        op: {
          type: 'incident.create',
          opId,
          at,
          incidentId: raw.incidentId,
          nature,
          address,
          priority: raw.priority,
        },
      };
    }
    case 'unit.assign': {
      if (!isId(raw.unitId)) return fail('invalid_unit_id');
      if (raw.incidentId !== null && !isId(raw.incidentId)) return fail('invalid_incident_id');
      return {
        ok: true,
        op: { type: 'unit.assign', opId, at, unitId: raw.unitId, incidentId: raw.incidentId },
      };
    }
    case 'incident.close': {
      if (!isId(raw.incidentId)) return fail('invalid_incident_id');
      return { ok: true, op: { type: 'incident.close', opId, at, incidentId: raw.incidentId } };
    }
    default:
      return fail('unknown_type');
  }
}

export const isFieldStatus = (s: string): s is (typeof FIELD_STATUSES)[number] =>
  (FIELD_STATUSES as readonly string[]).includes(s);
