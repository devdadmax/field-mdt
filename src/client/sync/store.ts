/**
 * Device-side persistence. Every user action lands in the outbox before
 * anything touches the network, so a reload, a crash or a dead battery
 * between tap and sync loses nothing.
 */
import { type DBSchema, type IDBPDatabase, openDB } from 'idb';
import type { Op, OpResult, UnitSnapshot } from '../../shared/protocol';

export interface OutboxRecord {
  n?: number;
  op: Op;
  enqueuedAt: string;
}

export interface DeviceConfig {
  board: string;
  unitId: string;
}

export interface Notice {
  id: string;
  at: string;
  text: string;
}

/**
 * What happened to a pushed snapshot: stored; held back because ops are
 * queued; older than the stored one (a reordered message, or the board was
 * reset); or for a different board or unit than this device is signed on to.
 */
export type PushResult = 'applied' | 'pending' | 'stale' | 'other';

export interface SyncState {
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

interface MdtSchema extends DBSchema {
  outbox: { key: number; value: OutboxRecord; indexes: { opId: string } };
  meta: {
    key: string;
    value: DeviceConfig | UnitSnapshot | Notice[] | SyncState | boolean | null;
  };
}

export const DB_NAME = 'field-mdt';
const MAX_NOTICES = 20;

export class Store {
  private constructor(private readonly db: IDBPDatabase<MdtSchema>) {}

  static async open(name = DB_NAME): Promise<Store> {
    const db = await openDB<MdtSchema>(name, 1, {
      upgrade(db) {
        const outbox = db.createObjectStore('outbox', { keyPath: 'n', autoIncrement: true });
        outbox.createIndex('opId', 'op.opId', { unique: true });
        db.createObjectStore('meta');
      },
    });
    return new Store(db);
  }

  close(): void {
    this.db.close();
  }

  async enqueue(op: Op, now = new Date().toISOString()): Promise<void> {
    await this.db.add('outbox', { op, enqueuedAt: now });
  }

  /** Pending ops in the order they were taken. */
  async pending(limit?: number): Promise<Op[]> {
    const records = await this.db.getAll('outbox', undefined, limit);
    return records.map((r) => r.op);
  }

  async pendingCount(): Promise<number> {
    return this.db.count('outbox');
  }

  /**
   * Removes acknowledged ops and stores the new snapshot in one transaction,
   * so the view (snapshot + pending) never counts an op twice or drops one.
   */
  async acknowledge(results: OpResult[], snapshot: UnitSnapshot, notices: Notice[]): Promise<void> {
    const tx = this.db.transaction(['outbox', 'meta'], 'readwrite');
    const outbox = tx.objectStore('outbox');
    const meta = tx.objectStore('meta');
    for (const result of results) {
      const key = await outbox.index('opId').getKey(result.opId);
      if (key !== undefined) await outbox.delete(key);
    }
    await meta.put(snapshot, 'snapshot');
    if (notices.length > 0) {
      const existing = ((await meta.get('notices')) as Notice[] | undefined) ?? [];
      await meta.put([...notices, ...existing].slice(0, MAX_NOTICES), 'notices');
    }
    await tx.done;
  }

  /**
   * Takes a snapshot the board pushed over the live socket. It is stored
   * only when it cannot hide anything: the outbox is empty (otherwise the
   * snapshot plus pending ops could count an op the board already applied
   * twice; the next sync round brings a snapshot anyway) and it is not older
   * than the one already stored. Checked and written in one transaction, so
   * a tap or a sync round cannot slip in between.
   */
  async receiveSnapshot(snapshot: UnitSnapshot): Promise<PushResult> {
    const tx = this.db.transaction(['outbox', 'meta'], 'readwrite');
    const meta = tx.objectStore('meta');
    const config = (await meta.get('config')) as DeviceConfig | undefined;
    let result: PushResult;
    if (config?.board !== snapshot.board || config.unitId !== snapshot.unit.id) {
      result = 'other';
    } else if ((await tx.objectStore('outbox').count()) > 0) {
      result = 'pending';
    } else {
      const current = (await meta.get('snapshot')) as UnitSnapshot | undefined;
      if (current && current.head > snapshot.head) {
        result = 'stale';
      } else {
        await meta.put(snapshot, 'snapshot');
        result = 'applied';
      }
    }
    await tx.done;
    return result;
  }

  async getConfig(): Promise<DeviceConfig | null> {
    return ((await this.db.get('meta', 'config')) as DeviceConfig | undefined) ?? null;
  }

  async setConfig(config: DeviceConfig): Promise<void> {
    await this.db.put('meta', config, 'config');
  }

  /** Forgets the unit. Refuses while ops are queued, because they would be orphaned. */
  async signOff(): Promise<boolean> {
    const tx = this.db.transaction(['outbox', 'meta'], 'readwrite');
    if ((await tx.objectStore('outbox').count()) > 0) {
      await tx.done;
      return false;
    }
    const meta = tx.objectStore('meta');
    await Promise.all([meta.delete('config'), meta.delete('snapshot'), meta.delete('notices')]);
    await tx.done;
    return true;
  }

  async getSnapshot(): Promise<UnitSnapshot | null> {
    return ((await this.db.get('meta', 'snapshot')) as UnitSnapshot | undefined) ?? null;
  }

  async getDeadZone(): Promise<boolean> {
    return (await this.db.get('meta', 'deadZone')) === true;
  }

  async setDeadZone(on: boolean): Promise<void> {
    await this.db.put('meta', on, 'deadZone');
  }

  async getNotices(): Promise<Notice[]> {
    return ((await this.db.get('meta', 'notices')) as Notice[] | undefined) ?? [];
  }

  async dismissNotice(id: string): Promise<void> {
    const notices = await this.getNotices();
    await this.db.put(
      'meta',
      notices.filter((n) => n.id !== id),
      'notices',
    );
  }

  async getSyncState(): Promise<SyncState> {
    return (
      ((await this.db.get('meta', 'sync')) as SyncState | undefined) ?? {
        lastAttemptAt: null,
        lastSuccessAt: null,
        lastError: null,
      }
    );
  }

  async setSyncState(state: SyncState): Promise<void> {
    await this.db.put('meta', state, 'sync');
  }
}
