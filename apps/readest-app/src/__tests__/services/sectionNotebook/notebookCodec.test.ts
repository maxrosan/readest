// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { BookNote } from '@/types/book';
import type { DBBookNote } from '@/types/records';
import type { NotebookItem, NotebookRecord } from '@/services/sectionNotebook/types';
import {
  createItemId,
  decodeRecord,
  encodeItem,
  recordFromNote,
  recordToNote,
} from '@/services/sectionNotebook/codec';
import { transformBookNoteFromDB, transformBookNoteToDB } from '@/utils/transform';

const base = {
  id: 'nb-1',
  section: { key: 'toc:ch1.xhtml#s2', title: '1.2 Início', cfi: 'epubcfi(/6/4!/4/10)' },
  createdAt: 1000,
};

const items: NotebookItem[] = [
  {
    ...base,
    kind: 'strokes',
    strokes: [
      { id: 's1', color: 'ink', width: 0.004, points: [[0.1, 3.5, 0.42]] },
      {
        id: 's2',
        color: '#facc15',
        width: 0.03,
        tool: 'marker',
        part: 2,
        points: [
          [0, 0],
          [1, 12.25],
        ],
      },
    ],
  },
  { ...base, kind: 'text', text: 'Tensão 😀\n', x: 0.1, y: 2, width: 0.5, color: 'ink' },
  {
    ...base,
    kind: 'quote',
    text: 'um trecho',
    target: 'epubcfi(/6/4!/4/2,/1:0,/1:5)',
    x: 0,
    y: 0,
    width: 1,
    origin: 'nb-0',
  },
  { ...base, kind: 'paper', paper: 'lines' },
  { ...base, kind: 'removal', strokes: ['s1'] },
];

const withJson = (json: unknown): NotebookRecord => ({
  id: 'nb-1',
  note: typeof json === 'string' ? json : JSON.stringify(json),
  createdAt: 1000,
});
const jsonOf = (item: NotebookItem) =>
  JSON.parse(encodeItem(item).note || '{}') as Record<string, unknown>;

describe('notebook item ids', () => {
  test('are random and mark the record as a notebook item', () => {
    const id = createItemId();
    expect(id).toMatch(/^nb-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(createItemId()).not.toBe(id);
  });
});

describe('notebook items as records', () => {
  test.each(items.map((item) => [item.kind, item] as const))('keeps a %s item', (_kind, item) => {
    const record = encodeItem(item);
    expect(record).toMatchObject({ id: 'nb-1', createdAt: 1000 });
    expect(decodeRecord(record)).toEqual({ status: 'ok', item });
  });

  test('reads what a newer version wrote as newer, not as damaged', () => {
    const text = jsonOf(items[1]!);
    expect(decodeRecord(withJson({ ...text, v: 2, kind: 'audio' }))).toEqual({ status: 'newer' });
    expect(decodeRecord(withJson({ ...text, v: 2, text: 5 }))).toEqual({ status: 'newer' });
    expect(decodeRecord(withJson({ v: 2 }))).toEqual({ status: 'newer' });
    expect(decodeRecord(withJson({ ...text, kind: 'audio' }))).toEqual({ status: 'newer' });
  });

  test.each([
    ['text that is not JSON', '{"v":1,'],
    ['an empty note', ''],
    ['JSON that is no object', '[]'],
    ['null', 'null'],
    ['no version', { kind: 'text' }],
    ['a version that is no number', { v: '2', kind: 'text' }],
    ['no kind', { v: 1 }],
    ['a version that never existed', { v: 0, kind: 'text' }],
    ['a kind that is no text', { v: 1, kind: 5 }],
  ])('reads %s as damaged', (_name, json) => {
    // A readable item first, so this can't pass by refusing everything.
    expect(decodeRecord(encodeItem(items[1]!)).status).toBe('ok');
    expect(decodeRecord(withJson(json))).toEqual({ status: 'invalid' });
  });

  test.each([
    ['a missing section', 1, { section: undefined }],
    ['an empty section key', 1, { section: { key: '', title: '' } }],
    ['a position that is no number', 1, { x: 'left' }],
    ['a position above the notebook', 1, { y: -1 }],
    ['a width of zero', 1, { width: 0 }],
    ['an unknown paper', 3, { paper: 'grid' }],
    ['a removal of nothing', 4, { strokes: [] }],
    ['a drawing without strokes', 0, { strokes: [] }],
    [
      'a stroke without points',
      0,
      { strokes: [{ id: 's', color: 'ink', width: 0.1, points: [] }] },
    ],
    [
      'a point that is no pair',
      0,
      { strokes: [{ id: 's', color: 'ink', width: 0.1, points: [[1]] }] },
    ],
    [
      'a point that is no number',
      0,
      { strokes: [{ id: 's', color: 'ink', width: 0.1, points: [[1, null]] }] },
    ],
  ])('reads %s as damaged', (_name, index, change) => {
    const json = jsonOf(items[index]!);
    expect(decodeRecord(withJson(json)).status).toBe('ok');
    expect(decodeRecord(withJson({ ...json, ...change }))).toEqual({ status: 'invalid' });
  });
});

describe('notebook records as synced notes', () => {
  /** A note as the server returns it. */
  const viaServer = (note: BookNote) =>
    transformBookNoteFromDB(
      JSON.parse(JSON.stringify(transformBookNoteToDB(note, 'u1'))) as DBBookNote,
    );

  test('sends a record with no place in the book, so older clients ignore it', () => {
    const note = recordToNote(encodeItem(items[0]!), 'h1');
    expect(note).toEqual({
      bookHash: 'h1',
      id: 'nb-1',
      type: 'notebook-item',
      cfi: '',
      note: encodeItem(items[0]!).note,
      createdAt: 1000,
      // Never newer than what the server has, so a copy sent again changes nothing.
      updatedAt: 1,
    });
  });

  test('sends a deletion without the content', () => {
    const note = recordToNote(
      { id: 'nb-1', note: 'secret', createdAt: 1000, deletedAt: 2000 },
      'h1',
    );
    expect(note).toMatchObject({ id: 'nb-1', note: '', updatedAt: 2000, deletedAt: 2000 });
    expect(note).not.toHaveProperty('metaHash');
  });

  test.each(
    items.map((item) => [item.kind, item] as const),
  )('gets a %s item back from the server', (_kind, item) => {
    const record = encodeItem(item);
    expect(recordFromNote(viaServer(recordToNote(record, 'h1')))).toEqual(record);
  });

  test('gets an item it cannot read back as it was', () => {
    const record = withJson('{"v":9,"kind":"audio","z":1,"a":[2]}');
    expect(recordFromNote(viaServer(recordToNote(record, 'h1')))).toEqual(record);
  });

  test('gets a deletion back without content', () => {
    const deleted = { id: 'nb-1', note: '', createdAt: 1000, deletedAt: 2000 };
    expect(recordFromNote(viaServer(recordToNote(deleted, 'h1')))).toEqual(deleted);
    // A deletion by "purge reading data" may still carry what it deleted.
    const purged = { ...recordToNote(deleted, 'h1'), note: 'left behind' };
    expect(recordFromNote(viaServer(purged))).toEqual(deleted);
  });

  test('takes no other kind of note', () => {
    const item = recordToNote(encodeItem(items[1]!), 'h1');
    expect(recordFromNote(item)).not.toBeNull();
    for (const type of ['bookmark', 'annotation', 'excerpt', 'notebook', 'ink'] as const) {
      expect(recordFromNote({ ...item, type })).toBeNull();
    }
  });
});
