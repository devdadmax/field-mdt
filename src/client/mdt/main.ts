import {
  type BoardView,
  type Conflict,
  FIELD_STATUSES,
  type FieldStatus,
  INCIDENT_STATUSES,
  type LiveMessage,
  type Op,
  STATUS_LABELS,
  type UnitSnapshot,
} from '../../shared/protocol';
import { chooseBoard } from '../board';
import { LiveSocket, socketUrl } from '../live';
import { noteOp, resolveOp, statusOp } from '../sync/actions';
import { type MdtView, project, type ViewEntry } from '../sync/project';
import { requestBackgroundSync, SyncScheduler } from '../sync/scheduler';
import { type Notice, Store, type SyncState } from '../sync/store';
import type { SyncOutcome } from '../sync/sync';
import { byId, clock, h, initTheme, markFramed, renderIfChanged } from '../ui/dom';

const QUICK_NOTES = [
  'Patient contact',
  'Need law enforcement',
  'Need additional unit',
  'Staging, scene not secure',
  'Cancelled, no patient',
];

/** Statuses that take a unit off its call get a second tap, so a glove brush cannot clear a call. */
const CONFIRM_WHEN_ASSIGNED: readonly FieldStatus[] = ['AVL', 'OOS'];
const CONFIRM_WINDOW_MS = 4000;

const els = {
  unitLabel: byId('unit-label'),
  conn: byId('conn'),
  deadZone: byId<HTMLButtonElement>('dead-zone'),
  signon: byId('signon'),
  signonHelp: byId('signon-help'),
  unitList: byId('unit-list'),
  waiting: byId('waiting'),
  mdt: byId('mdt'),
  conflicts: byId('conflicts'),
  incident: byId('incident'),
  statusButtons: byId('status-buttons'),
  notes: byId('notes'),
  quickNotes: byId('quick-notes'),
  noteForm: byId<HTMLFormElement>('note-form'),
  noteText: byId<HTMLTextAreaElement>('note-text'),
  timeline: byId('timeline'),
  notices: byId('notices'),
  signOff: byId<HTMLButtonElement>('sign-off'),
  boardLabel: byId('board-label'),
  announcer: byId('announcer'),
};

let store: Store;
let scheduler: SyncScheduler | null = null;
let live: LiveSocket | null = null;
/** Board and unit this terminal is signed on to, for the live socket URL. */
let signedOn: { board: string; unitId: string } | null = null;
let view: MdtView | null = null;
let armed: { status: FieldStatus; timer: ReturnType<typeof setTimeout> } | null = null;
let lastOutcome: SyncOutcome | null = null;
let shownConflicts = '';
const statusButtons = new Map<FieldStatus, HTMLButtonElement>();

function announce(text: string): void {
  // Clearing first makes screen readers repeat identical consecutive messages.
  els.announcer.textContent = '';
  requestAnimationFrame(() => {
    els.announcer.textContent = text;
  });
}

async function main(): Promise<void> {
  initTheme(byId<HTMLButtonElement>('theme-toggle'));
  markFramed();
  store = await Store.open();
  registerServiceWorker();
  buildStaticControls();

  const { board } = await chooseBoard();
  const unit = new URLSearchParams(location.search).get('unit');
  const config = await store.getConfig();
  if (config) {
    // A link that names a different board or unit (the demo page does) signs on to it,
    // but only if nothing is queued: queued ops belong to the current unit.
    const switchTo = unit && (config.board !== board || config.unitId !== unit);
    if (switchTo && (await store.signOff())) await store.setConfig({ board, unitId: unit });
    await startTerminal();
    return;
  }
  if (unit) {
    await store.setConfig({ board, unitId: unit });
    await startTerminal();
    return;
  }
  await showSignOn(board);
}

function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator) || import.meta.env.DEV) return;
  navigator.serviceWorker.register('/sw.js').catch((err: unknown) => {
    console.warn('service worker registration failed', err);
  });
  navigator.serviceWorker.addEventListener('message', (event: MessageEvent<{ type?: string }>) => {
    if (event.data?.type === 'synced') void refresh();
  });
}

async function showSignOn(board: string): Promise<void> {
  els.signon.hidden = false;
  els.mdt.hidden = true;
  els.deadZone.hidden = true;
  els.unitList.replaceChildren(h('p', {}, 'Loading units…'));
  let units: BoardView['units'];
  try {
    const res = await fetch(`/api/boards/${encodeURIComponent(board)}/board`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    units = ((await res.json()) as BoardView).units;
  } catch {
    els.unitList.replaceChildren(
      h('p', { class: 'warning' }, 'No connection. Sign-on needs the board once.'),
      h('button', { type: 'button', class: 'big', onclick: () => void showSignOn(board) }, 'Try again'),
    );
    return;
  }
  els.unitList.replaceChildren(
    ...units.map((u) =>
      h(
        'button',
        {
          type: 'button',
          class: 'big unit-choice',
          onclick: async () => {
            await store.setConfig({ board, unitId: u.id });
            els.signon.hidden = true;
            await startTerminal();
          },
        },
        h('span', { class: 'code' }, u.id),
        h('span', {}, `${u.callsign} · ${u.kind}`),
      ),
    ),
  );
}

async function startTerminal(): Promise<void> {
  els.signon.hidden = true;
  els.deadZone.hidden = false;
  signedOn = await store.getConfig();
  live = new LiveSocket({
    url: () =>
      signedOn
        ? socketUrl(
            `/api/boards/${encodeURIComponent(signedOn.board)}/units/${encodeURIComponent(signedOn.unitId)}/ws`,
          )
        : null,
    onMessage: (data) => void onPush(data),
    onChange: (isLive) => {
      scheduler?.liveChanged();
      if (isLive) void store.pendingCount().then((n) => n > 0 && scheduler?.kick());
      void refresh();
    },
  });
  scheduler = new SyncScheduler({
    store,
    isLive: () => live?.isLive ?? false,
    onResult: (outcome) => {
      lastOutcome = outcome;
      void refresh();
    },
  });
  if (await store.getDeadZone()) live.pause();
  scheduler.start();
  live.start();
  window.addEventListener('online', () => void refresh());
  window.addEventListener('offline', () => void refresh());
  void refresh();
}

/** A snapshot pushed by the board. See Store.receiveSnapshot for when it is taken as is. */
async function onPush(data: string): Promise<void> {
  let message: LiveMessage;
  try {
    message = JSON.parse(data) as LiveMessage;
  } catch {
    return;
  }
  if (message.type !== 'unit') return;
  const result = await store.receiveSnapshot(message.snapshot);
  if (result === 'applied') {
    lastOutcome = { kind: 'synced', sent: 0 };
    await store.setSyncState({ ...(await store.getSyncState()), lastSuccessAt: new Date().toISOString() });
    await refresh();
  } else if (result === 'pending' || result === 'stale') {
    // Queued ops or an older snapshot: a sync round reconciles both properly.
    scheduler?.nudge();
  }
}

function buildStaticControls(): void {
  for (const status of FIELD_STATUSES) {
    const button = h(
      'button',
      {
        type: 'button',
        class: `status-btn status-${status}`,
        'data-status': status,
        'aria-pressed': 'false',
        onclick: () => void onStatus(status),
      },
      h('span', { class: 'code', 'aria-hidden': 'true' }, status),
      h('span', { class: 'label' }, STATUS_LABELS[status]),
      h('span', { class: 'hint' }),
    );
    statusButtons.set(status, button);
    els.statusButtons.append(button);
  }

  for (const text of QUICK_NOTES) {
    els.quickNotes.append(
      h('button', { type: 'button', class: 'chip', onclick: () => void addNote(text) }, text),
    );
  }

  els.noteForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = els.noteText.value.trim();
    if (!text) {
      announce('Type a note first.');
      els.noteText.focus();
      return;
    }
    void addNote(text).then(() => {
      els.noteText.value = '';
    });
  });

  els.deadZone.addEventListener('click', async () => {
    const on = !(await store.getDeadZone());
    await store.setDeadZone(on);
    announce(on ? 'Dead zone on. Changes will queue on this device.' : 'Dead zone off. Syncing.');
    if (on) live?.pause();
    await refresh();
    if (!on) {
      scheduler?.kick();
      live?.resume();
    }
  });

  els.signOff.addEventListener('click', async () => {
    if (!(await store.signOff())) {
      announce('Cannot sign off while changes are still queued. Get a signal first.');
      return;
    }
    scheduler?.stop();
    live?.stop();
    location.reload();
  });
}

async function enqueue(op: Op, message: string): Promise<void> {
  await store.enqueue(op);
  announce(message);
  await refresh();
  scheduler?.kick();
  void requestBackgroundSync();
}

async function onStatus(status: FieldStatus): Promise<void> {
  if (!view) return;
  const button = statusButtons.get(status);
  if (button?.getAttribute('aria-disabled') === 'true') {
    announce(`${STATUS_LABELS[status]} needs an assigned call.`);
    return;
  }
  if (view.unit.status === status) return;
  if (view.incident && CONFIRM_WHEN_ASSIGNED.includes(status) && armed?.status !== status) {
    if (armed) clearTimeout(armed.timer);
    armed = {
      status,
      timer: setTimeout(() => {
        armed = null;
        renderStatusButtons();
      }, CONFIRM_WINDOW_MS),
    };
    renderStatusButtons();
    announce(`Tap ${STATUS_LABELS[status]} again to clear from ${view.incident.number}.`);
    return;
  }
  if (armed) clearTimeout(armed.timer);
  armed = null;
  await enqueue(statusOp(view, status), `${STATUS_LABELS[status]}. Saved on this device.`);
}

async function addNote(text: string): Promise<void> {
  if (!view?.incident) {
    announce('Notes need an assigned call.');
    return;
  }
  await enqueue(noteOp(view.incident.id, text), 'Note saved on this device.');
}

let refreshing: Promise<void> | null = null;
let refreshAgain = false;

/** Re-reads local state and re-renders. Coalesces overlapping calls. */
async function refresh(): Promise<void> {
  if (refreshing) {
    refreshAgain = true;
    return refreshing;
  }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      const [config, snapshot, pending, deadZone, notices, syncState] = await Promise.all([
        store.getConfig(),
        store.getSnapshot(),
        store.pending(),
        store.getDeadZone(),
        store.getNotices(),
        store.getSyncState(),
      ]);
      if (!config) return;
      els.boardLabel.textContent = `Board: ${config.board}`;
      renderConnection(pending.length, deadZone, syncState);
      els.deadZone.setAttribute('aria-pressed', String(deadZone));
      if (!snapshot || snapshot.unit.id !== config.unitId) {
        els.waiting.hidden = false;
        els.mdt.hidden = true;
        els.unitLabel.textContent = config.unitId;
        continue;
      }
      els.waiting.hidden = true;
      els.mdt.hidden = false;
      view = project(snapshot, pending);
      render(view, snapshot, notices);
    } while (refreshAgain);
  })();
  try {
    await refreshing;
  } finally {
    refreshing = null;
  }
}

/** Failures the crew can act on get their own wording; anything else reads as no connection. */
const FAILURE_LABELS: Record<string, string> = {
  board_full: 'Board full, reset it from dispatch',
  rate_limited: 'Too many requests, retrying',
};

function renderConnection(pending: number, deadZone: boolean, sync: SyncState): void {
  const online = navigator.onLine && !deadZone;
  const failure =
    lastOutcome?.kind === 'failed'
      ? lastOutcome.error
      : sync.lastError && !sync.lastSuccessAt
        ? sync.lastError
        : null;
  let state: 'deadzone' | 'offline' | 'failing' | 'sending' | 'synced';
  if (deadZone) state = 'deadzone';
  else if (!navigator.onLine) state = 'offline';
  else if (failure) state = 'failing';
  else if (pending > 0) state = 'sending';
  else state = 'synced';

  const label: Record<typeof state, string> = {
    deadzone: 'Dead zone (simulated)',
    offline: 'No signal',
    failing: FAILURE_LABELS[failure ?? ''] ?? 'No connection, retrying',
    sending: 'Sending',
    synced: 'Synced',
  };
  const queued = pending > 0 ? `${pending} queued` : online ? '' : 'Nothing queued';
  const last = sync.lastSuccessAt ? `Last sync ${clock(sync.lastSuccessAt)}` : 'Not synced yet';
  els.conn.dataset.state = state;
  renderIfChanged(els.conn, [label[state], queued, last], () => [
    h('span', { class: 'conn-icon', 'aria-hidden': 'true' }),
    h('span', { class: 'conn-label', 'data-testid': 'conn-state' }, label[state]),
    queued ? h('span', { class: 'conn-queued', 'data-testid': 'queued' }, queued) : null,
    h('span', { class: 'conn-last' }, last),
  ]);
}

function render(v: MdtView, snapshot: UnitSnapshot, notices: Notice[]): void {
  els.unitLabel.textContent = `${v.unit.callsign} · ${v.unit.status}`;
  renderConflicts(v.conflicts, snapshot);
  renderIncident(v);
  renderStatusButtons();
  els.notes.hidden = !v.incident;
  renderTimeline(v.timeline);
  renderNotices(notices);
}

function renderConflicts(conflicts: Conflict[], snapshot: UnitSnapshot): void {
  const label = (id: string | null): string => {
    if (!id) return 'no call';
    const ref = snapshot.refs[id];
    return ref ? `${ref.number} (${ref.nature})` : 'another call';
  };
  const ids = conflicts.map((c) => c.id).join(',');
  if (ids && ids !== shownConflicts) {
    // A new conflict may arrive while the crew is scrolled down to the notes.
    requestAnimationFrame(() => els.conflicts.firstElementChild?.scrollIntoView({ block: 'start' }));
  }
  shownConflicts = ids;
  renderIfChanged(els.conflicts, conflicts, () =>
    conflicts.map((c) => {
      const choose = (choice: 'board' | 'unit' | 'ack', text: string) =>
        h(
          'button',
          {
            type: 'button',
            class: 'big',
            onclick: () => void enqueue(resolveOp(c.id, choice), 'Choice saved on this device.'),
          },
          text,
        );
      if (c.kind === 'reassigned') {
        return h(
          'section',
          { class: 'conflict', role: 'alert', 'data-testid': 'conflict' },
          h('h2', {}, 'Dispatch changed your assignment'),
          h(
            'p',
            {},
            `While you were offline, dispatch moved you to ${label(c.board.incidentId)}. `,
            `Your ${STATUS_LABELS[c.claim.status]} for ${label(c.incidentId)} (sent ${clock(c.claim.deviceAt)}) `,
            'was logged on that call but not applied.',
          ),
          choose('ack', 'Got it'),
        );
      }
      return h(
        'section',
        { class: 'conflict', role: 'alert', 'data-testid': 'conflict' },
        h('h2', {}, 'Status disagreement'),
        h(
          'p',
          {},
          `The board has you ${STATUS_LABELS[c.board.status]}. `,
          `You reported ${STATUS_LABELS[c.claim.status]} at ${clock(c.claim.deviceAt)}. Which is right?`,
        ),
        h(
          'div',
          { class: 'choice-row' },
          choose('board', `Board: ${STATUS_LABELS[c.board.status]}`),
          choose('unit', `Mine: ${STATUS_LABELS[c.claim.status]}`),
        ),
      );
    }),
  );
}

function renderIncident(v: MdtView): void {
  const incident = v.incident;
  renderIfChanged(
    els.incident,
    incident
      ? [
          incident.id,
          incident.number,
          incident.nature,
          incident.address,
          incident.priority,
          incident.closedAt,
          v.partners,
        ]
      : null,
    () => {
      if (!incident) {
        return [
          h('h2', { id: 'incident-heading' }, 'No assigned call'),
          h('p', { class: 'muted' }, 'New assignments appear here when dispatch sends them.'),
        ];
      }
      return [
        h(
          'h2',
          { id: 'incident-heading', class: 'incident-heading' },
          h('span', { class: `priority p${incident.priority}` }, `P${incident.priority}`),
          h('span', { 'data-testid': 'incident-number' }, incident.number),
        ),
        h('p', { class: 'nature' }, incident.nature),
        h('p', { class: 'address', 'data-testid': 'incident-address' }, incident.address),
        v.partners.length > 0
          ? h(
              'p',
              { class: 'partners' },
              'Also assigned: ',
              v.partners.map((p) => `${p.callsign} (${p.status})`).join(', '),
            )
          : null,
      ];
    },
  );
}

function renderStatusButtons(): void {
  if (!view) return;
  for (const [status, button] of statusButtons) {
    const current = view.unit.status === status;
    const needsIncident = INCIDENT_STATUSES.includes(status) && !view.incident;
    button.setAttribute('aria-pressed', String(current));
    button.setAttribute('aria-disabled', String(needsIncident));
    button.classList.toggle('armed', armed?.status === status);
    const hint = button.querySelector('.hint');
    if (hint) {
      hint.textContent = current
        ? 'Current'
        : armed?.status === status
          ? 'Tap again to clear call'
          : needsIncident
            ? 'Needs a call'
            : '';
    }
  }
}

function renderTimeline(entries: ViewEntry[]): void {
  const ordered = [...entries].reverse();
  renderIfChanged(els.timeline, ordered, () =>
    ordered.length === 0
      ? [h('li', { class: 'muted' }, 'Nothing logged yet.')]
      : ordered.map((e) =>
          h(
            'li',
            { class: `entry entry-${e.kind}${e.pending ? ' pending' : ''}`, 'data-testid': 'timeline-entry' },
            h('time', { datetime: e.at }, clock(e.at)),
            h('span', { class: 'entry-text' }, e.text),
            e.pending ? h('span', { class: 'badge queued-badge' }, 'Queued') : null,
            e.late ? h('span', { class: 'badge' }, 'Late') : null,
          ),
        ),
  );
}

function renderNotices(notices: Notice[]): void {
  renderIfChanged(els.notices, notices, () =>
    notices.map((n) =>
      h(
        'div',
        { class: 'notice', role: 'status' },
        h('p', {}, h('time', { datetime: n.at }, clock(n.at)), ' ', n.text),
        h(
          'button',
          {
            type: 'button',
            class: 'tool',
            onclick: async () => {
              await store.dismissNotice(n.id);
              await refresh();
            },
          },
          'Dismiss',
        ),
      ),
    ),
  );
}

void main();
