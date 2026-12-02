import { createItemId, decodeRecord, encodeItem } from './codec';
import {
  applyChanges,
  emptyNotebookFile,
  freezeDrafts,
  isSameFile,
  receiveRecords,
  withId,
  type NotebookChange,
  type NotebookFile,
} from './file';
import {
  canLockNotebooks,
  readGeneration,
  readNotebookFile,
  withNotebookLock,
  writeNotebookFile,
  type NotebookFs,
} from './storage';
import type { NotebookItem, NotebookRecord } from './types';

/** Counted from the first unsaved change, so writing without a pause can't put it off. */
export const NOTEBOOK_SAVE_DELAY_MS = 500;

export interface NotebookStoreState {
  /**
   * `readonly`: tabs can't take turns here. `unreadable`: the files are
   * damaged or from a newer version, and are left as they are. `removed`: all
   * of the book's data was deleted while it was open.
   */
  access: 'loading' | 'ready' | 'readonly' | 'unreadable' | 'removed';
  /** `saved` only once every change is on disk. */
  save: 'saved' | 'unsaved' | 'failed';
  /** Every record, with the changes that aren't saved yet. */
  records: NotebookRecord[];
}

type SaveResult =
  | { status: 'saved'; file: NotebookFile; renamed: Map<string, string> }
  | { status: 'removed' }
  | { status: 'moved'; to: string };

/** A change to the whole file, made along with those of items. */
interface FileUpdate {
  apply: (file: NotebookFile, renamed: Map<string, string>) => NotebookFile;
  done: (saved: boolean) => void;
}

const keyOf = ({ id, note }: NotebookRecord) => `${id}\n${note}`;

/**
 * The notebooks of one open book, in one tab. Changes show at once and are
 * saved together, into whatever other tabs have saved by then.
 */
export class NotebookStore {
  private state: NotebookStoreState = { access: 'loading', save: 'saved', records: [] };
  private listeners = new Set<() => void>();
  /** The file as this tab last read or wrote it. */
  private file = emptyNotebookFile();
  private generation: string | null = null;
  /** Changes being saved, and those made since, by item id. */
  private saving: NotebookChange[] = [];
  private pending = new Map<string, NotebookChange>();
  /**
   * What became of a record that could not be changed under its id. By id and
   * content: its id may still be in use, for another version of it.
   */
  private moved = new Map<string, NotebookRecord>();
  private updates: FileUpdate[] = [];
  private editing: NotebookRecord | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<boolean> | null = null;
  private closed = false;

  constructor(
    private readonly fs: NotebookFs,
    private bookHash: string,
  ) {}

  getState = (): NotebookStoreState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  async load(): Promise<void> {
    const read = await withNotebookLock(this.bookHash, async () => {
      this.generation = readGeneration(this.bookHash).id;
      return readNotebookFile(this.fs, this.bookHash);
    });
    if (this.closed) return;
    if (read.status === 'unreadable') {
      this.update({ access: 'unreadable' });
      return;
    }
    if (read.status === 'ok') this.file = read.file;
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    window.addEventListener('pagehide', this.onLeave);
    this.update({ access: canLockNotebooks() ? 'ready' : 'readonly' });
  }

  /**
   * Adds an item, or with `from` changes the one it was made from: a record of
   * this store's, or what `put` last returned for it. It returns the record as
   * it is now, to make the next change from, or null if nothing can be changed.
   *
   * If `from` isn't what is there any more, another tab changed or deleted it,
   * and `item` becomes another version. If it was sent, `item` replaces it.
   * Either way it goes on under another id.
   */
  put(item: NotebookItem, from: NotebookRecord | null): NotebookRecord | null {
    if (!this.canEdit()) return null;
    const source = from && this.resolve(from);
    const isEditing =
      !!source && !!this.editing && keyOf(source) === keyOf(this.resolve(this.editing));
    const record = this.putItem(item, source);
    if (isEditing) this.editing = record;
    return record;
  }

  private putItem(item: NotebookItem, source: NotebookRecord | null): NotebookRecord {
    const id = source?.id ?? item.id;
    const draft = this.encode({ ...item, id }, source);
    const adds = item.kind === 'strokes' || item.kind === 'removal';
    const shown = this.find(id);
    const isShown = shown && shown.deletedAt === undefined && (adds || shown.note === source?.note);
    const isSent = this.file.records.some((record) => record.id === id);

    if (shown ? isShown && (adds || !isSent) : !source) {
      const pending = this.pending.get(id);
      const change =
        pending?.type === 'put'
          ? pending
          : { bases: [shown?.note ?? null], nextId: createItemId() };
      this.pending.set(id, { ...change, type: 'put', draft });
      this.changed();
      // Strokes added to a drawing that was sent are in a drawing of their own.
      return this.find(isSent ? change.nextId : id) ?? draft;
    }

    const next = withId(draft, createItemId());
    if (isShown) this.setDelete(shown);
    this.pending.set(next.id, {
      type: 'put',
      draft: next,
      bases: [null],
      nextId: createItemId(),
    });
    if (source) this.moved.set(keyOf(source), next);
    this.changed();
    return next;
  }

  /** Deletes the item, unless another tab has changed it since. */
  remove(from: NotebookRecord): void {
    if (!this.canEdit()) return;
    const shown = this.getCurrent(from);
    if (!shown) return;
    this.setDelete(shown);
    this.changed();
  }

  /**
   * What a record of this store's, or one `put` returned, is now; null if
   * another tab or device has changed or deleted it since.
   */
  getCurrent(from: NotebookRecord): NotebookRecord | null {
    const { id, note } = this.resolve(from);
    const shown = this.state.records.find((record) => record.id === id);
    return shown?.deletedAt === undefined && shown?.note === note ? shown : null;
  }

  /** Whether it can still change in place: nothing was sent, as far as this tab knows. */
  isDraft(from: NotebookRecord): boolean {
    const { id } = this.resolve(from);
    return !this.file.records.some((record) => record.id === id);
  }

  /** Saves every change now; false if some of them could not be saved. */
  flush(): Promise<boolean> {
    this.flushing ??= this.saveAll().finally(() => {
      this.flushing = null;
    });
    // Something may have been added just as it ended.
    return this.flushing.then((saved) => (saved && this.hasChanges() ? this.flush() : saved));
  }

  /** The book these notebooks are saved to: another one once it is replaced. */
  getBookHash = (): string => this.bookHash;

  /** False once the book was removed or replaced, until the next save finds out. */
  isCurrent = (): boolean => readGeneration(this.bookHash).id === this.generation;

  /**
   * The text that someone is typing, or null when they stop: it isn't sent
   * meanwhile, as each version sent would stay as a deleted item. `put` keeps
   * track of it.
   */
  setEditing(record: NotebookRecord | null): void {
    this.editing = record;
    this.update({});
  }

  isEditing = (record: NotebookRecord): boolean =>
    !!this.editing && this.resolve(this.editing).id === record.id;

  /** Saves records from the server; false if they could not be saved. */
  receive(records: NotebookRecord[]): Promise<boolean> {
    return this.updateFile((file) => receiveRecords(file, records));
  }

  /**
   * Makes what there is ready to be sent, and returns all of it once that is
   * saved, or null. From then on its content can't change, even if the app is
   * closed before the server answers.
   */
  async startSending(): Promise<NotebookRecord[] | null> {
    let records: NotebookRecord[] = [];
    const saved = await this.updateFile((file, renamed) => {
      const editing = this.editing && this.resolve(this.editing).id;
      const except = editing ? [renamed.get(editing) ?? editing] : [];
      const frozen = freezeDrafts(file, new Set(except));
      ({ records } = frozen);
      return frozen;
    });
    return saved ? records : null;
  }

  /** Takes no more changes, and saves the ones there are. */
  close(): Promise<boolean> {
    this.closed = true;
    this.editing = null;
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('pagehide', this.onLeave);
    return this.flush();
  }

  private onLeave = () => void this.flush();
  private onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') void this.flush();
  };

  private canEdit = () => !this.closed && this.state.access === 'ready';

  private view = () => applyChanges(this.file, [...this.saving, ...this.pending.values()]);

  private find(id: string): NotebookRecord | undefined {
    const { drafts, records } = this.view().file;
    return drafts.find((record) => record.id === id) ?? records.find((record) => record.id === id);
  }

  private resolve(from: NotebookRecord): NotebookRecord {
    const next = this.moved.get(keyOf(from));
    return next ? this.resolve(next) : from;
  }

  /** An edit keeps the origin of what it was made from, known to its maker or not. */
  private encode(item: NotebookItem, source: NotebookRecord | null): NotebookRecord {
    const decoded = source && decodeRecord(source);
    const before = decoded?.status === 'ok' ? decoded.item : null;
    return (item.kind === 'text' || item.kind === 'quote') &&
      before?.kind === item.kind &&
      before.origin
      ? encodeItem({ ...item, origin: before.origin })
      : encodeItem(item);
  }

  private setDelete({ id, note }: NotebookRecord) {
    const pending = this.pending.get(id);
    const bases = pending?.type === 'put' ? pending.bases : [];
    this.pending.delete(id);
    this.pending.set(id, {
      type: 'delete',
      id,
      bases: [...bases, note],
      deletedAt: Date.now(),
    });
  }

  private updateFile(apply: FileUpdate['apply']): Promise<boolean> {
    if (this.state.access !== 'ready') return Promise.resolve(false);
    return new Promise((done) => {
      const update = { apply, done };
      this.updates.push(update);
      // A save that was just failing ends without it.
      const saveUntilDone = async () => {
        while (this.updates.includes(update)) await this.flush();
      };
      void saveUntilDone();
    });
  }

  private hasChanges = () => this.pending.size > 0 || this.updates.length > 0;

  private changed() {
    this.update({ save: 'unsaved' });
    this.timer ??= setTimeout(() => void this.flush(), NOTEBOOK_SAVE_DELAY_MS);
  }

  private update(changes: Partial<Omit<NotebookStoreState, 'records'>>) {
    const { records, drafts } = this.view().file;
    this.state = { ...this.state, ...changes, records: [...records, ...drafts] };
    for (const listener of this.listeners) listener();
  }

  private async saveAll(): Promise<boolean> {
    while (this.hasChanges()) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      const before = this.file;
      const { updates } = this;
      this.saving = [...this.pending.values()];
      this.pending = new Map();
      this.updates = [];
      const settle = (saved: boolean) => {
        for (const { done } of [...updates, ...(saved ? [] : this.updates.splice(0))]) done(saved);
      };
      try {
        const result = await withNotebookLock(this.bookHash, () => this.save(updates));
        if (result.status === 'moved') {
          this.followTo(result.to);
          this.updates.unshift(...updates);
          continue;
        }
        if (result.status === 'removed') {
          this.dropAll();
          settle(false);
          return false;
        }
        const saved = this.saving;
        this.file = result.file;
        this.saving = [];
        this.rename(result.renamed, saved);
        this.followPending();
      } catch (error) {
        console.error('Failed to save the notebooks:', error);
        this.takeBack();
        this.update({ save: this.pending.size ? 'failed' : 'saved' });
        settle(false);
        return false;
      }
      const save = this.pending.size ? 'unsaved' : 'saved';
      if (save !== this.state.save || !isSameFile(before, this.file)) this.update({ save });
      settle(true);
    }
    return this.state.access !== 'removed';
  }

  /** Under the lock. */
  private async save(updates: FileUpdate[]): Promise<SaveResult> {
    const { id, movedTo } = readGeneration(this.bookHash);
    if (id !== this.generation) {
      return movedTo ? { status: 'moved', to: movedTo } : { status: 'removed' };
    }
    const read = await readNotebookFile(this.fs, this.bookHash);
    // Not deleted on purpose, which changes the generation: write it whole.
    const current = read.status === 'ok' ? read.file : this.file;
    const { file: changed, renamed } = this.saving.length
      ? applyChanges(current, this.saving)
      : { file: current, renamed: new Map<string, string>() };
    const file = updates.reduce((next, { apply }) => apply(next, renamed), changed);
    if (read.status === 'unreadable' || file !== current) {
      await writeNotebookFile(this.fs, this.bookHash, file, read);
    }
    return { status: 'saved', file, renamed };
  }

  /**
   * What was changed during a save may go on under another id after it, if it
   * was made ready to be sent or deleted elsewhere.
   */
  private followPending() {
    const { file, renamed } = this.view();
    for (const change of this.pending.values()) {
      const to = change.type === 'put' && renamed.get(change.draft.id);
      const shown = to && file.drafts.find(({ id }) => id === to);
      if (change.type === 'put' && shown) this.moved.set(keyOf(change.draft), shown);
    }
  }

  private followTo(bookHash: string) {
    this.takeBack();
    this.bookHash = bookHash;
    const { id, movedTo } = readGeneration(bookHash);
    // If it has moved on since, the next save has to follow it again.
    this.generation = movedTo ? null : id;
  }

  private dropAll() {
    this.saving = [];
    this.pending.clear();
    this.file = emptyNotebookFile();
    this.update({ access: 'removed' });
  }

  /** Items saved under another id go on there, with what changed meanwhile. */
  private rename(renamed: Map<string, string>, changes: NotebookChange[]) {
    for (const change of changes) {
      if (change.type !== 'put') continue;
      const { id } = change.draft;
      const to = renamed.get(id);
      const saved = this.file.drafts.find((record) => record.id === to);
      if (!to || !saved) continue;
      this.moved.set(keyOf(change.draft), saved);

      const since = this.pending.get(id);
      if (!since) continue;
      this.pending.delete(id);
      const bases = [saved.note];
      if (since.type === 'delete') {
        this.pending.set(to, { ...since, id: to, bases });
      } else {
        const draft = withId(since.draft, to);
        this.moved.set(keyOf(since.draft), draft);
        this.pending.set(to, { ...since, draft, bases });
      }
    }
  }

  /**
   * Puts the changes of a failed save back, before those made since. One copy
   * of the file may have been written: what it would hold is ours as well.
   */
  private takeBack() {
    const changes = new Map<string, NotebookChange>();
    for (const change of this.saving) {
      changes.set(change.type === 'put' ? change.draft.id : change.id, change);
    }
    for (const [id, change] of this.pending) {
      const before = changes.get(id);
      if (before?.type !== 'put') {
        changes.set(id, change);
        continue;
      }
      const bases = [...new Set([...before.bases, before.draft.note, ...change.bases])];
      changes.set(
        id,
        change.type === 'put' ? { ...change, bases, nextId: before.nextId } : { ...change, bases },
      );
    }
    this.pending = new Map(
      [...changes].map(([id, change]) => [
        id,
        change.type === 'put' && !change.bases.includes(change.draft.note)
          ? { ...change, bases: [...change.bases, change.draft.note] }
          : change,
      ]),
    );
    this.saving = [];
  }
}
