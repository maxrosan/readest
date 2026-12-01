import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Book } from '@/types/book';
import type { AppService } from '@/types/system';
import type { NotebookRecord } from '@/services/sectionNotebook/types';

const mocks = vi.hoisted(() => ({
  openDocument: vi.fn(),
  partialMD5: vi.fn(),
  entries: [] as { filename: string; getData: () => Promise<Uint8Array> }[],
  deleteCloudLibrary: vi.fn(),
}));

vi.mock('@/utils/md5', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/md5')>()),
  partialMD5: mocks.partialMD5,
}));
vi.mock('@/libs/document', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/libs/document')>()),
  DocumentLoader: class {
    open() {
      return mocks.openDocument();
    }
  },
}));
vi.mock('@/utils/svg', () => ({ svg2png: vi.fn() }));
vi.mock('@/libs/storage', () => ({
  downloadFile: vi.fn(),
  uploadFile: vi.fn(),
  deleteFile: vi.fn(),
  listAllFiles: async () => [],
  purgeFiles: vi.fn(),
  createProgressHandler: vi.fn(),
  batchGetDownloadUrls: vi.fn(),
}));
vi.mock('@/libs/user', () => ({ deleteCloudLibrary: mocks.deleteCloudLibrary }));
vi.mock('@zip.js/zip.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@zip.js/zip.js')>()),
  ZipReader: class {
    getEntries = async () => mocks.entries;
    close = async () => {};
  },
}));

import { restoreFromBackupZip } from '@/services/backupService';
import { importBook } from '@/services/bookService';
import { deleteBook } from '@/services/cloudService';
import { deleteAllBooks } from '@/services/deleteLibraryService';
import { createItemId, decodeRecord, encodeItem } from '@/services/sectionNotebook/codec';
import {
  emptyNotebookFile,
  parseNotebookFile,
  type NotebookFile,
} from '@/services/sectionNotebook/file';
import {
  copyNotebooks,
  restoreNotebooks,
  retireNotebooks,
  withNotebooksRemoved,
} from '@/services/sectionNotebook/lifecycle';
import { NotebookStore } from '@/services/sectionNotebook/store';
import { deferred, FakeFolders, FakeLocks } from './helpers';

const text = (value: string, id: string = createItemId()) =>
  encodeItem({
    id,
    section: { key: 'toc:a', title: '1.2' },
    createdAt: 1000,
    kind: 'text',
    text: value,
    x: 0,
    y: 0,
    width: 1,
    color: 'ink',
  });
const textItem = (value: string) => {
  const decoded = decodeRecord(text(value));
  if (decoded.status !== 'ok') throw new Error('unreadable');
  return decoded.item;
};
const deleted = (id: string): NotebookRecord => ({ id, note: '', createdAt: 1000, deletedAt: 50 });
const notebooks = (fields: Partial<NotebookFile>) =>
  JSON.stringify({ ...emptyNotebookFile(), ...fields });

let fs: FakeFolders;
let locks: FakeLocks;

const fileOf = (hash: string) => parseNotebookFile(fs.files.get(`${hash}/notebooks.json`) ?? '');
const textsOf = (hash: string) => {
  const file = fileOf(hash);
  return [...(file?.records ?? []), ...(file?.drafts ?? [])]
    .flatMap((record) => {
      const decoded = decodeRecord(record);
      return decoded.status === 'ok' && decoded.item.kind === 'text' ? [decoded.item.text] : [];
    })
    .sort();
};
const openStore = async (hash: string) => {
  const store = new NotebookStore(fs, hash);
  await store.load();
  return store;
};

beforeEach(() => {
  fs = new FakeFolders();
  locks = new FakeLocks();
  localStorage.clear();
  vi.stubGlobal('navigator', { ...globalThis.navigator, locks });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('replacing a book file', () => {
  const metadata = { title: 'Motores', author: 'Ana', language: 'pt', identifier: 'id-1' };
  const book = (hash: string, fields: Partial<Book> = {}): Book =>
    ({
      hash,
      format: 'EPUB',
      title: 'Motores',
      sourceTitle: 'Motores',
      author: 'Ana',
      createdAt: 1,
      updatedAt: 1,
      downloadedAt: 1,
      deletedAt: null,
      ...fields,
    }) as Book;

  /** Imports a file that is another version of the books given. */
  const importAs = async (hash: string, books: Book[]) => {
    const { getMetadataHash } = await import('@/utils/book');
    const metaHash = getMetadataHash(metadata);
    for (const other of books) other.metaHash = metaHash;
    mocks.partialMD5.mockResolvedValue(hash);
    mocks.openDocument.mockResolvedValue({
      book: { metadata, getCover: async () => null },
      format: 'EPUB',
    });
    return importBook(fs.asFileSystem(), new File(['book'], 'motores.epub'), books, {
      saveBookConfig: async (saved) => fs.writeFile(`${saved.hash}/config.json`, 'Books', '{}'),
      generateCoverImageUrl: async () => '',
    });
  };

  test('keeps its notebooks, even those of sections it no longer has', async () => {
    const file = { records: [text('sent', 'nb-1'), deleted('nb-2')], drafts: [text('draft')] };
    fs.files.set('old/config.json', '{}');
    fs.files.set('old/notebooks.json', notebooks(file));
    const imported = await importAs('new', [book('old')]);
    expect(imported?.hash).toBe('new');
    expect(fileOf('new')).toEqual({ v: 1, ...file });
    expect(fs.removed).toEqual(['old']);
  });

  test('works for a book that was never on this device', async () => {
    // Listing a folder that doesn't exist fails, as it does in the apps.
    fs.readDir = async (dir) => {
      throw new Error(`no such folder: ${dir}`);
    };
    const imported = await importAs('new', [book('cloud-only')]);
    expect(imported?.hash).toBe('new');
    expect([...fs.files.keys()].filter((name) => name.includes('notebooks'))).toEqual([]);

    fs.files.set('new/notebooks.json', notebooks({ drafts: [text('kept')] }));
    await importAs('newer', [book('gone')]);
    expect(textsOf('new')).toEqual(['kept']);
  });

  test('puts the notebooks of duplicates together', async () => {
    for (const hash of ['one', 'two', 'same']) {
      fs.files.set(`${hash}/config.json`, '{}');
      fs.files.set(`${hash}/notebooks.json`, notebooks({ drafts: [text(`from ${hash}`)] }));
    }
    await importAs('same', [book('one'), book('two'), book('same')]);
    expect(textsOf('same')).toEqual(['from one', 'from same', 'from two']);
    expect([...fs.removed].sort()).toEqual(['one', 'two']);
  });

  test('removes the old folder only after its notebooks are saved in the new one', async () => {
    fs.files.set('old/notebooks.json', notebooks({ drafts: [text('kept')] }));
    const { removeDir } = fs;
    const textsAtRemoval: string[][] = [];
    fs.removeDir = async (dir) => {
      textsAtRemoval.push(textsOf('new'));
      await removeDir(dir);
    };
    await importAs('new', [book('old')]);
    expect(textsAtRemoval).toEqual([['kept']]);
  });

  test('stays with the old file when its notebooks can not be saved', async () => {
    fs.files.set('old/notebooks.json', notebooks({ drafts: [text('kept')] }));
    fs.beforeWrite = (path) => {
      if (path.startsWith('new/notebooks')) throw new Error('disk full');
    };
    const books = [book('old')];
    await expect(importAs('new', books)).rejects.toThrow('disk full');
    expect(books.map(({ hash, deletedAt }) => [hash, deletedAt])).toEqual([['old', null]]);
    expect(textsOf('old')).toEqual(['kept']);
    expect(fs.removed).toEqual([]);
  });

  test('keeps what was written while the import went on', async () => {
    fs.files.set('old/notebooks.json', notebooks({ drafts: [text('before')] }));
    const store = await openStore('old');
    let wrote = false;
    fs.beforeWrite = async (path) => {
      // The first copy is there: the old file is still the one in use.
      if (path !== 'new/notebooks.json' || wrote) return;
      wrote = true;
      store.put(textItem('meanwhile'), null);
      void store.flush();
    };
    await importAs('new', [book('old')]);
    await store.flush();
    expect(wrote).toBe(true);
    expect(textsOf('new')).toEqual(['before', 'meanwhile']);

    store.put(textItem('after'), null);
    expect(await store.close()).toBe(true);
    expect(textsOf('new')).toEqual(['after', 'before', 'meanwhile']);
    expect([...fs.files.keys()].filter((name) => name.startsWith('old/'))).toEqual([]);
  });
});

describe('moving notebooks that can not be read', () => {
  test('keeps both copies, as they are', async () => {
    fs.files.set('old/notebooks.json', '{');
    fs.files.set('old/notebooks.json.bak', 'damaged');
    await copyNotebooks(fs, ['old'], 'new');
    expect(fs.files.get('new/notebooks.json')).toBe('{');
    expect(fs.files.get('new/notebooks.json.bak')).toBe('damaged');
    const before = [...fs.files];
    await copyNotebooks(fs, ['old'], 'new');
    expect([...fs.files]).toEqual(before);
    expect((await openStore('new')).getState().access).toBe('unreadable');
  });

  test('puts them beside notebooks that can be', async () => {
    fs.files.set('old/notebooks.json', '{');
    fs.files.set('new/notebooks.json', notebooks({ drafts: [text('fine')] }));
    await copyNotebooks(fs, ['old'], 'new');
    await retireNotebooks(fs, 'old', 'new', () => fs.removeDir('old'));
    expect(textsOf('new')).toEqual(['fine']);
    const others = [...fs.files].filter(([name]) => name.includes('damaged'));
    expect(others).toEqual([[expect.stringMatching(/^new\/notebooks\.damaged-/), '{']]);
  });

  test('keeps the damaged ones of the new book, and takes the others', async () => {
    fs.files.set('old/notebooks.json', notebooks({ drafts: [text('fine')] }));
    fs.files.set('new/notebooks.json', '{');
    await copyNotebooks(fs, ['old'], 'new');
    expect(textsOf('new')).toEqual(['fine']);
    expect([...fs.files].filter(([name]) => name.includes('damaged'))).toHaveLength(1);
  });

  test('takes along damaged copies that were kept before', async () => {
    fs.files.set('old/notebooks.json', notebooks({}));
    fs.files.set('old/notebooks.damaged-1.json', 'damaged');
    await copyNotebooks(fs, ['old'], 'new');
    expect(fs.files.get('new/notebooks.damaged-1.json')).toBe('damaged');
  });

  test('keeps the old folder when they can not even be copied', async () => {
    fs.files.set('old/notebooks.json', '{');
    fs.beforeRead = (path) => {
      if (path === 'old/notebooks.json') throw new Error('permission denied');
    };
    const remove = vi.fn();
    await expect(retireNotebooks(fs, 'old', 'new', remove)).rejects.toThrow();
    expect(remove).not.toHaveBeenCalled();
    fs.beforeRead = () => {};
    await retireNotebooks(fs, 'old', 'new', remove);
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe('removing a book', () => {
  const book = { hash: 'h1', format: 'EPUB', title: 'T', sourceTitle: 'T' } as Book;

  beforeEach(() => {
    fs.files.set('h1/T.epub', 'book');
    fs.files.set('h1/notebooks.json', notebooks({ drafts: [text('kept')] }));
    fs.files.set('h2/notebooks.json', notebooks({ drafts: [text('another book')] }));
  });

  test.each(['local', 'both'] as const)('from the device (%s) keeps its notebooks', async (how) => {
    await deleteBook(fs.asFileSystem(), { ...book }, how);
    expect(fs.files.has('h1/T.epub')).toBe(false);
    expect((await openStore('h1')).getState().records).toHaveLength(1);
  });

  test('with all its data deletes them, also for a tab that has it open', async () => {
    const store = await openStore('h1');
    const other = await openStore('h2');
    store.put(textItem('pending'), null);
    other.put(textItem('pending'), null);
    await withNotebooksRemoved('h1', () => deleteBook(fs.asFileSystem(), { ...book }, 'purge'));

    expect(await store.close()).toBe(false);
    expect(store.getState()).toMatchObject({ access: 'removed', records: [] });
    expect(await other.close()).toBe(true);
    expect([...fs.files.keys()].sort()).toEqual(['h2/notebooks.json', 'h2/notebooks.json.bak']);
    expect(textsOf('h2')).toEqual(['another book', 'pending']);
  });

  test('lets nothing be saved while it goes on', async () => {
    const gate = deferred();
    const store = await openStore('h1');
    store.put(textItem('pending'), null);
    const begun = deferred();
    const removal = withNotebooksRemoved('h1', async () => {
      begun.resolve();
      await gate.promise;
      await fs.removeDir('h1');
    });
    await begun.promise;
    const flushed = store.flush();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(textsOf('h1')).toEqual(['kept']);
    gate.resolve();
    await removal;
    expect(await flushed).toBe(false);
    expect(fs.files.has('h1/notebooks.json')).toBe(false);
  });

  test('that fails, as without a connection, keeps them and lets them be saved', async () => {
    const gate = deferred();
    const store = await openStore('h1');
    store.put(textItem('pending'), null);
    const begun = deferred();
    const removal = withNotebooksRemoved('h1', async () => {
      begun.resolve();
      await gate.promise;
      throw new Error('offline');
    });
    await begun.promise;
    const flushed = store.flush();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(textsOf('h1')).toEqual(['kept']);
    gate.resolve();
    await expect(removal).rejects.toThrow('offline');
    expect(await flushed).toBe(true);
    expect(textsOf('h1')).toEqual(['kept', 'pending']);
  });

  test('with the whole library deletes the notebooks of every book', async () => {
    const stores = [await openStore('h1'), await openStore('h2')];
    const service = {
      loadLibraryBooks: async () => [book, { ...book, hash: 'h2' }],
      saveLibraryBooks: vi.fn(),
      deleteBook: (one: Book) => deleteBook(fs.asFileSystem(), one, 'purge'),
    } as unknown as AppService;
    await deleteAllBooks(service);
    for (const store of stores) {
      store.put(textItem('too late'), null);
      expect(await store.close()).toBe(false);
    }
    expect([...fs.files]).toEqual([]);
  });
});

describe('restoring a backup', () => {
  const entry = (filename: string, content: string) => ({
    filename,
    getData: async () => new TextEncoder().encode(content),
  });
  const rowOf = (hash: string) => ({
    hash,
    title: hash,
    format: 'EPUB',
    createdAt: 1,
    updatedAt: 1,
  });

  const restore = async (here: string[], entries: [string, string][], listed = here) => {
    mocks.entries = [
      entry('library.json', JSON.stringify(listed.map(rowOf))),
      ...entries.map(([name, content]) => entry(name, content)),
    ];
    const importedAfter: string[][] = [];
    const service = {
      loadLibraryBooks: async () => here.map(rowOf),
      loadSettings: async () => ({}),
      saveSettings: vi.fn(),
      saveLibraryBooks: vi.fn(),
      resolveFilePath: async (path: string) => `/data/Books/${path}`,
      readFile: fs.readFile,
      writeFile: async (path: string, base: 'Books', content: string | ArrayBuffer) =>
        fs.writeFile(
          path,
          base,
          typeof content === 'string' ? content : new TextDecoder().decode(content),
        ),
      exists: fs.exists,
      createDir: vi.fn(),
      importBook: async (path: string) => {
        importedAfter.push(textsOf(path.split('/').at(-2)!));
        return { ...rowOf('orphan') };
      },
    } as unknown as AppService;
    const progress: number[][] = [];
    await restoreFromBackupZip(service, new Blob(), (current, total) => {
      progress.push([current, total]);
    });
    const total = progress.at(-1)![1];
    expect(progress).toEqual(Array.from({ length: total! }, (_, i) => [i + 1, total]));
    return importedAfter;
  };

  test('keeps what is here and in it, and brings nothing deleted back', async () => {
    fs.files.set(
      'h1/notebooks.json',
      notebooks({ records: [deleted('nb-gone'), text('here')], drafts: [text('draft here')] }),
    );
    await restore(
      ['h1'],
      [
        ['h1/book.epub', 'book'],
        [
          'h1/notebooks.json',
          notebooks({ records: [text('gone', 'nb-gone'), text('from the backup')] }),
        ],
      ],
    );
    expect(textsOf('h1')).toEqual(['draft here', 'from the backup', 'here']);
    expect(fs.files.get('h1/book.epub')).toBe('book');
  });

  test('never takes over the drafts of another device, also for a new or unlisted book', async () => {
    const draft = text('draft', 'nb-draft');
    const orphans = await restore(
      [],
      [
        ['h1/notebooks.json', notebooks({ drafts: [draft] })],
        ['orphan/book.epub', 'book'],
        ['orphan/notebooks.json', notebooks({ drafts: [draft] })],
      ],
      ['h1'],
    );
    for (const hash of ['h1', 'orphan']) {
      expect(textsOf(hash)).toEqual(['draft']);
      expect(fileOf(hash)!.drafts).toEqual([]);
      expect(fileOf(hash)!.records[0]!.id).not.toBe('nb-draft');
    }
    // Before the orphan is imported, like its other files.
    expect(orphans).toEqual([['draft']]);
  });

  test('uses the second copy in it when the first is damaged', async () => {
    await restore(
      ['h1'],
      [
        ['h1/notebooks.json', '{'],
        ['h1/notebooks.json.bak', notebooks({ records: [text('second copy')] })],
      ],
    );
    expect(textsOf('h1')).toEqual(['second copy']);
    expect((await openStore('h1')).getState().records).toHaveLength(1);
  });

  test('leaves what is here alone when neither copy in it can be read', async () => {
    const here = notebooks({ drafts: [text('here')] });
    fs.files.set('h1/notebooks.json', here);
    await restoreNotebooks(fs, 'h1', { main: '{', backup: '{' });
    expect([...fs.files]).toEqual([['h1/notebooks.json', here]]);
    // With nothing here, they are kept for the warning when the book is opened.
    await restoreNotebooks(fs, 'h2', { main: '{', backup: 'damaged' });
    expect(fs.files.get('h2/notebooks.json')).toBe('{');
    expect(fs.files.get('h2/notebooks.json.bak')).toBe('damaged');
  });

  test('replaces damaged notebooks here, and keeps a copy of them', async () => {
    fs.files.set('h1/notebooks.json', 'damaged');
    fs.files.set('h1/notebooks.json.bak', 'damaged too');
    await restoreNotebooks(fs, 'h1', { main: notebooks({ records: [text('restored')] }) });
    expect(textsOf('h1')).toEqual(['restored']);
    const copies = [...fs.files].filter(([name]) => name.includes('damaged-'));
    expect(copies.map(([, content]) => content).sort()).toEqual(['damaged', 'damaged too']);
  });

  test('keeps what a tab saves at the same time', async () => {
    const store = await openStore('h1');
    store.put(textItem('from the tab'), null);
    await Promise.all([
      restoreNotebooks(fs, 'h1', { main: notebooks({ records: [text('restored')] }) }),
      store.flush(),
    ]);
    expect(textsOf('h1')).toEqual(['from the tab', 'restored']);
  });
});
