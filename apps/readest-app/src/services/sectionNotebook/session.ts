import { adoptNotebooks } from './lifecycle';
import type { NotebookFs } from './storage';
import { NotebookStore } from './store';
import { NotebookSync, type NotebookSyncClient } from './sync';

/** The notebooks of an open book, shared by all its views in this window. */
export interface NotebookSession {
  store: NotebookStore;
  sync: NotebookSync;
}

interface OpenSession extends NotebookSession {
  users: number;
  opening: Promise<void>;
}

const sessions = new Map<string, OpenSession>();

export const getNotebookSession = (bookHash: string): NotebookSession | undefined =>
  sessions.get(bookHash);

const sessionListeners = new Set<() => void>();
const sessionsChanged = () => {
  for (const listener of sessionListeners) listener();
};

/** Told when a book's notebooks open or close. */
export const subscribeNotebookSessions = (listener: () => void): (() => void) => {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
};

const close = async ({ store, sync, opening }: OpenSession) => {
  sync.stop();
  const closed = store.close();
  await opening;
  await closed;
  if (sync.hasUnsent()) await sync.sync();
};

/**
 * Opens a book's notebooks, or shares them if they are open. Every call needs
 * one of the function returned, which closes them after the last: what is
 * left is then saved and sent.
 *
 * `replaced` are the hashes of files that this book's has replaced, perhaps on
 * another device: their notebooks become its own.
 */
export const openNotebooks = (
  fs: NotebookFs,
  bookHash: string,
  options: {
    replaced: string[];
    client: NotebookSyncClient;
    isEnabled: () => boolean;
    userId: string | null;
  },
): { session: NotebookSession; release: () => void } => {
  let session = sessions.get(bookHash);
  if (!session) {
    const store = new NotebookStore(fs, bookHash);
    const sync = new NotebookSync(store, options.client, options.isEnabled);
    const open = async () => {
      await adoptNotebooks(fs, options.replaced, bookHash);
      await store.load();
      if (sessions.get(bookHash)?.store === store) sync.start();
    };
    const opening = open().catch((error) => {
      console.error('Failed to open the notebooks:', error);
    });
    session = { store, sync, users: 0, opening };
    sessions.set(bookHash, session);
    sessionsChanged();
  }
  const opened = session;
  opened.users++;
  opened.sync.setAccount(options.userId);

  let isReleased = false;
  const release = () => {
    if (isReleased) return;
    isReleased = true;
    opened.users--;
    if (opened.users) return;
    sessions.delete(bookHash);
    sessionsChanged();
    void close(opened);
  };
  return { session: opened, release };
};
