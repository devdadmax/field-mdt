/**
 * Wire types for the Field MDT sync protocol. Both the Worker and the PWA
 * import from here, so anything added must stay runtime-neutral (no DOM, no
 * Workers APIs). docs/sync-protocol.md is the prose version of this file.
 */

export const PROTOCOL_VERSION = 1;

export const UNIT_STATUSES = ['AVL', 'DISP', 'ENR', 'ONS', 'TRN', 'HOS', 'OOS'] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

/** Statuses a unit may set for itself. DISP only comes from an assignment. */
export const FIELD_STATUSES = ['ENR', 'ONS', 'TRN', 'HOS', 'AVL', 'OOS'] as const;
export type FieldStatus = (typeof FIELD_STATUSES)[number];

/** Statuses that only make sense while attached to an incident. */
export const INCIDENT_STATUSES: readonly UnitStatus[] = ['DISP', 'ENR', 'ONS', 'TRN', 'HOS'];

export const STATUS_LABELS: Record<UnitStatus, string> = {
  AVL: 'Available',
  DISP: 'Dispatched',
  ENR: 'En route',
  ONS: 'On scene',
  TRN: 'Transporting',
  HOS: 'At hospital',
  OOS: 'Out of service',
};

export const MAX_NOTE_LENGTH = 1000;
export const MAX_OPS_PER_REQUEST = 100;

/** "dispatch", "system" or "unit:<unitId>". Stored as a string on every log entry. */
export type Actor = 'dispatch' | 'system' | `unit:${string}`;

export const unitActor = (unitId: string): Actor => `unit:${unitId}`;

interface OpBase {
  /** Client-generated, globally unique. The idempotency key for the whole protocol. */
  opId: string;
  /** Device clock when the action was taken. Recorded and shown, never used for ordering. */
  at: string;
}

export interface UnitStatusOp extends OpBase {
  type: 'unit.status';
  unitId: string;
  status: UnitStatus;
  /** The incident the sender believed the unit was on when it acted. */
  incidentId: string | null;
  /**
   * The status the sender was looking at when it acted (including its own
   * unsynced changes). The base of the three-way status check.
   */
  fromStatus: UnitStatus;
  /** Board head the sender had last seen. Separates "reassigned" from "never assigned". */
  baseSeq: number;
}

export interface IncidentNoteOp extends OpBase {
  type: 'incident.note';
  incidentId: string;
  text: string;
}

export interface ConflictResolveOp extends OpBase {
  type: 'conflict.resolve';
  conflictId: string;
  choice: ResolveChoice;
}

export interface IncidentCreateOp extends OpBase {
  type: 'incident.create';
  incidentId: string;
  nature: string;
  address: string;
  priority: 1 | 2 | 3;
}

export interface UnitAssignOp extends OpBase {
  type: 'unit.assign';
  unitId: string;
  /** null clears the unit from whatever it is on. */
  incidentId: string | null;
}

export interface IncidentCloseOp extends OpBase {
  type: 'incident.close';
  incidentId: string;
}

export type Op =
  UnitStatusOp | IncidentNoteOp | ConflictResolveOp | IncidentCreateOp | UnitAssignOp | IncidentCloseOp;

export type OpType = Op['type'];

/** Op types a unit may send through its sync endpoint. */
export const UNIT_OP_TYPES: readonly OpType[] = ['unit.status', 'incident.note', 'conflict.resolve'];

export type ResolveChoice = 'board' | 'unit' | 'ack';

export type Outcome = 'applied' | 'conflict' | 'rejected';

export interface OpResult {
  opId: string;
  seq: number;
  outcome: Outcome;
  /** Machine-readable reason for conflict/rejected outcomes. */
  reason?: string;
  conflictId?: string;
  /** True when this op id had already been processed and this is the stored result. */
  duplicate?: boolean;
}

export interface Unit {
  id: string;
  callsign: string;
  kind: string;
  status: UnitStatus;
  incidentId: string | null;
  /** Server time of the last status change. */
  statusAt: string;
  /** Seq of the last op that changed this unit, by anyone. */
  seq: number;
  /** Seq of the last op by someone other than this unit that changed it. */
  foreignSeq: number;
}

export type TimelineKind =
  'created' | 'assigned' | 'cleared' | 'status' | 'late-status' | 'note' | 'conflict' | 'resolved' | 'closed';

export interface TimelineEntry {
  seq: number;
  /** Server time. */
  at: string;
  /** Device time, when the entry came from a device op. */
  deviceAt?: string;
  actor: Actor;
  kind: TimelineKind;
  text: string;
  unitId?: string;
  /** The entry arrived after the fact (closed incident, or unit no longer assigned). */
  late?: boolean;
}

export interface Incident {
  id: string;
  number: string;
  nature: string;
  address: string;
  priority: 1 | 2 | 3;
  createdAt: string;
  closedAt: string | null;
  unitIds: string[];
  timeline: TimelineEntry[];
}

export type ConflictKind = 'reassigned' | 'status';

export interface Conflict {
  id: string;
  kind: ConflictKind;
  unitId: string;
  /** The incident the unit's ops referenced. */
  incidentId: string | null;
  openedSeq: number;
  /** What the board had when the conflict was detected. */
  board: { status: UnitStatus; incidentId: string | null };
  /** The unit's most recent claim. Later conflicting ops from the same unit replace it. */
  claim: { status: UnitStatus; deviceAt: string; opIds: string[] };
  resolution: null | {
    choice: ResolveChoice | 'superseded';
    by: Actor;
    seq: number;
  };
}

export interface LogEntry {
  seq: number;
  opId: string;
  actor: Actor;
  type: string;
  op: unknown;
  outcome: Outcome;
  reason?: string;
  conflictId?: string;
  serverAt: string;
}

/** What a unit's MDT receives after every sync. */
export interface UnitSnapshot {
  board: string;
  head: number;
  unit: Unit;
  incident: Incident | null;
  /** Open conflicts that involve this unit. */
  conflicts: Conflict[];
  /** Other units on the same incident, for the crew's awareness. */
  partners: Pick<Unit, 'id' | 'callsign' | 'status'>[];
  /** Labels for incidents that open conflicts refer to, which may not be the current one. */
  refs: Record<string, Pick<Incident, 'id' | 'number' | 'nature' | 'address'>>;
}

export interface SyncRequest {
  protocol: number;
  ops: unknown[];
}

export interface SyncResponse {
  protocol: number;
  results: OpResult[];
  snapshot: UnitSnapshot;
}

export interface DispatchResponse {
  protocol: number;
  results: OpResult[];
  head: number;
}

export interface BoardView {
  board: string;
  head: number;
  units: Unit[];
  incidents: Incident[];
  conflicts: Conflict[];
}

/** How many of the newest log entries a dispatch console receives with each board message. */
export const LIVE_LOG_ENTRIES = 40;

/**
 * Messages a board pushes over its WebSockets: on connect and after every
 * change. An MDT's socket gets its unit snapshot; a dispatch console gets
 * the whole board and the newest log entries. Clients may send the text
 * `ping` as a keepalive; the board answers `pong`.
 */
export type LiveMessage =
  { type: 'unit'; snapshot: UnitSnapshot } | { type: 'board'; view: BoardView; log: LogEntry[] };
