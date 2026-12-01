import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const env = vi.hoisted(() => ({
  user: null as { id: string } | null,
  appService: null as unknown,
  syncClient: null as unknown,
}));

vi.mock('@/utils/supabase', async () =>
  (await import('../../../services/sectionNotebook/fakeSyncServer')).mockSupabase(),
);
vi.mock('@/utils/access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/access')>()),
  ...(await (await import('../../../services/sectionNotebook/fakeSyncServer')).mockAccess()),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: env.user }) }));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService: env.appService }) }));
vi.mock('@/context/SyncContext', () => ({
  useSyncContext: () => ({ syncClient: env.syncClient }),
}));

import { useNotebookSync } from '@/app/reader/hooks/useNotebookSync';
import { createItemId, decodeRecord, encodeItem } from '@/services/sectionNotebook/codec';
import {
  emptyNotebookFile,
  parseNotebookFile,
  type NotebookFile,
} from '@/services/sectionNotebook/file';
import { getNotebookSession } from '@/services/sectionNotebook/session';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';
import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { database, FakeConnection } from '../../../services/sectionNotebook/fakeSyncServer';
import { deferred, FakeFs, FakeLocks } from '../../../services/sectionNotebook/helpers';

const textItem = (text: string, id = createItemId()) => ({
  id,
  section: { key: 'toc:a', title: '1.2' },
  createdAt: 1000,
  kind: 'text' as const,
  text,
  x: 0,
  y: 0,
  width: 1,
  color: 'ink',
});
const text = (value: string, id?: string) => encodeItem(textItem(value, id));
const deleted = (id: string) => ({ id, note: '', createdAt: 1000, deletedAt: 50 });
const textsOf = (file: NotebookFile | null) =>
  [...(file?.records ?? []), ...(file?.drafts ?? [])]
    .flatMap((record) => {
      const decoded = decodeRecord(record);
      return decoded.status === 'ok' && decoded.item.kind === 'text' ? [decoded.item.text] : [];
    })
    .sort();

let fs: FakeFs;
let connection: FakeConnection;

const book = (hash: string, fields: Partial<Book> = {}): Book =>
  ({ hash, metaHash: 'm1', format: 'EPUB', title: 'Motores', deletedAt: null, ...fields }) as Book;
const fileOf = (hash: string) => parseNotebookFile(fs.files.get(`${hash}/notebooks.json`) ?? '');
const save = (hash: string, fields: Partial<NotebookFile>) =>
  fs.files.set(`${hash}/notebooks.json`, JSON.stringify({ ...emptyNotebookFile(), ...fields }));
const rows = (userId: string) => database.ofUser(userId);

const openBook = (opened: Book, library: Book[] = [opened]) => {
  useLibraryStore.setState({ library, libraryLoaded: true });
  useBookDataStore.setState(
    (state) =>
      ({
        booksData: { ...state.booksData, [opened.hash]: { id: opened.hash, book: opened } },
      }) as never,
  );
};
const ready = (hash: string) =>
  waitFor(() => {
    expect(getNotebookSession(hash)?.store.getState().access).toBe('ready');
    return getNotebookSession(hash)!;
  });
const synced = (hash: string) =>
  waitFor(() => {
    expect(getNotebookSession(hash)?.sync.getStatus()).toBe('synced');
    return getNotebookSession(hash)!;
  });

beforeEach(() => {
  database.rows.clear();
  localStorage.clear();
  fs = new FakeFs();
  connection = new FakeConnection('u1');
  env.user = { id: 'u1' };
  env.appService = fs;
  env.syncClient = connection;
  useBookDataStore.setState({ booksData: {} });
  useSettingsStore.setState({
    settings: { readestCloud: { enabled: true } } as unknown as SystemSettings,
  });
  vi.stubGlobal('navigator', { ...globalThis.navigator, locks: new FakeLocks() });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  fs.beforeWrite = () => {};
  cleanup();
  await waitFor(() => expect(getNotebookSession('h1') ?? getNotebookSession('h2')).toBeUndefined());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('an open book', () => {
  test('syncs its notebooks, however narrow its window is', async () => {
    vi.stubGlobal('innerWidth', 320);
    save('h1', { drafts: [text('here')] });
    openBook(book('h1'));
    renderHook(() => useNotebookSync('h1-key'));
    await synced('h1');
    expect(connection.pulls).toEqual([
      { since: 0, type: 'notes', book: 'h1', metaHash: undefined },
    ]);
    expect(rows('u1').map((row) => [row['book_hash'], row['meta_hash']])).toEqual([['h1', null]]);
  });

  // It is used in Annotator, which must not re-render on each page turn.
  test('does not render again when its progress, config or details change', async () => {
    openBook(book('h1'));
    let renders = 0;
    renderHook(() => {
      renders++;
      useNotebookSync('h1-key');
    });
    const session = await synced('h1');
    const before = renders;
    const change = (fields: object) =>
      act(() =>
        useBookDataStore.setState(
          ({ booksData }) =>
            ({ booksData: { ...booksData, h1: { ...booksData['h1'], ...fields } } }) as never,
        ),
      );
    change({ config: { progress: [2, 10], location: 'epubcfi(/6/4!/4)', updatedAt: 2 } });
    change({ book: book('h1', { title: 'Another title', updatedAt: 3 }) });
    expect(renders).toBe(before);
    expect(getNotebookSession('h1')).toBe(session);
    expect(connection.pulls).toHaveLength(1);
  });

  test('has one session for all its views, until the last one closes', async () => {
    openBook(book('h1'));
    const views = ['h1-a', 'h1-b'].map((key) => renderHook(() => useNotebookSync(key)));
    const session = await synced('h1');
    expect(connection.pulls).toHaveLength(1);
    views[0]!.unmount();
    expect(getNotebookSession('h1')).toBe(session);
    expect(session.store.put(textItem('still open'), null)).not.toBeNull();
    views[1]!.unmount();
    expect(getNotebookSession('h1')).toBeUndefined();
    expect(session.store.put(textItem('closed'), null)).toBeNull();
    await waitFor(() => expect(textsOf(fileOf('h1'))).toEqual(['still open']));
  });

  test('sends what was last written when it closes, also what was being typed', async () => {
    openBook(book('h1'));
    const view = renderHook(() => useNotebookSync('h1-key'));
    const { store } = await synced('h1');
    store.setEditing(store.put(textItem('last words'), null));
    view.unmount();
    await waitFor(() => expect(rows('u1')).toHaveLength(1));
    expect(JSON.parse(String(rows('u1')[0]!['note']))).toMatchObject({ text: 'last words' });
  });

  test('asks for nothing more when it closes with nothing to send', async () => {
    openBook(book('h1'));
    const view = renderHook(() => useNotebookSync('h1-key'));
    await synced('h1');
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(connection.pulls).toHaveLength(1);
    expect(fs.writes).toEqual([]);
  });

  test('that closes before it is ready starts nothing, and can be opened again', async () => {
    openBook(book('h1'));
    const gate = deferred();
    fs.beforeRead = () => gate.promise;
    const view = renderHook(() => useNotebookSync('h1-key'));
    view.unmount();
    gate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(connection.pulls).toEqual([]);
    renderHook(() => useNotebookSync('h1-key'));
    await synced('h1');
    expect(connection.pulls).toHaveLength(1);
  });

  test('syncs with the account signed in, and no other', async () => {
    env.user = null;
    save('h1', { drafts: [text('here')] });
    openBook(book('h1'));
    const view = renderHook(() => useNotebookSync('h1-key'));
    const { sync } = await ready('h1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([connection.pulls, sync.getStatus()]).toEqual([[], 'off']);

    for (const id of ['u1', 'u2']) {
      env.user = { id };
      connection.userId = id;
      view.rerender();
      await waitFor(() => expect(rows(id)).toHaveLength(1));
      await synced('h1');
    }
    env.user = null;
    view.rerender();
    expect(sync.getStatus()).toBe('off');
  });

  test.each([
    ['Readest Cloud', { readestCloud: { enabled: false } }],
    ['syncing notes', { readestCloud: { enabled: true }, syncCategories: { note: false } }],
  ])('syncs only while %s is on', async (_name, off) => {
    useSettingsStore.setState({ settings: off as unknown as SystemSettings });
    save('h1', { drafts: [text('here')] });
    openBook(book('h1'));
    renderHook(() => useNotebookSync('h1-key'));
    const { sync } = await ready('h1');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect([connection.pulls, sync.getStatus()]).toEqual([[], 'off']);
    act(() => {
      useSettingsStore.setState({
        settings: { readestCloud: { enabled: true } } as unknown as SystemSettings,
      });
    });
    await synced('h1');
    expect(rows('u1')).toHaveLength(1);
    act(() => {
      useSettingsStore.setState({ settings: off as unknown as SystemSettings });
    });
    expect(sync.getStatus()).toBe('off');
  });
});

describe('a book whose file was replaced on another device', () => {
  const old = (fields: Partial<Book> = {}) => book('h1', { deletedAt: 5000, ...fields });

  test('takes over what this device had not sent, and sends it', async () => {
    save('h1', {
      records: [text('sent', 'nb-sent'), deleted('nb-gone')],
      drafts: [text('not sent', 'nb-draft')],
    });
    // What the other device had, it has sent for the new file.
    const sent = { ...text('sent', 'nb-sent'), book_hash: 'h2' };
    database.rows.set('u1|h2|nb-sent', {
      ...sent,
      user_id: 'u1',
      type: 'notebook-item',
      updated_at: new Date().toISOString(),
    });
    openBook(book('h2'), [old(), book('h2')]);
    renderHook(() => useNotebookSync('h2-key'));
    const { store } = await synced('h2');
    expect(textsOf(fileOf('h2'))).toEqual(['not sent', 'sent']);
    expect(fileOf('h2')!.records).toEqual(expect.arrayContaining([deleted('nb-gone')]));
    expect(store.getState().records).toHaveLength(3);
    const live = rows('u1').filter((row) => row['book_hash'] === 'h2' && !row['deleted_at']);
    expect(live.map((row) => JSON.parse(String(row['note'])).text).sort()).toEqual([
      'not sent',
      'sent',
    ]);
    // And only once: the old file has nothing left to give.
    expect(fileOf('h1')).toEqual(emptyNotebookFile());
  });

  test('does not go back to older content when it is opened again', async () => {
    save('h1', { drafts: [text('draft', 'nb-draft')] });
    const library = [old(), book('h2')];
    openBook(library[1]!, library);
    const first = renderHook(() => useNotebookSync('h2-key'));
    const { store } = await synced('h2');
    const [record] = store.getState().records;
    const decoded = decodeRecord(record!);
    expect(decoded.status).toBe('ok');
    if (decoded.status !== 'ok') return;
    store.put({ ...decoded.item, text: 'edited' } as never, record!);
    first.unmount();
    await waitFor(() => expect(textsOf(fileOf('h2'))).toEqual(['edited']));

    // As if the app had been closed just before the old file was emptied.
    save('h1', { drafts: [text('draft', 'nb-draft')] });
    renderHook(() => useNotebookSync('h2-key'));
    const again = await synced('h2');
    expect(textsOf(fileOf('h2'))).toEqual(['edited']);
    expect(again.store.getState().records.filter((r) => !r.deletedAt)).toHaveLength(1);
  });

  test('is told by what the app takes for the same book', async () => {
    const withUuid = (hash: string, uuid: string, fields: Partial<Book> = {}) =>
      book(hash, {
        metaHash: `meta-${uuid}`,
        metadata: {
          title: 'Motores',
          author: 'Ana',
          language: 'pt',
          identifier: `urn:uuid:${uuid}`,
        } as Book['metadata'],
        ...fields,
      });
    const rebuilt = withUuid('h1', '11111111-1111-4111-8111-111111111111', { deletedAt: 5000 });
    const current = withUuid('h2', '22222222-2222-4222-8222-222222222222');
    save('h1', { drafts: [text('of the old build')] });
    openBook(current, [rebuilt, current]);
    renderHook(() => useNotebookSync('h2-key'));
    await synced('h2');
    expect(textsOf(fileOf('h2'))).toEqual(['of the old build']);
  });

  test.each([
    ['a copy that is still in the library', { deletedAt: null }],
    ['another format', { deletedAt: 5000, format: 'PDF' as const }],
    ['another book', { deletedAt: 5000, metaHash: 'm2' }],
    ['a book with no metadata', { deletedAt: 5000, metaHash: undefined }],
  ])('takes nothing from %s', async (_name, fields) => {
    save('h1', { drafts: [text('of another book')] });
    save('replaced', { drafts: [text('of this one')] });
    const library = [book('h1', fields), book('replaced', { deletedAt: 1 }), book('h2')];
    openBook(library[2]!, library);
    renderHook(() => useNotebookSync('h2-key'));
    await synced('h2');
    expect(textsOf(fileOf('h2'))).toEqual(['of this one']);
    expect(textsOf(fileOf('h1'))).toEqual(['of another book']);
  });

  test('keeps the old file until what it has is saved, and opens in any case', async () => {
    save('h1', { drafts: [text('kept')] });
    const library = [old(), book('h2')];
    openBook(library[1]!, library);
    fs.beforeWrite = () => {
      throw new Error('disk full');
    };
    const view = renderHook(() => useNotebookSync('h2-key'));
    await ready('h2');
    expect(textsOf(fileOf('h1'))).toEqual(['kept']);
    expect(fs.files.has('h2/notebooks.json')).toBe(false);
    view.unmount();
    fs.beforeWrite = () => {};
    renderHook(() => useNotebookSync('h2-key'));
    await synced('h2');
    expect(textsOf(fileOf('h2'))).toEqual(['kept']);
  });

  test('leaves an old file that can not be read as it is', async () => {
    fs.files.set('h1/notebooks.json', '{');
    save('other', { drafts: [text('fine')] });
    const library = [old(), book('other', { deletedAt: 1 }), book('h2')];
    openBook(library[2]!, library);
    renderHook(() => useNotebookSync('h2-key'));
    await synced('h2');
    expect(fs.files.get('h1/notebooks.json')).toBe('{');
    expect(textsOf(fileOf('h2'))).toEqual(['fine']);
  });
});
