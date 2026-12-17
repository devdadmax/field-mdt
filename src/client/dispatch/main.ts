/**
 * The board side. Deliberately thin: dispatch is assumed to be online, so
 * actions go straight to the Durable Object and the view is whatever the
 * board broadcasts back.
 */
import {
  type BoardView,
  type Conflict,
  type DispatchResponse,
  type Incident,
  type LiveMessage,
  type LogEntry,
  type Op,
  PROTOCOL_VERSION,
  STATUS_LABELS,
  UNIT_STATUSES,
  type Unit,
  type UnitStatus,
} from '../../shared/protocol';
import { boardPath, chooseBoard } from '../board';
import { LiveSocket, socketUrl } from '../live';
import { newOpId } from '../sync/actions';
import { byId, clock, h, initTheme, markFramed, renderIfChanged } from '../ui/dom';

const choice = await chooseBoard();
const board = choice.board;
const api = `/api/boards/${encodeURIComponent(board)}`;

const els = {
  boardName: byId('board-name'),
  boardLink: byId<HTMLAnchorElement>('board-link'),
  live: byId('live'),
  reset: byId<HTMLButtonElement>('reset'),
  units: byId('units'),
  conflicts: byId('conflicts'),
  incidents: byId('incidents'),
  newIncident: byId<HTMLFormElement>('new-incident'),
  log: byId('log'),
  announcer: byId('announcer'),
};

let view: BoardView | null = null;

const now = (): string => new Date().toISOString();
const announce = (text: string): void => {
  els.announcer.textContent = text;
};

const DISPATCH_ERRORS: Record<string, string> = {
  board_full: 'this demo board is full; reset it to keep going',
  rate_limited: 'too many requests, try again in a minute',
};

async function send(op: Op): Promise<void> {
  try {
    const res = await fetch(`${api}/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ protocol: PROTOCOL_VERSION, ops: [op] }),
    });
    if (!res.ok) {
      const { error } = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(DISPATCH_ERRORS[error ?? ''] ?? `HTTP ${res.status}`);
    }
    const body = (await res.json()) as DispatchResponse;
    const result = body.results[0];
    announce(result?.outcome === 'applied' ? 'Done.' : `Not applied: ${result?.reason ?? 'unknown reason'}.`);
  } catch (err) {
    announce(`Could not reach the board: ${err instanceof Error ? err.message : String(err)}`);
  }
  // While the socket is up the board pushes the change; otherwise fetch it.
  if (!live.isLive) await reload();
}

async function reload(): Promise<void> {
  await Promise.all([loadBoard(), loadLog()]);
}

async function loadBoard(): Promise<void> {
  try {
    const res = await fetch(`${api}/board`);
    if (res.ok) render((await res.json()) as BoardView);
  } catch {
    els.live.textContent = 'Board unreachable';
  }
}

async function loadLog(): Promise<void> {
  try {
    const res = await fetch(`${api}/log?limit=40`);
    if (!res.ok) return;
    const { entries } = (await res.json()) as { entries: LogEntry[] };
    renderLog(entries);
  } catch {
    // The board status line already says it is unreachable.
  }
}

const live = new LiveSocket({
  url: () => socketUrl(`${api}/ws`),
  onMessage: (data) => {
    const message = JSON.parse(data) as LiveMessage;
    if (message.type !== 'board') return;
    render(message.view);
    renderLog(message.log);
  },
  onChange: (isLive) => {
    els.live.textContent = isLive ? 'Live' : 'Reconnecting…';
    els.live.dataset.state = isLive ? 'live' : 'down';
    // The socket sends the board on connect; without it, fetch once so the page is not empty.
    if (!isLive && !view) void reload();
  },
});

function render(next: BoardView): void {
  view = next;
  els.boardName.textContent = choice.own ? '(your board)' : `(board ${next.board})`;
  renderUnits(next);
  renderConflicts(next);
  renderIncidents(next);
}

const incidentLabel = (v: BoardView, id: string | null): string => {
  if (!id) return '—';
  const incident = v.incidents.find((i) => i.id === id);
  return incident ? incident.number : id;
};

function renderUnits(v: BoardView): void {
  const open = v.incidents.filter((i) => i.closedAt === null);
  renderIfChanged(els.units, [v.units, open.map((i) => [i.id, i.number, i.nature])], () =>
    v.units.map((u) => unitRow(v, u, open)),
  );
}

function unitRow(v: BoardView, unit: Unit, open: Incident[]): HTMLTableRowElement {
  const assignSelect = h(
    'select',
    { 'aria-label': `Assign ${unit.callsign} to` },
    h('option', { value: '' }, 'Choose call…'),
    ...open.map((i) =>
      h('option', { value: i.id, selected: i.id === unit.incidentId }, `${i.number} ${i.nature}`),
    ),
    h('option', { value: '__clear' }, 'Clear from call'),
  );
  const statusSelect = h(
    'select',
    { 'aria-label': `Status for ${unit.callsign}` },
    ...UNIT_STATUSES.map((s) =>
      h('option', { value: s, selected: s === unit.status }, `${s} ${STATUS_LABELS[s]}`),
    ),
  );
  return h(
    'tr',
    { 'data-unit': unit.id },
    h('th', { scope: 'row' }, unit.id, h('div', { class: 'muted small' }, unit.callsign)),
    h(
      'td',
      {},
      h(
        'span',
        { class: 'status-chip', 'data-status': unit.status, 'data-testid': `status-${unit.id}` },
        unit.status,
      ),
    ),
    h('td', { 'data-testid': `incident-${unit.id}` }, incidentLabel(v, unit.incidentId)),
    h(
      'td',
      {},
      h(
        'form',
        {
          class: 'inline',
          onsubmit: (e: Event) => {
            e.preventDefault();
            const value = assignSelect.value;
            if (!value) return;
            void send({
              type: 'unit.assign',
              opId: newOpId(),
              at: now(),
              unitId: unit.id,
              incidentId: value === '__clear' ? null : value,
            });
          },
        },
        assignSelect,
        h('button', { type: 'submit', class: 'tool' }, 'Assign'),
      ),
    ),
    h(
      'td',
      {},
      h(
        'form',
        {
          class: 'inline',
          onsubmit: (e: Event) => {
            e.preventDefault();
            void send({
              type: 'unit.status',
              opId: newOpId(),
              at: now(),
              unitId: unit.id,
              status: statusSelect.value as UnitStatus,
              incidentId: unit.incidentId,
              fromStatus: unit.status,
              baseSeq: view?.head ?? 0,
            });
          },
        },
        statusSelect,
        h('button', { type: 'submit', class: 'tool' }, 'Set'),
      ),
    ),
  );
}

function renderConflicts(v: BoardView): void {
  renderIfChanged(els.conflicts, [v.conflicts, v.units.map((u) => u.callsign)], () => {
    if (v.conflicts.length === 0) return [h('p', { class: 'muted' }, 'None.')];
    return v.conflicts.map((c) => conflictCard(v, c));
  });
}

function conflictCard(v: BoardView, c: Conflict): HTMLElement {
  const unit = v.units.find((u) => u.id === c.unitId);
  const name = unit?.callsign ?? c.unitId;
  const resolve = (choice: 'board' | 'unit' | 'ack', label: string) =>
    h(
      'button',
      {
        type: 'button',
        class: 'tool',
        onclick: () =>
          void send({ type: 'conflict.resolve', opId: newOpId(), at: now(), conflictId: c.id, choice }),
      },
      label,
    );
  const description =
    c.kind === 'reassigned'
      ? `${name} reported ${STATUS_LABELS[c.claim.status]} for ${incidentLabel(v, c.incidentId)} at ${clock(c.claim.deviceAt)} (device time), after being moved to ${incidentLabel(v, c.board.incidentId)}. Not applied.`
      : `${name} reported ${STATUS_LABELS[c.claim.status]} at ${clock(c.claim.deviceAt)} (device time); the board had ${STATUS_LABELS[c.board.status]}.`;
  return h(
    'article',
    { class: 'conflict-card', 'data-testid': 'board-conflict' },
    h('h3', {}, c.kind === 'reassigned' ? 'Report after reassignment' : 'Status disagreement'),
    h('p', {}, description),
    c.kind === 'reassigned'
      ? resolve('ack', 'Acknowledge')
      : h(
          'div',
          { class: 'row' },
          resolve('board', `Keep board (${c.board.status})`),
          resolve('unit', `Accept unit (${c.claim.status})`),
        ),
  );
}

function renderIncidents(v: BoardView): void {
  renderIfChanged(els.incidents, v.incidents, () => v.incidents.map((i) => incidentCard(v, i)));
}

function incidentCard(v: BoardView, incident: Incident): HTMLElement {
  const noteInput = h('input', {
    'aria-label': `Note for ${incident.number}`,
    maxlength: 1000,
    autocomplete: 'off',
  });
  const recent = incident.timeline.slice(-6).reverse();
  return h(
    'article',
    { class: `incident-card${incident.closedAt ? ' closed' : ''}`, 'data-incident': incident.id },
    h(
      'h3',
      {},
      `${incident.number} · P${incident.priority} · ${incident.nature}`,
      incident.closedAt ? h('span', { class: 'badge' }, 'Closed') : null,
    ),
    h('p', {}, incident.address),
    h(
      'p',
      {},
      'Units: ',
      incident.unitIds.length > 0
        ? incident.unitIds.map((id) => `${id} ${v.units.find((u) => u.id === id)?.status ?? ''}`).join(', ')
        : 'none',
    ),
    h(
      'ol',
      { class: 'mini-timeline' },
      ...recent.map((e) =>
        h(
          'li',
          { 'data-testid': 'board-timeline-entry' },
          h('time', { datetime: e.at }, clock(e.at)),
          ' ',
          e.text,
          e.late ? h('span', { class: 'badge' }, 'Late') : null,
        ),
      ),
    ),
    incident.closedAt
      ? null
      : h(
          'div',
          { class: 'row' },
          h(
            'form',
            {
              class: 'inline',
              onsubmit: (e: Event) => {
                e.preventDefault();
                const text = noteInput.value.trim();
                if (!text) return;
                void send({
                  type: 'incident.note',
                  opId: newOpId(),
                  at: now(),
                  incidentId: incident.id,
                  text,
                });
              },
            },
            noteInput,
            h('button', { type: 'submit', class: 'tool' }, 'Add note'),
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'tool',
              onclick: () =>
                void send({ type: 'incident.close', opId: newOpId(), at: now(), incidentId: incident.id }),
            },
            'Close call',
          ),
        ),
  );
}

function renderLog(entries: LogEntry[]): void {
  const rows = [...entries].reverse();
  renderIfChanged(els.log, rows, () =>
    rows.map((e) =>
      h(
        'tr',
        { 'data-outcome': e.outcome },
        h('td', {}, e.seq),
        h('td', {}, clock(e.serverAt)),
        h('td', {}, e.actor),
        h('td', {}, e.type),
        h('td', {}, e.outcome, e.reason ? ` (${e.reason})` : ''),
      ),
    ),
  );
}

els.newIncident.addEventListener('submit', (event) => {
  event.preventDefault();
  const data = new FormData(els.newIncident);
  void send({
    type: 'incident.create',
    opId: newOpId(),
    at: now(),
    incidentId: newOpId(),
    nature: String(data.get('nature') ?? ''),
    address: String(data.get('address') ?? ''),
    priority: Number(data.get('priority')) as 1 | 2 | 3,
  }).then(() => els.newIncident.reset());
});

els.reset.addEventListener('click', async () => {
  if (!confirm('Reset this board to the demo data? The operation log is cleared.')) return;
  await fetch(`${api}/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-board-owner': choice.secret ?? '' },
  });
  if (!live.isLive) await reload();
});

// Only the browser that owns a board can reset it; anyone else gets a way back to their own.
els.reset.hidden = !choice.own;
if (choice.own) {
  els.boardLink.textContent = 'Share this board';
  els.boardLink.href = boardPath('/demo', board);
} else {
  els.boardLink.textContent = 'Open your own board';
  els.boardLink.href = '/dispatch';
}

initTheme(byId<HTMLButtonElement>('theme-toggle'));
markFramed();
live.start();
// If the socket cannot connect at all (blocked, or the page opened hidden), still show the board.
setTimeout(() => {
  if (!view) void reload();
}, 3000);
