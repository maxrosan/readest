import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { NotebookItem, NotebookRecord, TextItem } from '@/services/sectionNotebook/types';
import { createItemId, decodeRecord, encodeItem } from '@/services/sectionNotebook/codec';
import {
  emptyNotebookFile,
  parseNotebookFile,
  type NotebookFile,
} from '@/services/sectionNotebook/file';
import { readNotebooks } from '@/services/sectionNotebook/merge';
import { NOTEBOOK_SAVE_DELAY_MS, NotebookStore } from '@/services/sectionNotebook/store';
import {
  markNotebooksMoved,
  markNotebooksRemoved,
  readNotebookFile,
  withNotebookLock,
  writeNotebookFile,
} from '@/services/sectionNotebook/storage';
import { deferred, FakeFs, FakeLocks } from './helpers';

const MAIN = 'h1/notebooks.json';
const BACKUP = `${MAIN}.bak`;
const SECTION = { key: 'toc:a', title: '1.2' };

const textItem = (text: string, id = createItemId(), createdAt = 1000): TextItem => ({
  id,
  section: SECTION,
  createdAt,
  kind: 'text',
  text,
  x: 0,
  y: 0,
  width: 1,
  color: 'ink',
});
const strokesItem = (id: string, ...ids: string[]): NotebookItem => ({
  id,
  section: SECTION,
  createdAt: 1000,
  kind: 'strokes',
  strokes: ids.map((s) => ({ id: s, color: 'ink', width: 0.01, points: [[0, 0]] })),
});
const fileWith = (...items: NotebookItem[]): NotebookFile => ({
  ...emptyNotebookFile(),
  drafts: items.map(encodeItem),
});

let fs: FakeFs;
let locks: FakeLocks;
let opened: NotebookStore[];

const open = async (hash = 'h1', on = fs) => {
  const store = new NotebookStore(on, hash);
  opened.push(store);
  await store.load();
  return store;
};
/** The record an item is stored as now, to change it from. */
const recordOf = (store: NotebookStore, id: string): NotebookRecord => {
  const record = store.getState().records.find((r) => r.id === id);
  expect(record).toBeDefined();
  return record!;
};
/** Types into a text box, each time from what it last put. */
const typeInto = (store: NotebookStore, item: TextItem, from: NotebookRecord | null) => {
  let last = from;
  return (text: string) => {
    last = store.put({ ...item, text }, last);
    return last!;
  };
};
const textsIn = (content: string | undefined) => {
  const file = parseNotebookFile(content ?? '');
  return [...(file?.drafts ?? []), ...(file?.records ?? [])]
    .flatMap((record) => {
      const decoded = decodeRecord(record);
      return decoded.status === 'ok' && decoded.item.kind === 'text' ? [decoded.item.text] : [];
    })
    .sort();
};
const savedTexts = (path = MAIN) => textsIn(fs.files.get(path));
const shownTexts = (store: NotebookStore) =>
  (readNotebooks(store.getState().records).notebooks.get(SECTION.key)?.texts ?? [])
    .map(({ text }) => text)
    .sort();

beforeEach(() => {
  fs = new FakeFs();
  locks = new FakeLocks();
  opened = [];
  localStorage.clear();
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { ...globalThis.navigator, locks });
});

afterEach(async () => {
  fs.beforeWrite = () => {};
  for (const store of opened) await store.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('reading the notebooks file', () => {
  const file = fileWith(textItem('kept'));

  test('tells a missing file from one that can not be read', async () => {
    expect(await readNotebookFile(fs, 'h1')).toEqual({ status: 'missing' });
    fs.files.set(MAIN, '{');
    expect(await readNotebookFile(fs, 'h1')).toEqual({ status: 'unreadable' });
    fs.files.set(MAIN, '');
    expect(await readNotebookFile(fs, 'h1')).toEqual({ status: 'unreadable' });
  });

  test('uses the backup when the file is damaged or gone', async () => {
    fs.files.set(BACKUP, JSON.stringify(file));
    expect(await readNotebookFile(fs, 'h1')).toEqual({ status: 'ok', file, from: 'backup' });
    fs.files.set(MAIN, '{');
    expect(await readNotebookFile(fs, 'h1')).toEqual({ status: 'ok', file, from: 'backup' });
    fs.files.set(MAIN, JSON.stringify(file));
    expect(await readNotebookFile(fs, 'h1')).toEqual({ status: 'ok', file, from: 'main' });
  });

  test('does not take a failed read for a missing file', async () => {
    fs.files.set(MAIN, JSON.stringify(file));
    fs.beforeRead = () => {
      throw new Error('permission denied');
    };
    expect(await readNotebookFile(fs, 'h1')).toEqual({ status: 'unreadable' });
  });

  test('does not trust a failed check that there is no file', async () => {
    fs.files.set(MAIN, JSON.stringify(file));
    fs.exists = async () => false;
    expect(await readNotebookFile(fs, 'h1')).toMatchObject({ status: 'ok', file });
  });
});

describe('writing the notebooks file', () => {
  const file = fileWith(textItem('new'));

  test.each([
    'main',
    'backup',
  ] as const)('never overwrites the only good copy, the %s, first', async (from) => {
    const good = from === 'main' ? MAIN : BACKUP;
    await writeNotebookFile(fs, 'h1', file, { status: 'ok', file, from });
    expect([...fs.writes].sort()).toEqual([MAIN, BACKUP]);
    expect(fs.writes.at(-1)).toBe(good);
    expect(textsIn(fs.files.get(MAIN))).toEqual(['new']);
    expect(textsIn(fs.files.get(BACKUP))).toEqual(['new']);
  });

  test('refuses to replace files that can not be read', async () => {
    fs.files.set(MAIN, '{');
    await expect(writeNotebookFile(fs, 'h1', file, { status: 'unreadable' })).rejects.toThrow();
    expect([...fs.files]).toEqual([[MAIN, '{']]);
  });
});

describe('the notebooks lock', () => {
  test('lets one at a time change a book, and another book meanwhile', async () => {
    const gate = deferred();
    const order: string[] = [];
    const first = withNotebookLock('h1', async () => {
      order.push('first in');
      await gate.promise;
      order.push('first out');
    });
    const second = withNotebookLock('h1', async () => void order.push('second'));
    await withNotebookLock('h2', async () => void order.push('other book'));
    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['first in', 'other book', 'first out', 'second']);
  });

  test('takes several books in one order, so two tabs never wait for each other', async () => {
    const seen: string[][] = [];
    await Promise.all([
      withNotebookLock(['b', 'a', 'b'], async () => void seen.push([...locks.held])),
      withNotebookLock(['a', 'b'], async () => void seen.push([...locks.held])),
    ]);
    expect(seen).toEqual(Array(2).fill(['readest-notebooks-a', 'readest-notebooks-b']));
  });

  test('still runs where there are no locks, for what is not an edit', async () => {
    const task = vi.fn(async () => 'done');
    vi.stubGlobal('navigator', {});
    expect(await withNotebookLock(['h1', 'h2'], task)).toBe('done');
    vi.stubGlobal('navigator', { locks });
    const held = await withNotebookLock('h1', async () => [...locks.held]);
    expect(held).toEqual(['readest-notebooks-h1']);
  });
});

describe('saving a notebook', () => {
  test('says it is saved only once it is, and has it when opened again', async () => {
    const gate = deferred();
    const store = await open();
    expect(store.getState()).toMatchObject({ access: 'ready', save: 'saved', records: [] });
    fs.beforeWrite = () => gate.promise;
    store.put(textItem('Corrente'), null);
    expect(store.getState().save).toBe('unsaved');
    expect(shownTexts(store)).toEqual(['Corrente']);

    await vi.advanceTimersByTimeAsync(1000);
    expect(store.getState().save).toBe('unsaved');
    gate.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().save).toBe('saved');
    expect(savedTexts()).toEqual(['Corrente']);
    expect(shownTexts(await open())).toEqual(['Corrente']);
  });

  test('saves within a second while someone never stops writing', async () => {
    expect(NOTEBOOK_SAVE_DELAY_MS).toBeLessThan(1000);
    const store = await open();
    const type = typeInto(store, textItem(''), null);
    for (let i = 1; i <= 10; i++) {
      type(`typed ${i}`);
      await vi.advanceTimersByTimeAsync(100);
    }
    // Typed on for a second without leaving the text box.
    const [saved] = savedTexts();
    expect(saved ?? 'nothing saved').toMatch(/^typed \d+$/);
    await vi.advanceTimersByTimeAsync(NOTEBOOK_SAVE_DELAY_MS);
    expect(savedTexts()).toEqual(['typed 10']);
    expect(store.getState().records).toHaveLength(1);
  });

  test.each([
    ['closes', (store: NotebookStore) => void store.close()],
    ['is hidden', () => void document.dispatchEvent(new Event('visibilitychange'))],
    ['goes away', () => void window.dispatchEvent(new Event('pagehide'))],
  ])('starts to save at once when it %s', async (_name, leave) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const store = await open();
    store.put(textItem('last words'), null);
    await vi.advanceTimersByTimeAsync(0);
    expect(savedTexts()).toEqual([]);
    leave(store);
    await vi.advanceTimersByTimeAsync(0);
    expect(savedTexts()).toEqual(['last words']);
  });

  test('does not save when it comes back into view', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const store = await open();
    store.put(textItem('a'), null);
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(savedTexts()).toEqual([]);
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(savedTexts()).toEqual(['a']);
  });

  test('saves what changes during a save after it, under the same item', async () => {
    const gate = deferred();
    const store = await open();
    fs.beforeWrite = () => gate.promise;
    const item = textItem('');
    const type = typeInto(store, item, null);
    type('one');
    await vi.advanceTimersByTimeAsync(NOTEBOOK_SAVE_DELAY_MS);
    type('one, two');
    const closed = store.close();
    gate.resolve();
    expect(await closed).toBe(true);
    expect(savedTexts()).toEqual(['one, two']);
    expect(parseNotebookFile(fs.files.get(MAIN)!)!.drafts.map((d) => d.id)).toEqual([item.id]);
  });

  test('tells those who listen, and stops when they leave', async () => {
    const store = await open();
    const listener = vi.fn();
    const leave = store.subscribe(listener);
    store.put(textItem('a'), null);
    expect(listener).toHaveBeenCalledTimes(1);
    await store.flush();
    const calls = listener.mock.calls.length;
    expect(calls).toBeGreaterThan(1);
    leave();
    store.put(textItem('b'), null);
    expect(listener).toHaveBeenCalledTimes(calls);
  });

  test('takes no changes once closed', async () => {
    const store = await open();
    expect(store.put(textItem('a'), null)).not.toBeNull();
    await store.close();
    expect(store.put(textItem('b'), null)).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(savedTexts()).toEqual(['a']);
  });

  test('forgets an item that was deleted before it was ever saved', async () => {
    const store = await open();
    store.remove(store.put(textItem('a'), null)!);
    store.put(textItem('b'), null);
    expect(shownTexts(store)).toEqual(['b']);
    await store.flush();
    expect(parseNotebookFile(fs.files.get(MAIN)!)).toMatchObject({ records: [] });
    expect(savedTexts()).toEqual(['b']);
  });

  test('keeps a deleted item deleted when it is put again, as a new one', async () => {
    const store = await open();
    const item = textItem('a');
    const first = store.put(item, null)!;
    await store.flush();
    store.remove(first);
    await store.flush();
    const again = store.put(item, first)?.id;
    expect(again).not.toBe(item.id);
    await store.flush();
    const { records, drafts } = parseNotebookFile(fs.files.get(MAIN)!)!;
    expect(records).toMatchObject([{ id: item.id, note: '', deletedAt: expect.any(Number) }]);
    expect(drafts.map((draft) => draft.id)).toEqual([again]);
  });
});

describe('a save that fails', () => {
  test('keeps the change, says so, and can be tried again', async () => {
    const store = await open();
    fs.beforeWrite = () => {
      throw new Error('disk full');
    };
    store.put(textItem('not lost'), null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.getState()).toMatchObject({ access: 'ready', save: 'failed' });
    expect(shownTexts(store)).toEqual(['not lost']);
    expect(await store.flush()).toBe(false);
    expect(savedTexts()).toEqual([]);

    fs.beforeWrite = () => {};
    expect(await store.flush()).toBe(true);
    expect(store.getState().save).toBe('saved');
    expect(savedTexts()).toEqual(['not lost']);
  });

  test('is tried again with the next change', async () => {
    const store = await open();
    fs.beforeWrite = () => {
      throw new Error('disk full');
    };
    store.put(textItem('first'), null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.getState().save).toBe('failed');
    fs.beforeWrite = () => {};
    store.put(textItem('second'), null);
    await vi.advanceTimersByTimeAsync(1000);
    expect(savedTexts()).toEqual(['first', 'second']);
  });

  test.each([MAIN, BACKUP])('half-way, at %s, makes no second copy', async (failing) => {
    const store = await open();
    const type = typeInto(store, textItem(''), null);
    type('one');
    await store.flush();

    type('two');
    fs.beforeWrite = (path) => {
      if (path === failing) throw new Error('killed');
    };
    expect(await store.flush()).toBe(false);
    type('three');
    expect(await store.flush()).toBe(false);
    fs.beforeWrite = () => {};
    expect(await store.flush()).toBe(true);
    expect(savedTexts()).toEqual(['three']);
    expect(savedTexts(BACKUP)).toEqual(['three']);
  });

  test('half-way, with an edit made during it, makes no second copy', async () => {
    const store = await open();
    const type = typeInto(store, textItem(''), null);
    type('one');
    await store.flush();

    type('two');
    const gate = deferred();
    let writes = 0;
    fs.beforeWrite = async () => {
      if (!writes++) return;
      await gate.promise;
      throw new Error('killed');
    };
    const saving = store.flush();
    await vi.waitFor(() => expect(writes).toBe(2));
    type('three');
    gate.resolve();
    expect(await saving).toBe(false);
    // Only the copy that has what it tried to save is left.
    const [written] = fs.writes.slice(-1);
    expect(savedTexts(written)).toEqual(['two']);
    fs.files.delete(written === MAIN ? BACKUP : MAIN);

    fs.beforeWrite = () => {};
    expect(await store.flush()).toBe(true);
    expect(savedTexts()).toEqual(['three']);
  });

  test.each([
    ['sent and changed: does not bring it back', true, 'one', ['changed in b']],
    ['sent and changed: keeps what was typed since', true, 'two', ['changed in b', 'two']],
    ['changed: does not bring it back', false, 'one', ['changed in b']],
    ['changed: keeps what was typed since', false, 'two', ['changed in b', 'two']],
  ])('half-way, of a new text that b then %s', async (_, isSent, last, expected) => {
    const [a, b] = [await open(), await open()];
    const type = typeInto(a, textItem(''), null);
    const { id } = type('one');
    let writes = 0;
    fs.beforeWrite = () => {
      if (writes++) throw new Error('killed');
    };
    expect(await a.flush()).toBe(false);
    fs.beforeWrite = () => {};

    if (isSent) await b.startSending();
    else await b.receive([]);
    b.put(textItem('changed in b', id), recordOf(b, id));
    expect(await b.flush()).toBe(true);

    if (last !== 'one') type(last);
    expect(await a.flush()).toBe(true);
    expect(savedTexts()).toEqual(expected);
    expect(shownTexts(a)).toEqual(expected);
  });

  test('half-way brings back nothing that was deleted meanwhile', async () => {
    const store = await open();
    fs.beforeWrite = (path) => {
      if (path === MAIN) throw new Error('killed');
    };
    const gone = store.put(textItem('gone'), null)!;
    expect(await store.flush()).toBe(false);
    fs.files.delete(MAIN);
    store.remove(gone);
    fs.beforeWrite = () => {};
    expect(await store.flush()).toBe(true);
    expect(savedTexts()).toEqual([]);
    expect(shownTexts(store)).toEqual([]);
  });
});

describe('the same book in two tabs', () => {
  test('keeps what each of them adds', async () => {
    const [a, b] = [await open(), await open()];
    a.put(textItem('from a'), null);
    b.put(textItem('from b'), null);
    expect(await Promise.all([a.flush(), b.flush()])).toEqual([true, true]);
    expect(savedTexts()).toEqual(['from a', 'from b']);
    expect(shownTexts(await open())).toEqual(['from a', 'from b']);
  });

  test('keeps both edits of one text, and goes on editing its own', async () => {
    const item = textItem('Corrente');
    fs.files.set(MAIN, JSON.stringify(fileWith(item)));
    const [a, b] = [await open(), await open()];
    const typeInB = typeInto(b, item, recordOf(b, item.id));
    a.put({ ...item, text: 'Corrente forte' }, recordOf(a, item.id));
    await a.flush();
    typeInB('Corrente fraca');
    await b.flush();
    expect(savedTexts()).toEqual(['Corrente forte', 'Corrente fraca']);
    expect(shownTexts(b)).toEqual(['Corrente forte', 'Corrente fraca']);

    // The text box in b still knows the text as it was before the save.
    typeInB('Corrente mais fraca');
    await b.flush();
    expect(savedTexts()).toEqual(['Corrente forte', 'Corrente mais fraca']);
    const { notebooks } = readNotebooks(b.getState().records);
    expect(notebooks.get(SECTION.key)!.versions).toHaveLength(1);
  });

  test('moves what was typed during the save to the new version too', async () => {
    const item = textItem('Corrente');
    fs.files.set(MAIN, JSON.stringify(fileWith(item)));
    const [a, b] = [await open(), await open()];
    const typeInB = typeInto(b, item, recordOf(b, item.id));
    a.put({ ...item, text: 'from a' }, recordOf(a, item.id));
    await a.flush();
    const gate = deferred();
    fs.beforeWrite = () => gate.promise;
    typeInB('from b');
    const flushed = b.flush();
    await vi.advanceTimersByTimeAsync(0);
    typeInB('from b, and more');
    gate.resolve();
    expect(await flushed).toBe(true);
    expect(savedTexts()).toEqual(['from a', 'from b, and more']);
    typeInB('from b, and even more');
    await b.flush();
    expect(savedTexts()).toEqual(['from a', 'from b, and even more']);
    const { notebooks } = readNotebooks(b.getState().records);
    expect(notebooks.get(SECTION.key)!.versions).toHaveLength(1);
  });

  test('keeps an edit that arrives from the other while someone types', async () => {
    const item = textItem('Corrente');
    fs.files.set(MAIN, JSON.stringify(fileWith(item)));
    const [a, b] = [await open(), await open()];
    const typeInB = typeInto(b, item, recordOf(b, item.id));
    a.put({ ...item, text: 'from a' }, recordOf(a, item.id));
    await a.flush();
    // Saving anything else brings the edit to b, but not to its open text box.
    b.put(textItem('other'), null);
    await b.flush();
    expect(shownTexts(b)).toEqual(['from a', 'other']);

    typeInB('from b');
    typeInB('from b, and more');
    expect(shownTexts(b)).toEqual(['from a', 'from b, and more', 'other']);
    await b.flush();
    expect(savedTexts()).toEqual(['from a', 'from b, and more', 'other']);
  });

  test('deletes or edits the version that was picked, not the other one', async () => {
    const item = textItem('Corrente');
    fs.files.set(MAIN, JSON.stringify(fileWith(item)));
    const [a, b] = [await open(), await open()];
    const mine = recordOf(b, item.id);
    a.put({ ...item, text: 'from a' }, recordOf(a, item.id));
    await a.flush();
    b.put({ ...item, text: 'from b' }, mine);
    await b.flush();
    expect(shownTexts(b)).toEqual(['from a', 'from b']);

    b.put({ ...item, text: 'from a, edited in b' }, recordOf(b, item.id));
    await b.flush();
    expect(savedTexts()).toEqual(['from a, edited in b', 'from b']);
    b.remove(recordOf(b, item.id));
    await b.flush();
    expect(savedTexts()).toEqual(['from b']);
    expect(shownTexts(b)).toEqual(['from b']);
  });

  test('does not delete what the other changed since', async () => {
    const item = textItem('Corrente');
    fs.files.set(MAIN, JSON.stringify(fileWith(item)));
    const [a, b] = [await open(), await open()];
    const before = recordOf(b, item.id);
    a.put({ ...item, text: 'from a' }, recordOf(a, item.id));
    await a.flush();
    b.put(textItem('other'), null);
    await b.flush();
    b.remove(before);
    await b.flush();
    expect(savedTexts()).toEqual(['from a', 'other']);
    b.remove(recordOf(b, item.id));
    await b.flush();
    expect(savedTexts()).toEqual(['other']);
  });

  test('finds its own version again after a save that failed half-way', async () => {
    const item = textItem('Corrente');
    fs.files.set(MAIN, JSON.stringify(fileWith(item)));
    const [a, b] = [await open(), await open()];
    const typeInB = typeInto(b, item, recordOf(b, item.id));
    a.put({ ...item, text: 'from a' }, recordOf(a, item.id));
    await a.flush();
    typeInB('from b');
    // The file was written, and the backup after it was not.
    fs.files.delete(MAIN);
    fs.beforeWrite = (path) => {
      if (path === BACKUP) throw new Error('killed');
    };
    expect(await b.flush()).toBe(false);
    expect(savedTexts()).toEqual(['from a', 'from b']);
    typeInB('from b, and more');
    fs.beforeWrite = () => {};
    expect(await b.flush()).toBe(true);
    expect(savedTexts()).toEqual(['from a', 'from b, and more']);
  });

  test('adds up the strokes of one drawing', async () => {
    fs.files.set(MAIN, JSON.stringify(fileWith(strokesItem('nb-d', 's1'))));
    const [a, b] = [await open(), await open()];
    a.put(strokesItem('nb-d', 's1', 's2'), recordOf(a, 'nb-d'));
    const drawn = b.put(strokesItem('nb-d', 's1', 's3'), recordOf(b, 'nb-d'));
    await Promise.all([a.flush(), b.flush()]);
    b.put(strokesItem('nb-d', 's1', 's3', 's4'), drawn);
    await b.flush();
    const { notebooks } = readNotebooks((await open()).getState().records);
    const ids = (notebooks.get(SECTION.key)?.strokes ?? []).map((stroke) => stroke.id);
    expect(ids.sort()).toEqual(['s1', 's2', 's3', 's4']);
  });

  test('edits a text that the other is sending as a new item', async () => {
    const item = textItem('sent');
    fs.files.set(MAIN, JSON.stringify({ ...emptyNotebookFile(), records: [encodeItem(item)] }));
    const store = await open();
    const type = typeInto(store, item, recordOf(store, item.id));
    const id = type('sent, and edited')?.id;
    expect(id).not.toBe(item.id);
    expect(shownTexts(store)).toEqual(['sent, and edited']);
    expect(type('sent, and edited more')?.id).toBe(id);
    expect(shownTexts(store)).toEqual(['sent, and edited more']);
    await store.flush();
    expect(savedTexts()).toEqual(['sent, and edited more']);
    const { drafts } = parseNotebookFile(fs.files.get(MAIN)!)!;
    expect(drafts.map((draft) => draft.id)).toEqual([id]);
    expect(decodeRecord(drafts[0]!)).toMatchObject({ item: { origin: item.id } });
  });

  test('can only read without locks', async () => {
    fs.files.set(MAIN, JSON.stringify(fileWith(textItem('kept'))));
    const before = [...fs.files];
    expect((await open()).getState().access).toBe('ready');
    vi.stubGlobal('navigator', {});
    const store = await open();
    expect(store.getState().access).toBe('readonly');
    expect(shownTexts(store)).toEqual(['kept']);
    expect(store.put(textItem('not taken'), null)).toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect([...fs.files]).toEqual(before);
  });
});

describe('files that can not be read', () => {
  test('are reported and left as they are', async () => {
    fs.files.set(MAIN, '{"v":1,');
    fs.files.set(BACKUP, 'damaged');
    const before = [...fs.files];
    const store = await open();
    expect(store.getState()).toMatchObject({ access: 'unreadable', records: [] });
    expect(store.put(textItem('not taken'), null)).toBeNull();
    expect(await store.close()).toBe(true);
    expect([...fs.files]).toEqual(before);
  });

  test('are left as they are when that happens while the book is open', async () => {
    fs.files.set(MAIN, JSON.stringify(fileWith(textItem('kept'))));
    const store = await open();
    expect(shownTexts(store)).toEqual(['kept']);
    fs.files.set(MAIN, '{');
    fs.files.set(BACKUP, '{');
    store.put(textItem('new'), null);
    expect(await store.flush()).toBe(false);
    expect(store.getState().save).toBe('failed');
    expect(shownTexts(store)).toEqual(['kept', 'new']);
    expect([...fs.files.values()]).toEqual(['{', '{']);
  });

  test('that disappear while the book is open are written again whole', async () => {
    fs.files.set(MAIN, JSON.stringify(fileWith(textItem('kept'))));
    const store = await open();
    fs.files.clear();
    store.put(textItem('new'), null);
    expect(await store.flush()).toBe(true);
    expect(savedTexts()).toEqual(['kept', 'new']);
  });
});

describe('a book removed or replaced in another tab', () => {
  test('takes no more changes once its data was deleted', async () => {
    const store = await open();
    store.put(textItem('before'), null);
    await store.flush();
    store.put(textItem('pending'), null);
    fs.files.clear();
    markNotebooksRemoved('h1');
    expect(await store.flush()).toBe(false);
    expect(store.getState()).toMatchObject({ access: 'removed', records: [] });
    expect(store.put(textItem('after'), null)).toBeNull();
    expect([...fs.files]).toEqual([]);
  });

  test('can be annotated when it is opened again', async () => {
    markNotebooksRemoved('h1');
    const store = await open();
    store.put(textItem('new life'), null);
    expect(await store.flush()).toBe(true);
    expect(savedTexts()).toEqual(['new life']);
    markNotebooksRemoved('h1');
    store.put(textItem('too late'), null);
    expect(await store.flush()).toBe(false);
  });

  test('saves to the new file after it was replaced', async () => {
    const item = textItem('old');
    const content = JSON.stringify(fileWith(item));
    fs.files.set(MAIN, content);
    const store = await open();
    store.put({ ...item, text: 'old, edited' }, recordOf(store, item.id));
    fs.files.set('h2/notebooks.json', content);
    fs.files.delete(MAIN);
    markNotebooksMoved('h1', 'h2');
    expect(await store.flush()).toBe(true);
    expect(savedTexts('h2/notebooks.json')).toEqual(['old, edited']);
    expect(fs.files.has(MAIN)).toBe(false);
    store.put(textItem('next'), null);
    await store.flush();
    expect(savedTexts('h2/notebooks.json')).toEqual(['next', 'old, edited']);
  });

  test('is found again after it was replaced back', async () => {
    const store = await open();
    markNotebooksMoved('h1', 'h2');
    markNotebooksMoved('h2', 'h1');
    store.put(textItem('back'), null);
    expect(await store.flush()).toBe(true);
    expect(savedTexts()).toEqual(['back']);

    const other = await open('h2');
    markNotebooksRemoved('h1');
    other.put(textItem('other book'), null);
    expect(await other.flush()).toBe(true);
    expect(savedTexts('h2/notebooks.json')).toEqual(['other book']);
  });
});
