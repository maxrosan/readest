import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import fc from 'fast-check';
import type { NotebookItem, TextItem } from '@/services/sectionNotebook/types';
import { createItemId, decodeRecord, encodeItem } from '@/services/sectionNotebook/codec';
import { NotebookDocument } from '@/services/sectionNotebook/document';
import { MAX_TEXT_BYTES } from '@/services/sectionNotebook/limits';
import { readNotebooks } from '@/services/sectionNotebook/merge';
import { NotebookStore } from '@/services/sectionNotebook/store';
import { markNotebooksRemoved, withNotebookLock } from '@/services/sectionNotebook/storage';
import { FakeFs, FakeLocks } from './helpers';

const SECTION = { key: 'toc:a', title: '1.2' };
const OTHER = { key: 'toc:b', title: '1.3' };
const BOX = { x: 0.1, y: 0.2, width: 0.5 };

let fs: FakeFs;
let store: NotebookStore;
let doc: NotebookDocument;
let stores: NotebookStore[];

const openStore = async () => {
  const opened = new NotebookStore(fs, 'h1');
  stores.push(opened);
  await opened.load();
  return opened;
};

/** A straight stroke, told apart by where it is. */
const line = (y: number, x = 0.2) => ({
  color: 'ink',
  width: 0.006,
  points: [
    [x, y, 0.5],
    [x + 0.2, y, 0.9],
  ] as [number, number, number][],
});
const draw = (y: number, x?: number, on = doc) => on.addStroke(line(y, x));
const type = (text: string, place = BOX, on = doc) => {
  on.startText({ ...place, color: 'ink' });
  for (let i = 1; i <= text.length; i++) on.setText(text.slice(0, i));
  on.finishText();
};
const texts = (on = doc) =>
  on
    .getState()
    .content.texts.map(({ text }) => text)
    .sort();
const strokes = (on = doc) =>
  on
    .getState()
    .content.strokes.map(({ points }) => points[0]![1])
    .sort();
const strokeIds = (on = doc) => on.getState().content.strokes.map(({ id }) => id);
const onlyText = (on = doc) => {
  const [item, ...rest] = on.getState().content.texts;
  expect(rest).toEqual([]);
  expect(item).toBeDefined();
  return item!;
};
/** All there is to see, whatever its ids. */
const look = () => {
  const { content } = doc.getState();
  return {
    paper: content.paper,
    texts: content.texts.map(({ text, x, y, color }) => [text, x, y, color].join()).sort(),
    quotes: content.quotes.map(({ text, x, y }) => [text, x, y].join()).sort(),
    strokes: content.strokes.map(({ points, color }) => JSON.stringify([points, color])).sort(),
  };
};
const eraseAt = (y: number, on = doc) => {
  on.erase([[0.3, y]], 0.01);
  on.endErase();
};
const liveIds = () =>
  store
    .getState()
    .records.filter(({ deletedAt }) => deletedAt === undefined)
    .map(({ id }) => id);
const deletedIds = () =>
  store
    .getState()
    .records.filter(({ deletedAt }) => deletedAt !== undefined)
    .map(({ id }) => id);
const selectAll = () =>
  doc.select({
    strokes: strokeIds(),
    items: [...doc.getState().content.texts, ...doc.getState().content.quotes].map(({ id }) => id),
  });
const deleteElsewhere = (id: string) =>
  store.receive([{ id, note: '', createdAt: 1000, deletedAt: 2000 }]);
const addElsewhere = (item: NotebookItem) => store.receive([encodeItem(item)]);
const remoteText = (text: string): TextItem => ({
  id: createItemId(),
  section: SECTION,
  createdAt: 1000,
  kind: 'text',
  text,
  ...BOX,
  color: 'ink',
});

beforeEach(async () => {
  fs = new FakeFs();
  stores = [];
  localStorage.clear();
  vi.stubGlobal('navigator', { ...globalThis.navigator, locks: new FakeLocks() });
  store = await openStore();
  doc = new NotebookDocument(store, SECTION);
});

afterEach(async () => {
  for (const opened of stores) await opened.close();
  vi.unstubAllGlobals();
});

describe('a notebook', () => {
  test('starts empty, with dotted paper', () => {
    expect(doc.getState()).toEqual({
      content: {
        section: SECTION,
        paper: 'dots',
        strokes: [],
        texts: [],
        quotes: [],
        versions: [],
      },
      selection: { strokes: [], items: [] },
      editing: null,
      canUndo: false,
      canRedo: false,
      canPaste: false,
    });
  });

  test('has what is put in it, where it was put, and saves it', async () => {
    type('Current');
    draw(0.4);
    doc.addQuote({ ...BOX, y: 3, text: 'A passage', target: 'epubcfi(/6/4!/4/2)' });
    doc.setPaper('lines');

    const { content } = doc.getState();
    expect(content.texts).toMatchObject([{ text: 'Current', ...BOX, color: 'ink' }]);
    expect(content.strokes).toMatchObject([line(0.4)]);
    expect(content.quotes).toMatchObject([
      { text: 'A passage', target: 'epubcfi(/6/4!/4/2)', y: 3 },
    ]);
    expect(content.paper).toBe('lines');

    expect(await store.flush()).toBe(true);
    const again = new NotebookDocument(await openStore(), SECTION);
    expect(again.getState().content).toEqual(content);
  });

  test('does not show or change that of another section', () => {
    const other = new NotebookDocument(store, OTHER);
    draw(0.4, 0.2, other);
    type('Other', BOX, other);
    other.setPaper('blank');
    draw(0.6);
    expect(strokes()).toEqual([0.6]);
    expect(texts()).toEqual([]);
    expect(doc.getState().content.paper).toBe('dots');
    doc.undo();
    expect(doc.getState().canUndo).toBe(false);
    expect(strokes(other)).toEqual([0.4]);
  });

  test('tells those who listen once for each action, and gives them one state', () => {
    draw(0.1);
    draw(0.2);
    type('a');
    selectAll();
    const listener = vi.fn();
    const stop = doc.subscribe(listener);
    const before = doc.getState();
    expect(doc.getState()).toBe(before);
    doc.moveSelection(0.1, 0.1);
    expect(listener).toHaveBeenCalledOnce();
    expect(doc.getState()).not.toBe(before);
    expect(doc.getState()).toBe(doc.getState());
    stop();
    doc.undo();
    expect(listener).toHaveBeenCalledOnce();
  });

  test('tells those who listen about what comes from another device, until it is closed', async () => {
    const listener = vi.fn();
    doc.subscribe(listener);
    await addElsewhere(remoteText('one'));
    expect(listener).toHaveBeenCalled();
    expect(texts()).toEqual(['one']);
    doc.close();
    listener.mockClear();
    await addElsewhere(remoteText('two'));
    expect(listener).not.toHaveBeenCalled();
  });

  test('can not be changed while its file can not be', async () => {
    draw(0.4);
    await store.flush();
    await withNotebookLock('h1', async () => markNotebooksRemoved('h1'));
    draw(0.5);
    expect(await store.flush()).toBe(false);
    expect(store.getState().access).toBe('removed');
    draw(0.6);
    type('a');
    doc.setPaper('lines');
    doc.undo();
    expect(doc.getState().content).toMatchObject({ strokes: [], texts: [], paper: 'dots' });
    expect(doc.getState().editing).toBe(null);
  });
});

describe('strokes', () => {
  test('drawn one after the other share an item until it is sent', async () => {
    draw(0.1);
    draw(0.2);
    expect(liveIds()).toHaveLength(1);
    await store.flush();
    draw(0.3);
    expect(liveIds()).toHaveLength(1);
    const [sent] = (await store.startSending())!;
    draw(0.4);
    draw(0.5);
    expect(strokes()).toEqual([0.1, 0.2, 0.3, 0.4, 0.5]);
    await store.flush();
    expect(liveIds()).toHaveLength(2);
    expect(store.getState().records.find(({ id }) => id === sent!.id)).toEqual(sent);
  });

  test('go on in another item before one gets slow to save', () => {
    const points = Array.from({ length: 6000 }, (_, i) => [0.1234, i / 1000] as [number, number]);
    for (let i = 0; i < 3; i++) doc.addStroke({ color: 'ink', width: 0.01, points });
    expect(doc.getState().content.strokes).toHaveLength(3);
    expect(liveIds().length).toBeGreaterThan(1);
  });

  test('without points are not added', () => {
    doc.addStroke({ color: 'ink', width: 0.01, points: [] });
    expect(liveIds()).toEqual([]);
    expect(doc.getState().canUndo).toBe(false);
  });

  test('are erased whole when touched anywhere, with the width they are drawn with', () => {
    draw(0.1);
    doc.addStroke({ ...line(0.2), width: 0.1 });
    draw(0.5);
    doc.erase([[0.3, 0.25]], 0.005);
    doc.endErase();
    expect(strokes()).toEqual([0.1, 0.5]);
    // Between two samples, the path passes over the stroke.
    doc.erase(
      [
        [0.25, 0.45],
        [0.25, 0.55],
      ],
      0.005,
    );
    expect(strokes()).toEqual([0.1]);
    doc.erase([[0.9, 0.1]], 0.005);
    expect(strokes()).toEqual([0.1]);
  });

  test('drawn elsewhere can be erased, without a trace once all of an item is', async () => {
    const id = createItemId();
    const drawn = [line(0.1), line(0.2)].map((stroke, i) => ({ ...stroke, id: `s${i}` }));
    await addElsewhere({
      id,
      section: SECTION,
      createdAt: 1000,
      kind: 'strokes',
      strokes: drawn,
    });
    eraseAt(0.1);
    eraseAt(0.2);
    expect(strokes()).toEqual([]);
    await store.startSending();
    expect(store.getState().records.find((record) => record.id === id)).toMatchObject({ note: '' });
  });

  test('too long for one item are erased and restored whole', async () => {
    const points = Array.from(
      { length: 40_000 },
      (_, i) => [0.1234, i / 1000, 0.55] as [number, number, number],
    );
    doc.addStroke({ color: 'ink', width: 0.01, points });
    await store.startSending();
    expect(liveIds().length).toBeGreaterThan(1);
    eraseAt(1.2);
    expect(doc.getState().content.strokes).toHaveLength(1);
    doc.erase([[0.1234, 30]], 0.01);
    doc.endErase();
    expect(doc.getState().content.strokes).toEqual([]);
    doc.undo();
    expect(doc.getState().content.strokes).toMatchObject([{ points }]);
  });
});

describe('typed text', () => {
  test('is saved while it is typed, under one item', () => {
    doc.startText({ ...BOX, color: 'ink' });
    expect(liveIds()).toEqual([]);
    expect(doc.getState().editing).toMatchObject({ id: null, item: { text: '', ...BOX } });
    doc.setText('A');
    const [id] = liveIds();
    expect(doc.getState().editing).toMatchObject({ id, item: { text: 'A' } });
    doc.setText('AB');
    expect(liveIds()).toEqual([id]);
    expect(texts()).toEqual(['AB']);
    doc.finishText();
    expect(doc.getState().editing).toBe(null);
  });

  test('is not sent while it is typed', async () => {
    doc.startText({ ...BOX, color: 'ink' });
    doc.setText('A');
    expect(await store.startSending()).toEqual([]);
    doc.finishText();
    expect(await store.startSending()).toHaveLength(1);

    const { id } = onlyText();
    doc.editText(id);
    doc.setText('AB');
    doc.setText('ABC');
    // Only what was sent before and its deletion: not the new text.
    const sent = (await store.startSending())!;
    expect(sent.map(({ note }) => note)).toEqual(['']);
    doc.finishText();
    expect(texts()).toEqual(['ABC']);
    expect(onlyText().origin).toBe(id);
  });

  test('is not kept when there is nothing to see in it', () => {
    doc.startText({ ...BOX, color: 'ink' });
    doc.finishText();
    doc.startText({ ...BOX, color: 'ink' });
    doc.setText(' \n');
    expect(liveIds()).toEqual([]);
    doc.setText('A');
    doc.setText('');
    expect(liveIds()).toEqual([]);
    doc.finishText();
    expect(doc.getState().canUndo).toBe(false);
  });

  test('is removed when all of it is deleted, and can be undone', () => {
    type('Current');
    doc.editText(onlyText().id);
    doc.setText('');
    expect(texts()).toEqual([]);
    expect(doc.getState().editing?.item.text).toBe('');
    doc.finishText();
    doc.undo();
    expect(texts()).toEqual(['Current']);
  });

  test('goes on after all of it was deleted', () => {
    type('Current');
    doc.editText(onlyText().id);
    doc.setText('');
    doc.setText('New');
    doc.finishText();
    expect(texts()).toEqual(['New']);
    doc.undo();
    expect(texts()).toEqual(['Current']);
    doc.redo();
    expect(texts()).toEqual(['New']);
  });

  test('is refused, not cut, when it is too long', () => {
    doc.startText({ ...BOX, color: 'ink' });
    expect(doc.setText('é'.repeat(MAX_TEXT_BYTES / 2))).toBe(true);
    expect(doc.setText('é'.repeat(MAX_TEXT_BYTES / 2) + 'a')).toBe(false);
    doc.finishText();
    expect(onlyText().text).toHaveLength(MAX_TEXT_BYTES / 2);
    const quote = { ...BOX, text: 'a'.repeat(MAX_TEXT_BYTES + 1), target: 'epubcfi(/6/4)' };
    expect(doc.addQuote(quote)).toBe(false);
    expect(doc.getState().content.quotes).toEqual([]);
  });

  test('leaves nothing to undo when it is left as it was', () => {
    type('Current');
    const { id } = onlyText();
    doc.editText(id);
    doc.finishText();
    doc.editText(id);
    doc.setText('Currents');
    doc.setText('Current');
    doc.finishText();
    doc.undo();
    expect(texts()).toEqual([]);
  });

  test('is kept along with what another device made of it meanwhile', async () => {
    const before = remoteText('Current');
    await addElsewhere(before);
    doc.editText(before.id);
    doc.setText('Strong current');
    await addElsewhere({ ...remoteText('Weak current'), origin: before.id });
    await deleteElsewhere(before.id);
    doc.setText('Strong current!');
    doc.finishText();
    expect(texts()).toEqual(['Strong current!', 'Weak current']);
    const { content } = doc.getState();
    expect(content.versions).toEqual([content.texts.map(({ id }) => id).sort()]);
  });

  test('starting another ends the one being typed', () => {
    doc.startText({ ...BOX, color: 'ink' });
    doc.setText('One');
    doc.startText({ ...BOX, y: 1, color: 'ink' });
    doc.setText('Two');
    doc.finishText();
    expect(texts()).toEqual(['One', 'Two']);
    doc.undo();
    expect(texts()).toEqual(['One']);
  });

  test('can not be edited once it is gone', () => {
    doc.editText('missing');
    expect(doc.getState().editing).toBe(null);
  });
});

describe('the paper', () => {
  test('of every device is replaced, whatever their clocks say', async () => {
    await addElsewhere({
      id: createItemId(),
      section: SECTION,
      createdAt: Date.now() + 1e9,
      kind: 'paper',
      paper: 'blank',
    });
    expect(doc.getState().content.paper).toBe('blank');
    doc.setPaper('lines');
    expect(doc.getState().content.paper).toBe('lines');
    expect(liveIds()).toHaveLength(1);
    await store.startSending();
    doc.setPaper('dots');
    expect(doc.getState().content.paper).toBe('dots');
    expect(liveIds()).toHaveLength(1);
  });

  test('can be undone, and nothing is added for the one it already has', () => {
    doc.setPaper('dots');
    expect(doc.getState().canUndo).toBe(false);
    doc.setPaper('lines');
    doc.setPaper('lines');
    doc.setPaper('blank');
    doc.undo();
    expect(doc.getState().content.paper).toBe('lines');
    doc.undo();
    expect(doc.getState().content.paper).toBe('dots');
    expect(doc.getState().canUndo).toBe(false);
    doc.redo();
    doc.redo();
    expect(doc.getState().content.paper).toBe('blank');
  });

  test('leaves the notes where they are', () => {
    draw(0.4);
    type('Current');
    const { texts: before, strokes: drawn } = doc.getState().content;
    doc.setPaper('blank');
    expect(doc.getState().content).toMatchObject({ texts: before, strokes: drawn });
  });
});

describe('a selection', () => {
  test('moves and changes color together, and stays selected', async () => {
    draw(0.4);
    draw(0.9);
    type('Current');
    doc.addQuote({ ...BOX, y: 0.6, text: 'A passage', target: 'epubcfi(/6/4)' });
    await store.startSending();
    const { content } = doc.getState();
    expect([strokes(), texts()]).toEqual([[0.4, 0.9], ['Current']]);
    doc.select({
      strokes: [strokeIds()[0]!],
      items: [content.texts[0]!.id, content.quotes[0]!.id],
    });

    doc.recolorSelection('#1f6feb');
    doc.moveSelection(0.1, 0.25);

    const after = doc.getState();
    expect(after.content.texts).toMatchObject([
      { text: 'Current', x: 0.2, y: 0.45, width: 0.5, color: '#1f6feb' },
    ]);
    expect(after.content.quotes[0]).toMatchObject({ x: 0.2, y: 0.85, target: 'epubcfi(/6/4)' });
    expect(after.content.quotes[0]).not.toHaveProperty('color');
    const moved = after.content.strokes.find(({ color }) => color === '#1f6feb')!;
    expect(moved.points).toEqual([
      [0.3, 0.65, 0.5],
      [0.5, 0.65, 0.9],
    ]);
    expect(strokes()).toEqual([0.65, 0.9]);
    expect(after.selection).toEqual({
      strokes: [moved.id],
      items: [after.content.texts[0]!.id, after.content.quotes[0]!.id],
    });

    doc.undo();
    doc.undo();
    expect(doc.getState().content.texts).toMatchObject([{ ...BOX, color: 'ink' }]);
    expect(strokes()).toEqual([0.4, 0.9]);
    doc.redo();
    doc.redo();
    expect(strokes()).toEqual([0.65, 0.9]);
    expect(onlyText()).toMatchObject({ x: 0.2, y: 0.45, color: '#1f6feb' });
  });

  test('keeps its shape at the edges of the notebook', () => {
    draw(0.1, 0.1);
    draw(0.4, 0.7);
    type('Current', { x: 0.3, y: 0.2, width: 0.5 });
    selectAll();
    expect(doc.limitMove(-0.5, -0.5)).toEqual([-0.1, -0.1]);
    expect(doc.limitMove(0.5, 9)[0]).toBeCloseTo(0.1);
    expect(doc.limitMove(0.5, 9)[1]).toBe(9);
    doc.moveSelection(0.5, -0.5);
    expect(onlyText().x).toBeCloseTo(0.4);
    expect(onlyText().y).toBeCloseTo(0.1);
    expect(strokes()).toEqual([0, 0.3]);
  });

  test('moves an item from where it is shown', () => {
    type('Current');
    selectAll();
    doc.moveSelection(0, 0.1, new Map([[onlyText().id, 0.7]]));
    expect(onlyText().y).toBeCloseTo(0.8);
  });

  test('can be removed and brought back in one step', async () => {
    draw(0.1);
    draw(0.2);
    type('Current');
    await store.startSending();
    const before = [...liveIds(), ...strokeIds()];
    selectAll();
    doc.removeSelection();
    expect(doc.getState().content).toMatchObject({ strokes: [], texts: [] });
    expect(doc.getState().selection).toEqual({ strokes: [], items: [] });
    doc.undo();
    expect(strokes()).toEqual([0.1, 0.2]);
    expect(texts()).toEqual(['Current']);
    // Nothing that was deleted comes back under its id.
    expect(before).not.toContain(onlyText().id);
    for (const id of strokeIds()) expect(before).not.toContain(id);
  });

  test('does nothing when there is none', () => {
    draw(0.1);
    doc.select({ strokes: ['missing'], items: ['missing'] });
    expect(doc.getState().selection).toEqual({ strokes: [], items: [] });
    doc.moveSelection(0.1, 0.1);
    doc.recolorSelection('#1f6feb');
    doc.removeSelection();
    doc.copySelection();
    expect(doc.getState().canPaste).toBe(false);
    doc.undo();
    expect(strokes()).toEqual([]);
  });

  test('loses what is deleted on another device', async () => {
    const text = remoteText('one');
    await addElsewhere(text);
    draw(0.1);
    selectAll();
    expect(doc.getState().selection.items).toEqual([text.id]);
    await deleteElsewhere(text.id);
    expect(doc.getState().selection).toEqual({ strokes: strokeIds(), items: [] });
  });

  test('copies to another notebook, and neither changes the other', async () => {
    draw(0.5);
    type('Current');
    await store.startSending();
    selectAll();
    doc.copySelection();
    doc.removeSelection();
    doc.undo();

    const other = new NotebookDocument(store, OTHER);
    expect(other.getState().canPaste).toBe(true);
    other.paste(2);
    // The highest is at the place given, and the rest keeps its distance.
    expect(onlyText(other)).toMatchObject({ text: 'Current', x: 0.1, y: 2, section: OTHER });
    expect(strokes(other)[0]).toBeCloseTo(2.3);
    expect(other.getState().selection).toEqual({
      strokes: strokeIds(other),
      items: [onlyText(other).id],
    });
    expect(onlyText(other)).not.toHaveProperty('origin');
    expect(readNotebooks(store.getState().records).notebooks.get(OTHER.key)!.versions).toEqual([]);

    other.recolorSelection('#1f6feb');
    expect(onlyText()).toMatchObject({ color: 'ink', ...BOX });
    eraseAt(0.5);
    expect(strokes()).toEqual([]);
    expect(other.getState().content.strokes).toMatchObject([{ color: '#1f6feb' }]);

    other.undo();
    other.undo();
    expect(other.getState().content).toMatchObject({ strokes: [], texts: [] });
    expect(texts()).toEqual(['Current']);
  });

  test('pastes as many copies as asked for, also of what was removed since', () => {
    type('Current');
    selectAll();
    doc.copySelection();
    doc.removeSelection();
    doc.paste(1);
    doc.paste(1);
    expect(texts()).toEqual(['Current', 'Current']);
    expect(doc.getState().content.versions).toEqual([]);
  });

  test('copied is only for the same book', async () => {
    draw(0.5);
    selectAll();
    doc.copySelection();
    const otherBook = new NotebookStore(fs, 'h2');
    stores.push(otherBook);
    await otherBook.load();
    expect(new NotebookDocument(otherBook, SECTION).getState().canPaste).toBe(false);
  });
});

describe('undo and redo', () => {
  test('go through text and strokes in the order they were made', () => {
    type('Current');
    draw(0.4);
    doc.undo();
    expect([strokes(), texts()]).toEqual([[], ['Current']]);
    doc.undo();
    expect([strokes(), texts()]).toEqual([[], []]);
    expect(doc.getState()).toMatchObject({ canUndo: false, canRedo: true });
    doc.redo();
    expect([strokes(), texts()]).toEqual([[], ['Current']]);
    doc.redo();
    expect([strokes(), texts()]).toEqual([[0.4], ['Current']]);
    expect(doc.getState()).toMatchObject({ canUndo: true, canRedo: false });
  });

  test('go through every kind of change, also once all of it was sent', async () => {
    const seen: unknown[] = [];
    const actions = [
      () => type('Current'),
      () => draw(0.4),
      () => {
        doc.editText(onlyText().id);
        doc.setText('Strong current');
        doc.finishText();
      },
      () => doc.addQuote({ ...BOX, y: 0.6, text: 'A passage', target: 'epubcfi(/6/4)' }),
      () => draw(0.7),
      () => eraseAt(0.4),
      () => doc.setPaper('lines'),
      () => {
        selectAll();
        doc.moveSelection(0.05, 0.05);
      },
      () => doc.recolorSelection('#1f6feb'),
      () => doc.copySelection(),
      () => doc.removeSelection(),
      () => doc.paste(3),
    ];
    const kinds = actions.length - 1;
    for (const action of actions) {
      const before = look();
      const { canUndo } = doc.getState();
      action();
      await store.startSending();
      if (JSON.stringify(before) !== JSON.stringify(look())) seen.push(before);
      else expect(doc.getState().canUndo).toBe(canUndo);
    }
    expect(seen).toHaveLength(kinds);
    seen.push(look());

    for (let round = 0; round < 2; round++) {
      for (let i = kinds - 1; i >= 0; i--) {
        doc.undo();
        await store.startSending();
        expect(look()).toEqual(seen[i]);
      }
      expect(doc.getState().canUndo).toBe(false);
      for (let i = 1; i <= kinds; i++) {
        doc.redo();
        await store.startSending();
        expect(look()).toEqual(seen[i]);
      }
      expect(doc.getState().canRedo).toBe(false);
    }
  });

  test('go all the way back and forth after anything, sent or not', async () => {
    const action = fc.constantFrom(
      ...(['type', 'edit', 'empty', 'draw', 'erase', 'quote', 'paper'] as const),
      ...(['move', 'recolor', 'remove', 'copy', 'paste', 'undo', 'redo'] as const),
      ...(['save', 'send'] as const),
    );
    let count = 0;
    const run = async (
      steps: { act: typeof action extends fc.Arbitrary<infer A> ? A : never; n: number }[],
    ) => {
      // A book of its own: one that kept every run's items would get slower with each run.
      store = new NotebookStore(new FakeFs(), 'h1');
      await store.load();
      const notebook = { key: `toc:${count++}`, title: '' };
      doc = new NotebookDocument(store, notebook);
      const maybeSend = async (n: number) => {
        if (n % 3 === 0) await store.startSending();
      };
      const select = (n: number) => {
        const { texts: items, quotes, strokes: drawn } = doc.getState().content;
        const some = <T extends { id: string }>(all: T[]) =>
          all.filter((_, i) => (i + n) % 2).map(({ id }) => id);
        doc.select({ strokes: some(drawn), items: some([...items, ...quotes]) });
      };
      for (const { act, n } of steps) {
        const { texts: items, strokes: drawn } = doc.getState().content;
        const text = items[n % Math.max(1, items.length)];
        const stroke = drawn[n % Math.max(1, drawn.length)];
        if (act === 'type') type(`t${count++}`, { ...BOX, y: n / 10 });
        if ((act === 'edit' || act === 'empty') && text) {
          doc.editText(text.id);
          doc.setText(act === 'empty' ? '' : `t${count++}`);
          if (n % 2) doc.setText(`t${count++}`);
          doc.finishText();
        }
        if (act === 'draw') draw(n / 10);
        if (act === 'erase' && stroke) {
          doc.erase([stroke.points[0]!], 0.001);
          if (n % 2) doc.endErase();
        }
        if (act === 'quote') doc.addQuote({ ...BOX, text: `q${count++}`, target: 'epubcfi(/6)' });
        if (act === 'paper') doc.setPaper((['dots', 'lines', 'blank'] as const)[n % 3]!);
        if (['move', 'recolor', 'remove', 'copy'].includes(act)) select(n);
        if (act === 'move') doc.moveSelection(n / 100, (n - 10) / 20);
        if (act === 'recolor') doc.recolorSelection(n % 2 ? '#1f6feb' : 'ink');
        if (act === 'remove') doc.removeSelection();
        if (act === 'copy') doc.copySelection();
        if (act === 'paste') doc.paste(n / 5);
        if (act === 'undo') doc.undo();
        if (act === 'redo') doc.redo();
        if (act === 'save') await store.flush();
        if (act === 'send') await store.startSending();
      }
      while (doc.getState().canRedo) doc.redo();
      const last = look();
      const seen = [last];
      while (doc.getState().canUndo) {
        doc.undo();
        await maybeSend(seen.length);
        seen.push(look());
      }
      expect(look()).toEqual({ paper: 'dots', texts: [], quotes: [], strokes: [] });
      for (const before of seen.slice(0, -1).reverse()) {
        doc.redo();
        await maybeSend(steps.length);
        expect(look()).toEqual(before);
      }
      expect(doc.getState().canRedo).toBe(false);
      doc.close();
      await store.close();
    };
    const step = fc.record({ act: action, n: fc.nat(20) });
    await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 25 }), run), {
      numRuns: Number(process.env['NOTEBOOK_RUNS'] ?? 40),
    });
  }, 600_000);

  test('never bring back a deleted id, and leave one item for each note', async () => {
    type('Current');
    draw(0.4);
    await store.startSending();
    const gone = new Set<string>();
    for (let i = 0; i < 3; i++) {
      doc.undo();
      doc.undo();
      await store.startSending();
      for (const id of deletedIds()) gone.add(id);
      doc.redo();
      doc.redo();
      await store.startSending();
    }
    expect(gone.size).toBe(6);
    expect(liveIds().filter((id) => gone.has(id))).toEqual([]);
    expect(texts()).toEqual(['Current']);
    expect(strokes()).toEqual([0.4]);
    expect(doc.getState().content.versions).toEqual([]);
  });

  test('take one erasure as one step, however many strokes it touched', () => {
    for (const y of [0.1, 0.2, 0.3]) draw(y);
    doc.erase([[0.3, 0.1]], 0.01);
    doc.erase([[0.3, 0.2]], 0.01);
    doc.endErase();
    doc.erase([[0.3, 0.3]], 0.01);
    doc.endErase();
    expect(strokes()).toEqual([]);
    doc.undo();
    expect(strokes()).toEqual([0.3]);
    doc.undo();
    expect(strokes()).toEqual([0.1, 0.2, 0.3]);
    doc.redo();
    expect(strokes()).toEqual([0.3]);
  });

  test('do not add to an erasure that was undone while it went on', () => {
    draw(0.1);
    draw(0.2);
    doc.erase([[0.3, 0.1]], 0.01);
    doc.undo();
    doc.erase([[0.3, 0.2]], 0.01);
    doc.endErase();
    expect(strokes()).toEqual([0.1]);
    doc.undo();
    expect(strokes()).toEqual([0.1, 0.2]);
  });

  test('can not redo after something new', () => {
    draw(0.1);
    doc.undo();
    draw(0.2);
    expect(doc.getState().canRedo).toBe(false);
    doc.redo();
    expect(strokes()).toEqual([0.2]);
  });

  test('take back what is being typed, and end it', () => {
    draw(0.1);
    doc.startText({ ...BOX, color: 'ink' });
    doc.setText('Cur');
    doc.undo();
    expect(doc.getState().editing).toBe(null);
    expect(texts()).toEqual([]);
    expect(strokes()).toEqual([0.1]);
    doc.redo();
    expect(texts()).toEqual(['Cur']);
  });

  test('keep the order when something else is done while someone types', () => {
    doc.startText({ ...BOX, color: 'ink' });
    doc.setText('One');
    doc.addQuote({ ...BOX, y: 3, text: 'A passage', target: 'epubcfi(/6/4)' });
    doc.setText('One two');
    doc.finishText();
    doc.undo();
    expect(texts()).toEqual(['One']);
    expect(doc.getState().content.quotes).toHaveLength(1);
    doc.undo();
    expect(doc.getState().content.quotes).toEqual([]);
    expect(texts()).toEqual(['One']);
    doc.undo();
    expect(texts()).toEqual([]);
  });

  test('leave what comes from another device', async () => {
    draw(0.4);
    await addElsewhere(remoteText('Theirs'));
    doc.undo();
    expect([strokes(), texts()]).toEqual([[], ['Theirs']]);
    expect(doc.getState().canUndo).toBe(false);
    doc.redo();
    expect([strokes(), texts()]).toEqual([[0.4], ['Theirs']]);
  });

  test('leave a text that another device changed', async () => {
    type('Mine');
    const { id } = onlyText();
    await store.startSending();
    doc.editText(id);
    doc.setText('Mine too');
    doc.finishText();
    await store.startSending();
    await addElsewhere({ ...remoteText('Theirs'), origin: id });
    await deleteElsewhere(onlyMine());
    expect(texts()).toEqual(['Theirs']);
    doc.undo();
    expect(texts()).toEqual(['Theirs']);
    expect(doc.getState()).toMatchObject({ canUndo: false, canRedo: false });
  });
  const onlyMine = () => doc.getState().content.texts.find(({ text }) => text === 'Mine too')!.id;

  test('leave a text that another tab changed', async () => {
    type('Mine');
    await store.flush();
    const tab = new NotebookDocument(await openStore(), SECTION);
    tab.editText(onlyText(tab).id);
    tab.setText('Theirs');
    tab.finishText();
    await stores[1]!.flush();
    await store.receive([]);
    expect(texts()).toEqual(['Theirs']);
    doc.undo();
    expect(texts()).toEqual(['Theirs']);
  });

  test('do not bring back strokes that another device erased after they were moved here', async () => {
    draw(0.1);
    draw(0.2);
    selectAll();
    doc.moveSelection(0, 0.5);
    await store.startSending();
    expect(strokes()).toEqual([0.6, 0.7]);
    const erased = doc.getState().content.strokes.find(({ points }) => points[0]![1] === 0.6)!;
    await addElsewhere({
      id: createItemId(),
      section: SECTION,
      createdAt: 1000,
      kind: 'removal',
      strokes: [erased.id],
    });
    expect(strokes()).toEqual([0.7]);
    doc.undo();
    expect(strokes()).toEqual([0.2]);
    doc.redo();
    expect(strokes()).toEqual([0.7]);
    doc.undo();
    doc.undo();
    expect(strokes()).toEqual([]);
    // The drawing of the other one could not be undone any more.
    expect(doc.getState().canUndo).toBe(false);
  });

  test('skip a step that nothing is left of', async () => {
    draw(0.1);
    type('Mine');
    const { id } = onlyText();
    await store.startSending();
    await deleteElsewhere(id);
    doc.undo();
    expect([strokes(), texts()]).toEqual([[], []]);
    doc.redo();
    expect([strokes(), texts()]).toEqual([[0.1], []]);
    expect(doc.getState().canRedo).toBe(false);
  });

  test('bring a deleted version back as a version', async () => {
    const mine = { ...remoteText('Strong current'), origin: 'nb-first' };
    await addElsewhere(mine);
    await addElsewhere({ ...remoteText('Weak current'), origin: 'nb-first' });
    expect(doc.getState().content.versions).toHaveLength(1);
    doc.select({ strokes: [], items: [mine.id] });
    doc.removeSelection();
    expect(doc.getState().content.versions).toEqual([]);
    doc.undo();
    expect(doc.getState().content.versions).toHaveLength(1);
    expect(texts()).toEqual(['Strong current', 'Weak current']);
  });
});

test('every item it writes can be read', async () => {
  type('Current');
  draw(0.2);
  eraseAt(0.2);
  doc.setPaper('lines');
  doc.addQuote({ ...BOX, text: 'A passage', target: 'epubcfi(/6/4)' });
  selectAll();
  doc.moveSelection(-9, -9);
  const decoded = store.getState().records.map((record) => decodeRecord(record).status);
  expect(new Set(decoded)).toEqual(new Set(['ok']));
});
