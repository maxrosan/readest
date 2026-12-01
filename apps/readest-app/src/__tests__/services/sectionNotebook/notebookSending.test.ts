import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { NotebookItem, NotebookRecord, TextItem } from '@/services/sectionNotebook/types';
import { createItemId, decodeRecord, encodeItem } from '@/services/sectionNotebook/codec';
import {
  emptyNotebookFile,
  parseNotebookFile,
  type NotebookFile,
} from '@/services/sectionNotebook/file';
import { byteLength, joinStrokes, MAX_ITEM_BYTES } from '@/services/sectionNotebook/limits';
import { readNotebooks } from '@/services/sectionNotebook/merge';
import { NotebookStore } from '@/services/sectionNotebook/store';
import { markNotebooksMoved, markNotebooksRemoved } from '@/services/sectionNotebook/storage';
import { deferred, FakeFs, FakeLocks } from './helpers';

const MAIN = 'h1/notebooks.json';
const SECTION = { key: 'toc:a', title: '1.2' };

const textItem = (text: string, id = createItemId()): TextItem => ({
  id,
  section: SECTION,
  createdAt: 1000,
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
const removalItem = (...strokes: string[]): NotebookItem => ({
  id: createItemId(),
  section: SECTION,
  createdAt: 1000,
  kind: 'removal',
  strokes,
});
const deleted = (id: string): NotebookRecord => ({ id, note: '', createdAt: 1000, deletedAt: 50 });

let fs: FakeFs;
let opened: NotebookStore[];

const saved = (path = MAIN): NotebookFile => {
  const file = parseNotebookFile(fs.files.get(path) ?? '');
  expect(file).not.toBeNull();
  return file!;
};
const save = (fields: Partial<NotebookFile>) =>
  fs.files.set(MAIN, JSON.stringify({ ...emptyNotebookFile(), ...fields }));
const open = async () => {
  const store = new NotebookStore(fs, 'h1');
  opened.push(store);
  await store.load();
  return store;
};
const textsOf = (records: NotebookRecord[]) =>
  (readNotebooks(records).notebooks.get(SECTION.key)?.texts ?? []).map(({ text }) => text).sort();
const strokesOf = (records: NotebookRecord[]) =>
  (readNotebooks(records).notebooks.get(SECTION.key)?.strokes ?? []).map(({ id }) => id).sort();
const ids = (records: NotebookRecord[] | null) => records?.map(({ id }) => id).sort();

beforeEach(() => {
  fs = new FakeFs();
  opened = [];
  localStorage.clear();
  vi.stubGlobal('navigator', { ...globalThis.navigator, locks: new FakeLocks() });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  fs.beforeWrite = () => {};
  for (const store of opened) await store.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('items about to be sent', () => {
  test('can no longer change, and that is saved first', async () => {
    const store = await open();
    const item = textItem('sending');
    const record = store.put(item, null)!;
    expect(ids(await store.startSending())).toEqual([item.id]);
    expect(saved()).toEqual({ v: 1, records: [record], drafts: [] });
    expect(store.getState()).toMatchObject({ save: 'saved', records: [record] });

    // After a restart in the middle of it, an edit is another item.
    const reopened = await open();
    const edited = reopened.put({ ...item, text: 'edited' }, record)!;
    expect(edited.id).not.toBe(item.id);
    await reopened.flush();
    expect(saved().records).toMatchObject([{ id: item.id, note: '' }]);
    expect(textsOf(saved().drafts)).toEqual(['edited']);
  });

  test('are not given to send unless that could be saved', async () => {
    const store = await open();
    store.put(textItem('kept'), null);
    await store.flush();
    fs.beforeWrite = () => {
      throw new Error('disk full');
    };
    expect(await store.startSending()).toBeNull();
    expect(textsOf(store.getState().records)).toEqual(['kept']);
    expect(saved().records).toEqual([]);
    fs.beforeWrite = () => {};
    expect(await store.startSending()).toHaveLength(1);
    expect(saved().records).toHaveLength(1);
  });

  test('leave out the text someone is typing, until they stop', async () => {
    const store = await open();
    const item = textItem('typ');
    let typing = store.put(item, null)!;
    store.setEditing(typing);
    const other = store.put(textItem('done'), null)!;
    expect(ids(await store.startSending())).toEqual([other.id]);

    typing = store.put({ ...item, text: 'typing' }, typing)!;
    expect(typing.id).toBe(item.id);
    expect(ids(await store.startSending())).toEqual([other.id]);
    expect(textsOf(saved().drafts)).toEqual(['typing']);

    store.setEditing(null);
    expect(ids(await store.startSending())).toEqual([item.id, other.id].sort());
    expect(saved().drafts).toEqual([]);
  });

  test('leave out that text also after it went on under another id', async () => {
    const item = textItem('sent');
    save({ records: [encodeItem(item)] });
    const store = await open();
    const [sent] = store.getState().records;
    store.setEditing(sent!);
    const edited = store.put({ ...item, text: 'edited' }, sent!)!;
    expect(edited.id).not.toBe(item.id);
    expect(ids(await store.startSending())).toEqual([item.id]);
    expect(ids(saved().drafts)).toEqual([edited.id]);

    // And when another tab made it go on under another one, at the save.
    const [a, b] = [await open(), await open()];
    const mine = b.getState().records.find(({ id }) => id === edited.id)!;
    b.setEditing(mine);
    a.put({ ...item, id: edited.id, text: 'from a' }, mine);
    await a.flush();
    b.put({ ...item, text: 'from b' }, mine);
    await b.startSending();
    expect(textsOf(saved().drafts)).toEqual(['from b']);
    expect(textsOf(saved().records)).toEqual(['from a']);
  });

  test('take an edit made meanwhile as a new one', async () => {
    const store = await open();
    const item = textItem('one');
    const record = store.put(item, null)!;
    const gate = deferred();
    fs.beforeWrite = () => gate.promise;
    const sending = store.startSending();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const edited = store.put({ ...item, text: 'two' }, record)!;
    gate.resolve();
    expect(textsOf((await sending)!)).toEqual(['one']);
    expect(textsOf(store.getState().records)).toEqual(['two']);

    store.put({ ...item, text: 'three' }, edited);
    await store.flush();
    expect(textsOf([...saved().records, ...saved().drafts])).toEqual(['three']);
    expect(saved().drafts.map(({ id }) => id)).not.toContain(item.id);
    const { notebooks } = readNotebooks(store.getState().records);
    expect(notebooks.get(SECTION.key)!.versions).toEqual([]);
  });

  test('keep strokes drawn meanwhile for the next time', async () => {
    const store = await open();
    const drawn = store.put(strokesItem('nb-d', 's1'), null)!;
    const gate = deferred();
    fs.beforeWrite = () => gate.promise;
    const sending = store.startSending();
    await new Promise((resolve) => setTimeout(resolve, 5));
    store.put(strokesItem('nb-d', 's1', 's2'), drawn);
    gate.resolve();
    expect(strokesOf((await sending)!)).toEqual(['s1']);
    expect(strokesOf(store.getState().records)).toEqual(['s1', 's2']);
    expect(strokesOf((await store.startSending())!)).toEqual(['s1', 's2']);
    expect(saved().records.find(({ id }) => id === 'nb-d')!.note).not.toContain('s2');
  });

  test('are split when they are too large, and stay one for who draws them', async () => {
    const store = await open();
    const points = Array.from({ length: 40000 }, (_, i): [number, number] => [0.1234, i / 1000]);
    const item = {
      ...strokesItem('nb-d', 'long'),
      strokes: [{ id: 'long', color: 'ink', width: 0.01, points }],
    } as NotebookItem;
    const drawn = store.put(item, null)!;
    const sent = (await store.startSending())!;
    expect(sent.length).toBeGreaterThan(1);
    for (const { note } of sent) expect(byteLength(note)).toBeLessThanOrEqual(MAX_ITEM_BYTES);
    expect(readNotebooks(sent).notebooks.get(SECTION.key)!.strokes).toMatchObject([{ points }]);

    store.put(item, drawn);
    await store.flush();
    expect(saved().drafts).toEqual([]);
  });

  test('do not include the content of a drawing that was erased', async () => {
    const store = await open();
    store.put(strokesItem('nb-d', 's1', 's2'), null);
    store.put(strokesItem('nb-e', 's3', 's4'), null);
    store.put(removalItem('s1', 's2', 's3'), null);
    const sent = (await store.startSending())!;
    expect(sent.find(({ id }) => id === 'nb-d')).toMatchObject({
      note: '',
      deletedAt: expect.any(Number),
    });
    expect(strokesOf(sent)).toEqual(['s4']);
    expect(strokesOf(store.getState().records)).toEqual(['s4']);
  });
});

describe('items received', () => {
  test('are saved and shown beside those here', async () => {
    const store = await open();
    store.put(textItem('mine'), null);
    const remote = encodeItem(textItem('theirs'));
    expect(await store.receive([remote])).toBe(true);
    expect(textsOf(store.getState().records)).toEqual(['mine', 'theirs']);
    expect(saved().records).toEqual([remote]);
    expect(textsOf(saved().drafts)).toEqual(['mine']);
    expect(store.getState().save).toBe('saved');
  });

  test('write nothing when there is nothing new', async () => {
    const store = await open();
    const remote = [encodeItem(textItem('theirs')), deleted('nb-gone')];
    expect(await store.receive(remote)).toBe(true);
    expect(saved().records).toHaveLength(2);
    const { length } = fs.writes;
    const listener = vi.fn();
    store.subscribe(listener);
    expect(await store.receive(remote)).toBe(true);
    expect(await store.receive([])).toBe(true);
    expect(await store.startSending()).toHaveLength(2);
    expect(fs.writes).toHaveLength(length);
    expect(listener).not.toHaveBeenCalled();
  });

  test('never bring back what was deleted here', async () => {
    const item = textItem('old copy');
    save({ records: [deleted(item.id)] });
    const store = await open();
    expect(await store.receive([encodeItem(item), encodeItem(textItem('new'))])).toBe(true);
    expect(textsOf(saved().records)).toEqual(['new']);
    expect(saved().records.find(({ id }) => id === item.id)).toEqual(deleted(item.id));
  });

  test('delete what was deleted elsewhere, but not an edit of it', async () => {
    const [gone, edited] = [textItem('gone'), textItem('before')];
    save({ records: [encodeItem(gone), encodeItem(edited)] });
    const store = await open();
    const record = store.getState().records.find(({ id }) => id === edited.id)!;
    store.put({ ...edited, text: 'after' }, record);
    expect(await store.receive([deleted(gone.id), deleted(edited.id)])).toBe(true);
    expect(textsOf(store.getState().records)).toEqual(['after']);
  });

  test('do not disturb the text someone is typing', async () => {
    const store = await open();
    const item = textItem('typ');
    const typing = store.put(item, null)!;
    const gate = deferred();
    fs.beforeWrite = () => gate.promise;
    const receiving = store.receive([encodeItem(textItem('theirs'))]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const more = store.put({ ...item, text: 'typing' }, typing)!;
    expect(more.id).toBe(item.id);
    gate.resolve();
    expect(await receiving).toBe(true);
    expect(textsOf(store.getState().records)).toEqual(['theirs', 'typing']);
    store.put({ ...item, text: 'typing on' }, more);
    await store.flush();
    expect(textsOf(saved().drafts)).toEqual(['typing on']);
  });

  test('are not taken as received when they can not be saved', async () => {
    const store = await open();
    fs.beforeWrite = () => {
      throw new Error('disk full');
    };
    expect(await store.receive([encodeItem(textItem('theirs'))])).toBe(false);
    expect(textsOf(store.getState().records)).toEqual([]);
    fs.beforeWrite = () => {};
    expect(await store.receive([encodeItem(textItem('again'))])).toBe(true);
    expect(textsOf(saved().records)).toEqual(['again']);
  });

  test('go to the file of a replaced book, and to none of a removed one', async () => {
    const [replaced, removed] = [await open(), await open()];
    expect([replaced.getBookHash(), replaced.isCurrent()]).toEqual(['h1', true]);
    markNotebooksMoved('h1', 'h2');
    expect(replaced.isCurrent()).toBe(false);
    expect(await replaced.receive([encodeItem(textItem('theirs'))])).toBe(true);
    expect([replaced.getBookHash(), replaced.isCurrent()]).toEqual(['h2', true]);
    expect(textsOf(saved('h2/notebooks.json').records)).toEqual(['theirs']);

    markNotebooksRemoved('h1');
    expect(removed.isCurrent()).toBe(false);
    expect(await removed.receive([encodeItem(textItem('theirs'))])).toBe(false);
    expect(await removed.startSending()).toBeNull();
    expect(removed.getState().access).toBe('removed');
    expect(fs.files.has(MAIN)).toBe(false);
  });

  test('still arrive after the notebook was closed', async () => {
    const store = await open();
    store.put(textItem('last'), null);
    await store.close();
    expect(await store.startSending()).toHaveLength(1);
    expect(await store.receive([encodeItem(textItem('theirs'))])).toBe(true);
    expect(textsOf(saved().records)).toEqual(['last', 'theirs']);
  });
});

test('a stroke that is there whole is not shown in parts as well', () => {
  const whole = { id: 's', color: 'ink', width: 1, points: [[0, 0] as [number, number]] };
  const joined = joinStrokes([{ ...whole, part: 0 }, whole, { ...whole, part: 1 }]);
  expect(joined).toEqual([whole]);
  expect(decodeRecord(encodeItem(textItem('a'))).status).toBe('ok');
});
