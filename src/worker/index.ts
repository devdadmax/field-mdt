import { MAX_OPS_PER_REQUEST, PROTOCOL_VERSION } from '../shared/protocol';
import { isValidId } from '../shared/validate';
import { BOARD_NAME, ownsBoard } from '../shared/visitor';

export { BoardDO } from './board';

const MAX_BODY_BYTES = 256 * 1024;

/** API responses are data, never documents: nothing may render, frame or sniff them. */
const API_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
};

const json = (body: unknown, status = 200, extra: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...API_HEADERS, ...extra } });

const problem = (status: number, error: string, extra: Record<string, string> = {}): Response =>
  json({ error }, status, extra);

const tooMany = (): Response => problem(429, 'rate_limited', { 'retry-after': '60' });

class BadRequest extends Error {}

/** Reads `{ protocol, ops }`. Per-op validation happens in the engine so one bad op cannot block a queue. */
async function readOps(request: Request): Promise<unknown[]> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > MAX_BODY_BYTES) throw new BadRequest('body_too_large');
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new BadRequest('body_too_large');
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new BadRequest('invalid_json');
  }
  if (typeof body !== 'object' || body === null) throw new BadRequest('invalid_body');
  const { protocol, ops } = body as { protocol?: unknown; ops?: unknown };
  if (protocol !== PROTOCOL_VERSION) throw new BadRequest('unsupported_protocol');
  if (!Array.isArray(ops) || ops.length > MAX_OPS_PER_REQUEST) throw new BadRequest('invalid_ops');
  // Ops without a usable id cannot be deduplicated, so the whole batch is refused.
  for (const op of ops) {
    if (typeof op !== 'object' || op === null || !isValidId((op as { opId?: unknown }).opId)) {
      throw new BadRequest('invalid_op_id');
    }
  }
  return ops;
}

/** Cloudflare sets CF-Connecting-IP on every request that reaches the Worker. */
const clientKey = (request: Request): string => request.headers.get('cf-connecting-ip') ?? 'unknown';

/** Reads the ops and charges them to the client's op budget. Null means over the limit. */
async function chargedOps(request: Request, env: Env): Promise<unknown[] | null> {
  const ops = await readOps(request);
  if (ops.length === 0) return ops;
  const { success } = await env.OPS_LIMIT.limit({ key: clientKey(request), delta: ops.length });
  return success ? ops : null;
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  // /api/boards/:board/...
  if (parts[0] !== 'api') return problem(404, 'not_found');
  if (parts[1] === 'health' && parts.length === 2) return json({ ok: true, protocol: PROTOCOL_VERSION });
  if (parts[1] !== 'boards' || !parts[2]) return problem(404, 'not_found');

  const method = request.method;
  const upgrade = request.headers.get('upgrade')?.toLowerCase() === 'websocket';
  // Pages on other sites may not write to boards or hold sockets open on this one's budget.
  const origin = request.headers.get('origin');
  if ((method !== 'GET' || upgrade) && origin !== null && origin !== url.origin) {
    return problem(403, 'cross_origin');
  }
  // A JSON content type forces a CORS preflight for cross-site requests, which this API never grants.
  if (method === 'POST' && !request.headers.get('content-type')?.startsWith('application/json')) {
    return problem(415, 'expected_json');
  }
  if (!(await env.API_LIMIT.limit({ key: clientKey(request) })).success) return tooMany();

  const board = parts[2];
  if (!BOARD_NAME.test(board)) return problem(400, 'invalid_board');
  const stub = env.BOARD.getByName(board);
  const rest = parts.slice(3);

  if (rest[0] === 'board' && rest.length === 1 && method === 'GET') {
    return json(await stub.view(board));
  }
  if (rest[0] === 'log' && rest.length === 1 && method === 'GET') {
    const sinceParam = url.searchParams.get('since');
    const since = sinceParam === null ? null : Number(sinceParam);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? '50') || 50, 1), 500);
    if (since !== null && (!Number.isSafeInteger(since) || since < 0)) {
      return problem(400, 'invalid_since');
    }
    return json({ entries: await stub.entries(since, limit) });
  }
  if (rest[0] === 'units' && rest[1] && rest[2] === 'sync' && rest.length === 3 && method === 'POST') {
    const unitId = rest[1];
    if (!isValidId(unitId)) return problem(400, 'invalid_unit');
    const ops = await chargedOps(request, env);
    if (!ops) return tooMany();
    const result = await stub.sync(board, unitId, ops);
    if (!result) return problem(404, 'unknown_unit');
    return 'refused' in result ? problem(409, result.refused) : json(result);
  }
  if (rest[0] === 'dispatch' && rest.length === 1 && method === 'POST') {
    const ops = await chargedOps(request, env);
    if (!ops) return tooMany();
    const result = await stub.dispatch(ops);
    return 'refused' in result ? problem(409, result.refused) : json(result);
  }
  // Dispatch console socket: /ws. MDT socket: /units/:unit/ws.
  const unitSocket = rest[0] === 'units' && rest[1] && rest[2] === 'ws' && rest.length === 3;
  if (((rest[0] === 'ws' && rest.length === 1) || unitSocket) && method === 'GET') {
    const headers = new Headers(request.headers);
    headers.set('x-board', board);
    headers.delete('x-unit');
    if (unitSocket) {
      if (!isValidId(rest[1])) return problem(400, 'invalid_unit');
      headers.set('x-unit', rest[1] as string);
    }
    return stub.fetch(new Request(request.url, { headers }));
  }
  if (rest[0] === 'reset' && rest.length === 1 && method === 'POST') {
    if (env.ALLOW_RESET !== 'true') return problem(403, 'reset_disabled');
    // Only a visitor's own board can be reset, by the browser holding its owner secret.
    if (!(await ownsBoard(board, request.headers.get('x-board-owner')))) return problem(403, 'not_owner');
    await stub.reset();
    return json({ ok: true });
  }
  return problem(404, 'not_found');
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof BadRequest) return problem(400, err.message);
      console.error('request failed', err);
      return problem(500, 'internal_error');
    }
  },
} satisfies ExportedHandler<Env>;
