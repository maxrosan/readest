import { v4 as uuidv4 } from 'uuid';
import type { FileSystem } from '@/types/system';
import { parseNotebookFile, type NotebookFile } from './file';

export type NotebookFs = Pick<FileSystem, 'readFile' | 'writeFile' | 'exists'>;

export type NotebookRead =
  | { status: 'missing' }
  | { status: 'ok'; file: NotebookFile; from: 'main' | 'backup' }
  /** There is something there, but neither copy of it can be read. */
  | { status: 'unreadable' };

export const getNotebookFilename = (bookHash: string) => `${bookHash}/notebooks.json`;
export const getNotebookBackupFilename = (bookHash: string) =>
  `${getNotebookFilename(bookHash)}.bak`;

/** Any copy of a book's notebooks, by its name in the book's folder. */
export const isNotebookFilename = (name: string): boolean =>
  /^notebooks(\.damaged-[\w-]+)?\.json(\.bak)?$/.test(name);

const readText = async (fs: NotebookFs, path: string): Promise<string | null> => {
  try {
    return (await fs.readFile(path, 'Books', 'text')) as string;
  } catch {
    return null;
  }
};

/**
 * Reads both copies before asking whether they exist: on some platforms a
 * failed check also answers that they don't, and notebooks taken for missing
 * would be replaced by empty ones.
 */
export const readNotebookFile = async (fs: NotebookFs, bookHash: string): Promise<NotebookRead> => {
  const copies = [
    { from: 'main', path: getNotebookFilename(bookHash) },
    { from: 'backup', path: getNotebookBackupFilename(bookHash) },
  ] as const;
  let found = false;
  for (const { from, path } of copies) {
    const text = await readText(fs, path);
    const file = text === null ? null : parseNotebookFile(text);
    if (file) return { status: 'ok', file, from };
    found ||= text !== null || (await fs.exists(path, 'Books'));
  }
  return found ? { status: 'unreadable' } : { status: 'missing' };
};

/**
 * Writes both copies, the good one last: whenever this is cut short, one of
 * them can be read. `previous` is what `readNotebookFile` found.
 */
export const writeNotebookFile = async (
  fs: NotebookFs,
  bookHash: string,
  file: NotebookFile,
  previous: NotebookRead,
): Promise<void> => {
  if (previous.status === 'unreadable') throw new Error('The notebooks file can not be read');
  const main = getNotebookFilename(bookHash);
  const backup = getNotebookBackupFilename(bookHash);
  const fromBackup = previous.status === 'ok' && previous.from === 'backup';
  const text = JSON.stringify(file);
  for (const path of fromBackup ? [main, backup] : [backup, main]) {
    await fs.writeFile(path, 'Books', text);
  }
};

/** Whether tabs and windows can take turns; without that, none may edit. */
export const canLockNotebooks = (): boolean => !!globalThis.navigator?.locks;

/**
 * Runs `task` while no other tab or window reads or changes the notebooks of
 * these books. Locks are taken in one order everywhere, so two tabs never wait
 * for each other, and can't be taken again inside `task`. Without locks
 * nothing can be edited, so there is nothing to wait for.
 */
export const withNotebookLock = <T>(
  bookHashes: string | string[],
  task: () => Promise<T>,
): Promise<T> => {
  if (!canLockNotebooks()) return task();
  const names = [...new Set([bookHashes].flat())].sort();
  return names.reduceRight<() => Promise<T>>(
    (next, hash) => () => navigator.locks.request(`readest-notebooks-${hash}`, next) as Promise<T>,
    task,
  )();
};

/**
 * Runs `task`, which exchanges notebooks with the server, in one tab at a
 * time. It is a lock of its own, so that saving never waits for the network.
 * Inside it `withNotebookLock` can be used, but not the other way around.
 */
export const withNotebookSyncLock = <T>(bookHash: string, task: () => Promise<T>): Promise<T> =>
  canLockNotebooks()
    ? (navigator.locks.request(`readest-notebooks-sync-${bookHash}`, task) as Promise<T>)
    : task();

/**
 * Tells the tabs that have a book open that its notebooks were deleted, or
 * moved to another hash. It is read and changed only under the lock: a tab
 * whose generation is no longer the current one must not save to this book.
 */
export interface NotebookGeneration {
  id: string | null;
  movedTo?: string;
}

const generationKey = (bookHash: string) => `readest-notebooks-generation-${bookHash}`;

export const readGeneration = (bookHash: string): NotebookGeneration => {
  const stored = globalThis.localStorage?.getItem(generationKey(bookHash));
  return stored ? (JSON.parse(stored) as NotebookGeneration) : { id: null };
};

const writeGeneration = (bookHash: string, generation: NotebookGeneration) =>
  globalThis.localStorage?.setItem(generationKey(bookHash), JSON.stringify(generation));

export const markNotebooksRemoved = (bookHash: string): void => {
  writeGeneration(bookHash, { id: uuidv4() });
};

export const markNotebooksMoved = (from: string, to: string): void => {
  writeGeneration(from, { id: uuidv4(), movedTo: to });
  // Back where they once moved from: tabs must not be sent away again.
  if (readGeneration(to).movedTo) globalThis.localStorage?.removeItem(generationKey(to));
};
