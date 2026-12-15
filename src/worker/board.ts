import { DurableObject } from 'cloudflare:workers';
import { type BoardState, boardView, type OpLog, submit, unitSnapshot } from '../shared/engine';
import {
  type Actor,
  type BoardView,
  type DispatchResponse,
  type LogEntry,
  type OpResult,
  type Outcome,
  PROTOCOL_VERSION,
  type SyncResponse,
  unitActor,
} from '../shared/protocol';
import { demoRoster, seedDemo } from '../shared/seed';

interface LogRow extends Record<string, SqlStorageValue> {
  seq: number;
  op_id: string;
  actor: string;
  type: string;
  op: string;
  outcome: string;
  reason: string | null;
  conflict_id: string | null;
  server_at: string;
}

/**
 * One board (one dispatch center's live picture). The append-only `log`
 * table is the source of truth; the `state` row is a projection of it that
 * is rewritten in the same transaction as each batch, and can be rebuilt
 * with `replay` from the log and the stored roster.
 */
export class BoardDO extends DurableObject<Env> {
  private state!: BoardState;
  private readonly sql: SqlStorage;
  private readonly log: OpLog;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.log = {
      find: (opId) => {
        const row = this.sql.exec<LogRow>('SELECT * FROM log WHERE op_id = ?', opId).toArray()[0];
        return row ? toResult(row) : undefined;
      },
      append: (e) => {
        this.sql.exec(
          `INSERT INTO log (seq, op_id, actor, type, op, outcome, reason, conflict_id, server_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          e.seq,
          e.opId,
          e.actor,
          e.type,
          JSON.stringify(e.op),
          e.outcome,
          e.reason ?? null,
          e.conflictId ?? null,
          e.serverAt,
        );
      },
    };
    ctx.blockConcurrencyWhile(async () => this.load());
  }

  private load(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS log (
        seq INTEGER PRIMARY KEY,
        op_id TEXT NOT NULL UNIQUE,
        actor TEXT NOT NULL,
        type TEXT NOT NULL,
        op TEXT NOT NULL,
        outcome TEXT NOT NULL,
        reason TEXT,
        conflict_id TEXT,
        server_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'state'").toArray()[0];
    if (row) {
      this.state = JSON.parse(row.value) as BoardState;
      return;
    }
    this.seed();
  }

  private seed(): void {
    const now = new Date().toISOString();
    this.ctx.storage.transactionSync(() => {
      this.putMeta('roster', demoRoster(now));
      this.state = seedDemo(this.log, now);
      this.putMeta('state', this.state);
    });
  }

  private putMeta(key: string, value: unknown): void {
    this.sql.exec('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, JSON.stringify(value));
  }

  /**
   * Applies a batch atomically. The in-memory state is only swapped in after
   * the SQL transaction commits, so a throw leaves both copies untouched.
   */
  private apply(actor: Actor, ops: unknown[]): OpResult[] {
    const draft = structuredClone(this.state);
    const now = new Date().toISOString();
    const results = this.ctx.storage.transactionSync(() => {
      const out = submit(draft, this.log, actor, ops, now);
      if (out.some((r) => !r.duplicate)) this.putMeta('state', draft);
      return out;
    });
    this.state = draft;
    if (results.some((r) => !r.duplicate)) this.broadcast();
    return results;
  }

  async sync(board: string, unitId: string, ops: unknown[]): Promise<SyncResponse | null> {
    if (!this.state.units[unitId]) return null;
    const results = ops.length > 0 ? this.apply(unitActor(unitId), ops) : [];
    const snapshot = unitSnapshot(this.state, board, unitId);
    if (!snapshot) return null;
    return { protocol: PROTOCOL_VERSION, results, snapshot };
  }

  async dispatch(ops: unknown[]): Promise<DispatchResponse> {
    const results = this.apply('dispatch', ops);
    return { protocol: PROTOCOL_VERSION, results, head: this.state.seq };
  }

  async view(board: string): Promise<BoardView> {
    return boardView(this.state, board);
  }

  /** Entries after `since`, oldest first; or with no `since`, the newest `limit` entries. */
  async entries(since: number | null, limit: number): Promise<LogEntry[]> {
    const rows =
      since === null
        ? this.sql.exec<LogRow>('SELECT * FROM log ORDER BY seq DESC LIMIT ?', limit).toArray().reverse()
        : this.sql
            .exec<LogRow>('SELECT * FROM log WHERE seq > ? ORDER BY seq ASC LIMIT ?', since, limit)
            .toArray();
    return rows.map(toEntry);
  }

  async roster(): Promise<BoardState> {
    const row = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'roster'").toArray()[0];
    return JSON.parse(row?.value ?? 'null') as BoardState;
  }

  /** The projection as stored, for tests that check it against a replay of the log. */
  async projection(): Promise<BoardState> {
    return this.state;
  }

  async reset(): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM log; DELETE FROM meta;');
    });
    this.seed();
    this.broadcast();
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }
    const board = request.headers.get('x-board') ?? '';
    const { 0: client, 1: server } = new WebSocketPair();
    // Hibernatable: the object can be evicted between board changes while
    // dispatch consoles stay connected.
    this.ctx.acceptWebSocket(server, [board]);
    server.send(JSON.stringify({ type: 'board', view: boardView(this.state, board) }));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === 'ping') ws.send('pong');
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    ws.close(code === 1005 ? 1000 : code, 'closing');
  }

  private broadcast(): void {
    for (const ws of this.ctx.getWebSockets()) {
      const board = this.ctx.getTags(ws)[0] ?? '';
      try {
        ws.send(JSON.stringify({ type: 'board', view: boardView(this.state, board) }));
      } catch {
        // A socket that is already closing is not an error for the writer.
      }
    }
  }
}

function toResult(row: LogRow): OpResult {
  return {
    opId: row.op_id,
    seq: row.seq,
    outcome: row.outcome as Outcome,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.conflict_id ? { conflictId: row.conflict_id } : {}),
  };
}

function toEntry(row: LogRow): LogEntry {
  return {
    seq: row.seq,
    opId: row.op_id,
    actor: row.actor as Actor,
    type: row.type,
    op: JSON.parse(row.op) as unknown,
    outcome: row.outcome as Outcome,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.conflict_id ? { conflictId: row.conflict_id } : {}),
    serverAt: row.server_at,
  };
}
