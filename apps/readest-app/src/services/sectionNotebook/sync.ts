import type { SyncClient } from '@/libs/sync';
import { SYNC_NOTES_INTERVAL_SEC } from '@/services/constants';
import type { BookNote } from '@/types/book';
import type { DBBookNote } from '@/types/records';
import { transformBookNoteFromDB } from '@/utils/transform';
import { recordFromNote, recordToNote } from './codec';
import { toBatches } from './limits';
import { withNotebookSyncLock } from './storage';
import type { NotebookStore } from './store';
import type { NotebookRecord } from './types';

export type NotebookSyncClient = Pick<SyncClient, 'pullChanges' | 'pushChanges'>;

/**
 * `off`: no account, or sync is switched off: only saved on this device.
 * `waiting`: there are changes to send. `failed`: they couldn't be sent or
 * received, and are kept on this device until they can.
 */
export type NotebookSyncStatus = 'off' | 'waiting' | 'syncing' | 'synced' | 'failed';

/** How long after a failed sync it is tried again, if nothing else starts one. */
export const NOTEBOOK_RETRY_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;

type ServerState = 'live' | 'deleted';
const stateOf = ({ deletedAt }: NotebookRecord): ServerState =>
  deletedAt === undefined ? 'live' : 'deleted';

/** A sync that can't go on, as the account, the book or a setting has changed. */
class SyncChangedError extends Error {}

/**
 * Keeps the notebooks of one open book the same as on the server.
 *
 * It starts from all the server has for the book, so there is no need to keep
 * what was sent: whatever it lacks is sent, also after it went back to a
 * backup, or for another account. Records are kept on the device in any case.
 */
export class NotebookSync {
  private status: NotebookSyncStatus = 'off';
  private listeners = new Set<() => void>();
  private account: string | null = null;
  /** What the server has for `bookHash`, or null until all of it was received. */
  private server: Map<string, ServerState> | null = null;
  private bookHash: string | null = null;
  /** The server's own time for the latest item it sent. */
  private latest = 0;
  private running: Promise<boolean> | null = null;
  private runAgain = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private due = 0;
  private stopListening: (() => void) | null = null;

  constructor(
    private readonly store: NotebookStore,
    private readonly client: NotebookSyncClient,
    private readonly isEnabled: () => boolean,
  ) {}

  getStatus = (): NotebookSyncStatus => this.status;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Syncs now and, until it is stopped, whenever there is a reason to. */
  start(): void {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void this.sync();
    };
    const onOnline = () => void this.sync();
    const unsubscribe = this.store.subscribe(this.onStoreChange);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    this.stopListening = () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
    void this.sync();
  }

  /** Starts no more syncs. One can still be asked for. */
  stop(): void {
    this.stopListening?.();
    this.stopListening = null;
    this.clearTimer();
  }

  setAccount(userId: string | null): void {
    if (userId === this.account) return;
    this.account = userId;
    this.forget();
    this.refresh();
  }

  /** After a setting that sync depends on has changed. */
  refresh(): void {
    if (!this.canSync()) {
      this.clearTimer();
      this.setStatus('off');
    } else if (this.stopListening) {
      void this.sync();
    }
  }

  /**
   * Sends and receives everything; false if it couldn't. A sync asked for
   * during another runs after it.
   */
  sync(): Promise<boolean> {
    this.runAgain = true;
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(): Promise<boolean> {
    let synced = false;
    while (this.runAgain) {
      this.runAgain = false;
      this.clearTimer();
      synced = await this.runOnce();
    }
    return synced;
  }

  private async runOnce(): Promise<boolean> {
    if (!this.canSync()) {
      this.setStatus('off');
      return false;
    }
    this.setStatus('syncing');
    let synced = false;
    try {
      synced = await this.syncAll(this.account!);
    } catch (error) {
      if (error instanceof SyncChangedError) this.runAgain = true;
      else console.error('Failed to sync notebooks:', error);
    }
    if (!this.canSync()) {
      this.setStatus('off');
      return false;
    }
    if (synced) {
      this.setStatus(this.hasUnsent(true) ? 'waiting' : 'synced');
      if (this.hasUnsent(false)) this.schedule(SYNC_NOTES_INTERVAL_SEC * 1000);
    } else {
      this.setStatus('failed');
      this.schedule(NOTEBOOK_RETRY_MS);
    }
    return synced;
  }

  private async syncAll(account: string): Promise<boolean> {
    // Saves what is pending, and finds out if the book was replaced or removed.
    if (!(await this.store.receive([]))) return false;
    const bookHash = this.store.getBookHash();
    if (bookHash !== this.bookHash) {
      this.forget();
      this.bookHash = bookHash;
    }
    const checkUnchanged = () => {
      const isSame = account === this.account && bookHash === this.store.getBookHash();
      if (!isSame || !this.canSync() || !this.store.isCurrent()) throw new SyncChangedError();
    };

    const received = await withNotebookSyncLock(bookHash, async () => {
      checkUnchanged();
      const since = this.server ? Math.max(0, this.latest - DAY_MS) : 0;
      const { notes } = await this.client.pullChanges(since, 'notes', bookHash);
      checkUnchanged();
      return this.takeRows(notes, bookHash, !this.server);
    });
    if (!(await this.store.receive(received))) return false;

    const records = await this.store.startSending();
    if (!records) return false;
    const unsent = records.filter((record) => this.server?.get(record.id) !== stateOf(record));
    const notes = unsent.map((record) => recordToNote(record, bookHash));
    const answers: NotebookRecord[] = [];
    for (const batch of toBatches(notes)) {
      // Deleting all of the book's data waits for this, and is checked for.
      await withNotebookSyncLock(bookHash, async () => {
        checkUnchanged();
        const result = await this.client.pushChanges({ notes: batch });
        if (account !== this.account || bookHash !== this.bookHash) throw new SyncChangedError();
        answers.push(...this.takeRows(result.notes, bookHash, false));
      });
    }
    if (!(await this.store.receive(answers))) return false;
    return unsent.every((record) => {
      const state = this.server?.get(record.id);
      // What was deleted elsewhere meanwhile now is here too.
      return state === 'deleted' || state === stateOf(record);
    });
  }

  /** The notebook records in an answer, remembered as what the server has. */
  private takeRows(rows: unknown, bookHash: string, isAll: boolean): NotebookRecord[] {
    if (!Array.isArray(rows)) throw new Error('The server sent no notes');
    const records: NotebookRecord[] = [];
    const server = isAll || !this.server ? new Map<string, ServerState>() : this.server;
    for (const row of rows as DBBookNote[]) {
      const note: BookNote = transformBookNoteFromDB(row);
      const record = note.bookHash === bookHash ? recordFromNote(note) : null;
      if (!record) continue;
      records.push(record);
      server.set(record.id, stateOf(record));
      // Only the server stamps a live item. A deletion has the time of the
      // device it was made on: from a clock that is ahead, it would keep
      // everything sent since from being asked for.
      if (record.deletedAt === undefined) this.latest = Math.max(this.latest, note.updatedAt);
    }
    this.server = server;
    return records;
  }

  private forget() {
    this.server = null;
    this.bookHash = null;
    this.latest = 0;
  }

  private canSync = () =>
    this.account !== null && this.isEnabled() && this.store.getState().access === 'ready';

  /** Whether there is anything to send; if not `withEditing`, besides what is being typed. */
  hasUnsent(withEditing = true): boolean {
    return this.store
      .getState()
      .records.some(
        (record) =>
          this.server?.get(record.id) !== stateOf(record) &&
          (withEditing || !this.store.isEditing(record)),
      );
  }

  private onStoreChange = () => {
    if (this.running) return;
    if (!this.canSync()) {
      this.setStatus('off');
      return;
    }
    if (this.status === 'synced' && this.hasUnsent(true)) this.setStatus('waiting');
    if (this.hasUnsent(false)) this.schedule(SYNC_NOTES_INTERVAL_SEC * 1000);
  };

  /** Counted from the first change, so writing without a pause can't put it off. */
  private schedule(delay: number) {
    const due = Date.now() + delay;
    if (!this.stopListening || (this.timer && this.due <= due)) return;
    this.clearTimer();
    this.due = due;
    this.timer = setTimeout(() => void this.sync(), delay);
  }

  private clearTimer() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private setStatus(status: NotebookSyncStatus) {
    if (status === this.status) return;
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
