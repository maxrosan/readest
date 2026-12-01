import type { FileSystem } from '@/types/system';
import { emptyNotebookFile, mergeNotebookFiles, parseNotebookFile } from './file';
import {
  getNotebookBackupFilename,
  getNotebookFilename,
  isNotebookFilename,
  markNotebooksMoved,
  markNotebooksRemoved,
  readNotebookFile,
  withNotebookLock,
  withNotebookSyncLock,
  writeNotebookFile,
  type NotebookFs,
} from './storage';

/**
 * What happens to a book's notebooks when the book itself is replaced, merged
 * with a duplicate, restored or deleted. All of it waits for tabs that are
 * saving, and they wait for it.
 */
export type NotebookFolders = NotebookFs & Pick<FileSystem, 'readDir'>;

const damagedFilename = (bookHash: string, name: string) =>
  `${bookHash}/notebooks.damaged-${name}.json`;

const copyText = async (fs: NotebookFs, from: string, to: string) => {
  await fs.writeFile(to, 'Books', await fs.readFile(from, 'Books', 'text'));
};

/** Copies both files that can't be read as they are, or fails. */
const copyUnreadable = async (fs: NotebookFs, from: string, toMain: string) => {
  if (await fs.exists(getNotebookFilename(from), 'Books')) {
    await copyText(fs, getNotebookFilename(from), toMain);
  }
  if (await fs.exists(getNotebookBackupFilename(from), 'Books')) {
    await copyText(fs, getNotebookBackupFilename(from), `${toMain}.bak`);
  }
};

/** Under both locks. Doing it again adds only what changed since. */
const copyInto = async (fs: NotebookFolders, from: string, to: string) => {
  const source = await readNotebookFile(fs, from);
  if (source.status === 'missing') return;

  for (const { path } of await fs.readDir(from, 'Books')) {
    if (isNotebookFilename(path) && path.includes('.damaged-')) {
      await copyText(fs, `${from}/${path}`, `${to}/${path}`);
    }
  }

  const target = await readNotebookFile(fs, to);
  if (source.status === 'unreadable') {
    // With nothing else there, they are reported when the book is opened.
    const alone = target.status !== 'ok';
    await copyUnreadable(fs, from, alone ? getNotebookFilename(to) : damagedFilename(to, from));
  } else if (target.status === 'unreadable') {
    await copyUnreadable(fs, to, damagedFilename(to, String(Date.now())));
    await writeNotebookFile(fs, to, source.file, { status: 'missing' });
  } else {
    const current = target.status === 'ok' ? target.file : emptyNotebookFile();
    await writeNotebookFile(fs, to, mergeNotebookFiles(current, source.file, 'move'), target);
  }
};

/**
 * Adds the notebooks of some books to those of another, for one that is about
 * to replace them. Tabs go on saving to the old books: until they are retired,
 * the replacement can still be given up.
 */
export const copyNotebooks = (fs: NotebookFolders, from: string[], to: string): Promise<void> =>
  withNotebookLock([...from, to], async () => {
    for (const source of from) await copyInto(fs, source, to);
  });

/**
 * Removes the folder of a book that was replaced, once what was saved to its
 * notebooks since they were copied is in the new one. Tabs that have the old
 * book open go on in the new one.
 */
export const retireNotebooks = (
  fs: NotebookFolders,
  from: string,
  to: string,
  removeFolder: () => Promise<void>,
): Promise<void> =>
  withNotebookLock([from, to], async () => {
    await copyInto(fs, from, to);
    markNotebooksMoved(from, to);
    await removeFolder();
  });

/**
 * Moves the notebooks of book files that were replaced on another device,
 * which can't have what this one hadn't sent, to the file it opens now.
 *
 * Their drafts are kept as they are, under new ids: should this be cut short
 * and done again, older content can't take the place of what was edited since.
 */
export const adoptNotebooks = async (fs: NotebookFs, from: string[], to: string): Promise<void> => {
  for (const bookHash of from) {
    try {
      await withNotebookLock([bookHash, to], async () => {
        const source = await readNotebookFile(fs, bookHash);
        if (source.status === 'unreadable') throw new Error('The notebooks can not be read');
        if (source.status === 'missing') return;
        if (!source.file.records.length && !source.file.drafts.length) return;
        const target = await readNotebookFile(fs, to);
        const current = target.status === 'ok' ? target.file : emptyNotebookFile();
        const merged = mergeNotebookFiles(current, source.file, 'restore');
        await writeNotebookFile(fs, to, merged, target);
        markNotebooksMoved(bookHash, to);
        await writeNotebookFile(fs, bookHash, emptyNotebookFile(), source);
      });
    } catch (error) {
      console.warn('Failed to move the notebooks of a replaced book:', bookHash, error);
    }
  }
};

/** Adds the notebooks in a backup, given as its two copies, to those here. */
export const restoreNotebooks = (
  fs: NotebookFs,
  bookHash: string,
  backup: { main?: string; backup?: string },
): Promise<void> =>
  withNotebookLock(bookHash, async () => {
    const copies = [backup.main, backup.backup];
    const [incoming] = copies.flatMap((text) => parseNotebookFile(text ?? '') ?? []);
    const local = await readNotebookFile(fs, bookHash);
    if (!incoming) {
      console.warn('The notebooks in the backup can not be read:', bookHash);
      if (local.status !== 'missing') return;
      const paths = [getNotebookFilename(bookHash), getNotebookBackupFilename(bookHash)];
      for (const [i, path] of paths.entries()) {
        const text = copies[i];
        if (text !== undefined) await fs.writeFile(path, 'Books', text);
      }
      return;
    }
    if (local.status === 'unreadable') {
      await copyUnreadable(fs, bookHash, damagedFilename(bookHash, String(Date.now())));
    }
    const current = local.status === 'ok' ? local.file : emptyNotebookFile();
    const merged = mergeNotebookFiles(current, incoming, 'restore');
    const previous = local.status === 'unreadable' ? { status: 'missing' as const } : local;
    await writeNotebookFile(fs, bookHash, merged, previous);
  });

/**
 * Runs `task`, which deletes all of a book's data, while its notebooks can't
 * be saved to or sent. If it fails, they can be again; if it doesn't, tabs
 * that have the book open can't bring them back.
 */
export const withNotebooksRemoved = <T>(bookHash: string, task: () => Promise<T>): Promise<T> =>
  withNotebookSyncLock(bookHash, () =>
    withNotebookLock(bookHash, async () => {
      const result = await task();
      markNotebooksRemoved(bookHash);
      return result;
    }),
  );
