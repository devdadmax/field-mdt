import { type BoardState, boardView, type OpLog, submit, unitSnapshot } from '../../../src/shared/engine';
import {
  type Actor,
  type LogEntry,
  type Op,
  type OpResult,
  PROTOCOL_VERSION,
  type SyncResponse,
} from '../../../src/shared/protocol';
import { seedDemo } from '../../../src/shared/seed';

export const SEED_TIME = '2026-06-01T12:00:00.000Z';

/**
 * The engine with an in-memory log: the same rules the Durable Object runs,
 * minus SQLite. `fetch` speaks the unit sync endpoint, so the real client
 * sync code can be pointed at it.
 */
export class MemoryBoard {
  readonly entries: LogEntry[] = [];
  readonly state: BoardState;
  private readonly results = new Map<string, OpResult>();
  private readonly log: OpLog;
  private tick = 0;

  constructor(readonly name = 'test') {
    this.log = {
      find: (opId) => this.results.get(opId),
      append: (entry) => {
        this.entries.push(entry);
        this.results.set(entry.opId, {
          opId: entry.opId,
          seq: entry.seq,
          outcome: entry.outcome,
          ...(entry.reason ? { reason: entry.reason } : {}),
          ...(entry.conflictId ? { conflictId: entry.conflictId } : {}),
        });
      },
    };
    this.state = seedDemo(this.log, SEED_TIME);
  }

  /** A monotonically increasing server clock, one second per call. */
  now(): string {
    this.tick += 1;
    return new Date(Date.parse(SEED_TIME) + this.tick * 1000).toISOString();
  }

  send(actor: Actor, ...ops: (Op | Record<string, unknown>)[]): OpResult[] {
    return submit(this.state, this.log, actor, ops, this.now());
  }

  dispatch(...ops: Op[]): OpResult[] {
    return this.send('dispatch', ...ops);
  }

  snapshot(unitId: string) {
    const snap = unitSnapshot(this.state, this.name, unitId);
    if (!snap) throw new Error(`unknown unit ${unitId}`);
    return snap;
  }

  view() {
    return boardView(this.state, this.name);
  }

  /** Implements POST /api/boards/:board/units/:unit/sync. */
  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), 'http://board.test');
    const match = url.pathname.match(/^\/api\/boards\/[^/]+\/units\/([^/]+)\/sync$/);
    if (!match?.[1] || init?.method !== 'POST') return new Response('not found', { status: 404 });
    const unitId = decodeURIComponent(match[1]);
    const body = JSON.parse(String(init.body)) as { ops: Op[] };
    const results = body.ops.length > 0 ? this.send(`unit:${unitId}`, ...body.ops) : [];
    const response: SyncResponse = { protocol: PROTOCOL_VERSION, results, snapshot: this.snapshot(unitId) };
    return new Response(JSON.stringify(response), { headers: { 'content-type': 'application/json' } });
  };
}

let counter = 0;
export const uniqueName = (prefix: string): string => `${prefix}-${Date.now()}-${++counter}`;
