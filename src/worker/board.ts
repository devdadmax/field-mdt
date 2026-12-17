import { DurableObject } from 'cloudflare:workers';
import { type BoardState, boardView, type OpLog, submit, unitSnapshot } from '../shared/engine';
import {
  type Actor,
  type BoardView,
  type DispatchResponse,
  LIVE_LOG_ENTRIES,
  type LiveMessage,
  type LogEntry,
  type OpResult,
  type Outcome,
  PROTOCOL_VERSION,
  type SyncResponse,
  unitActor,
} from '../shared/protocol';
import { demoRoster, seedDemo } from '../shared/seed';
import { ALARM_SLACK_MS, IDLE_TTL_MS, MAX_BOARD_OPS, MAX_SOCKETS_PER_BOARD } from './limits';

/** Stored on each hibernatable socket, so it survives the object being evicted. */
interface SocketAttachment {
  board: string;
  /** The MDT's unit, or null for a dispatch console. */
  unitId: string | null;
}

/** Returned instead of a response when the board will not take the request. */
export interface Refused {
  refused: 'board_full';
}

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
 *
 * Boards are disposable: one that sees no requests and has no open sockets
 * for IDLE_TTL_MS deletes all of its storage, and the next request seeds it
 * again from the demo roster.
 */
export class BoardDO extends DurableObject<Env> {
  private state: BoardState | null = null;
  private readonly sql: SqlStorage;
  private readonly log: OpLog;
  /** The idle alarm as last scheduled by this instance; null until the first request. */
  private alarmAt: number | null = null;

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
    // Keepalive pings are answered without waking a hibernated object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => this.load());
  }

  /** The loaded board, seeding it first if it was never used or was cleaned up. */
  private board(): BoardState {
    if (!this.state) this.load();
    return this.state as BoardState;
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
  private apply(actor: Actor, ops: unknown[]): OpResult[] | Refused {
    const fresh = ops.filter((op) => !this.log.find((op as { opId: string }).opId)).length;
    if (fresh > 0 && this.board().seq + fresh > MAX_BOARD_OPS) return { refused: 'board_full' };
    const draft = structuredClone(this.board());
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

  async sync(board: string, unitId: string, ops: unknown[]): Promise<SyncResponse | Refused | null> {
    await this.touch();
    if (!this.board().units[unitId]) return null;
    const results = ops.length > 0 ? this.apply(unitActor(unitId), ops) : [];
    if (!Array.isArray(results)) return results;
    const snapshot = unitSnapshot(this.board(), board, unitId);
    if (!snapshot) return null;
    return { protocol: PROTOCOL_VERSION, results, snapshot };
  }

  async dispatch(ops: unknown[]): Promise<DispatchResponse | Refused> {
    await this.touch();
    const results = this.apply('dispatch', ops);
    if (!Array.isArray(results)) return results;
    return { protocol: PROTOCOL_VERSION, results, head: this.board().seq };
  }

  async view(board: string): Promise<BoardView> {
    await this.touch();
    return boardView(this.board(), board);
  }

  /** Entries after `since`, oldest first; or with no `since`, the newest `limit` entries. */
  async entries(since: number | null, limit: number): Promise<LogEntry[]> {
    await this.touch();
    this.board();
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
    return this.board();
  }

  async reset(): Promise<void> {
    await this.touch();
    this.board();
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM log; DELETE FROM meta;');
    });
    this.seed();
    this.broadcast();
  }

  /**
   * Pushes the idle alarm out to IDLE_TTL_MS from now. Only writes when the
   * alarm would move by more than ALARM_SLACK_MS, so a board deletes itself
   * between IDLE_TTL_MS - ALARM_SLACK_MS and IDLE_TTL_MS after its last use.
   */
  private async touch(): Promise<void> {
    const due = Date.now() + IDLE_TTL_MS;
    if (this.alarmAt !== null && due - this.alarmAt < ALARM_SLACK_MS) return;
    this.alarmAt = due;
    await this.ctx.storage.setAlarm(due);
  }

  /** Idle cleanup. A board someone still has open is kept for another round. */
  override async alarm(): Promise<void> {
    this.alarmAt = null;
    if (this.ctx.getWebSockets().length > 0) {
      await this.touch();
      return;
    }
    // Also removes the alarm itself (compatibility date 2026-02-24 or later).
    await this.ctx.storage.deleteAll();
    this.state = null;
  }

  /**
   * WebSocket upgrade, already routed and checked by the Worker. `x-unit`
   * makes it an MDT socket that receives that unit's snapshot; without it,
   * a dispatch console that receives the whole board.
   */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected a WebSocket upgrade', { status: 426 });
    }
    const board = request.headers.get('x-board') ?? '';
    const unitId = request.headers.get('x-unit');
    await this.touch();
    if (unitId !== null && !this.board().units[unitId]) {
      return Response.json({ error: 'unknown_unit' }, { status: 404 });
    }
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS_PER_BOARD) {
      return Response.json(
        { error: 'too_many_connections' },
        { status: 429, headers: { 'retry-after': '60' } },
      );
    }
    const { 0: client, 1: server } = new WebSocketPair();
    const attachment: SocketAttachment = { board, unitId };
    // Hibernatable: the object can be evicted between board changes while
    // MDTs and dispatch consoles stay connected.
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);
    server.send(JSON.stringify(this.message(attachment, () => this.recentLog())));
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Normally answered by the auto-response without waking the object.
    if (message === 'ping') ws.send('pong');
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    ws.close(code === 1005 ? 1000 : code, 'closing');
  }

  private message(to: SocketAttachment, log: () => LogEntry[]): LiveMessage {
    const state = this.board();
    if (to.unitId !== null) {
      const snapshot = unitSnapshot(state, to.board, to.unitId);
      if (snapshot) return { type: 'unit', snapshot };
    }
    return { type: 'board', view: boardView(state, to.board), log: log() };
  }

  private recentLog(): LogEntry[] {
    return this.sql
      .exec<LogRow>('SELECT * FROM log ORDER BY seq DESC LIMIT ?', LIVE_LOG_ENTRIES)
      .toArray()
      .reverse()
      .map(toEntry);
  }

  /** Pushes the new state to every socket: outgoing messages cost nothing, polling would. */
  private broadcast(): void {
    let log: LogEntry[] | null = null;
    const sharedLog = (): LogEntry[] => {
      log ??= this.recentLog();
      return log;
    };
    for (const ws of this.ctx.getWebSockets()) {
      const to = ws.deserializeAttachment() as SocketAttachment | null;
      if (!to) continue;
      try {
        ws.send(JSON.stringify(this.message(to, sharedLog)));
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
