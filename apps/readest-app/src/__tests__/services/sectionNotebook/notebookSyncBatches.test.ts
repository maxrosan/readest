// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { InkPoint } from '@/services/handwriting/model';
import type { NotebookRecord, NotebookStroke } from '@/services/sectionNotebook/types';
import {
  createItemId,
  decodeRecord,
  encodeItem,
  recordToNote,
} from '@/services/sectionNotebook/codec';
import {
  byteLength,
  fitsInText,
  joinStrokes,
  MAX_BATCH_BYTES,
  MAX_BATCH_ITEMS,
  MAX_ITEM_BYTES,
  MAX_TEXT_BYTES,
  splitRecord,
  toBatches,
} from '@/services/sectionNotebook/limits';
import { fullyErasedItems, readNotebooks } from '@/services/sectionNotebook/merge';

const SECTION = { key: 'toc:a', title: 'Seção 1.2' };

const points = (count: number, seed = 0): InkPoint[] =>
  Array.from({ length: count }, (_, i) => [
    Number((((i + seed) % 9999) / 10000).toFixed(4)),
    Number((i / 1000).toFixed(4)),
    Number(((i % 100) / 100).toFixed(2)),
  ]);
const stroke = (id: string, count: number, seed = 0): NotebookStroke => ({
  id,
  color: '#1f6feb',
  width: 0.004,
  points: points(count, seed),
});
const drawing = (strokes: NotebookStroke[], id: string = createItemId()) =>
  encodeItem({ id, section: SECTION, createdAt: 1000, kind: 'strokes', strokes });
const erase = (...strokes: string[]) =>
  encodeItem({
    id: createItemId(),
    section: SECTION,
    createdAt: 1000,
    kind: 'removal',
    strokes,
  });
const storedStrokes = (records: NotebookRecord[]) =>
  records.flatMap((record) => {
    const decoded = decodeRecord(record);
    return decoded.status === 'ok' && decoded.item.kind === 'strokes' ? decoded.item.strokes : [];
  });
const shown = (records: NotebookRecord[]) =>
  readNotebooks(records).notebooks.get(SECTION.key)?.strokes ?? [];

describe('the sizes sent', () => {
  test('are counted in bytes, not in characters', () => {
    expect(byteLength('Tensão 😀')).toBe(12);
  });

  test('let a text have 64 KB, and no more', () => {
    expect(fitsInText('a'.repeat(MAX_TEXT_BYTES))).toBe(true);
    expect(fitsInText('a'.repeat(MAX_TEXT_BYTES + 1))).toBe(false);
    expect(fitsInText('ã'.repeat(MAX_TEXT_BYTES / 2 + 1))).toBe(false);
  });
});

describe('a drawing too large for one item', () => {
  const strokes = Array.from({ length: 60 }, (_, i) => stroke(`s${i}`, 500, i));

  test('becomes several, the first under its id, with every stroke as it was', () => {
    const record = drawing(strokes, 'nb-1');
    expect(byteLength(record.note)).toBeGreaterThan(MAX_ITEM_BYTES);
    const parts = splitRecord(record);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0]!.id).toBe('nb-1');
    expect(new Set(parts.map(({ id }) => id)).size).toBe(parts.length);
    for (const part of parts) {
      expect(byteLength(part.note)).toBeLessThanOrEqual(MAX_ITEM_BYTES);
      expect(part.createdAt).toBe(1000);
      expect(decodeRecord(part)).toMatchObject({ status: 'ok', item: { section: SECTION } });
    }
    expect(storedStrokes(parts)).toEqual(strokes);
  });

  test('fills its items, rather than having one for each stroke', () => {
    const record = drawing(strokes);
    const fewest = Math.ceil(byteLength(record.note) / MAX_ITEM_BYTES);
    expect(splitRecord(record).length).toBeGreaterThan(1);
    expect(splitRecord(record).length).toBeLessThanOrEqual(fewest + 1);
  });

  test('is left alone when it fits, like what is not a drawing or can not be read', () => {
    expect(splitRecord(drawing(strokes)).length).toBeGreaterThan(1);
    const others = [
      drawing([stroke('s', 10)]),
      { id: 'nb-x', note: `{"v":9,"x":"${'a'.repeat(MAX_ITEM_BYTES)}"}`, createdAt: 1 },
    ];
    for (const record of others) expect(splitRecord(record)).toEqual([record]);
  });

  test('splits a long list of erased strokes too', () => {
    const ids = Array.from({ length: 20000 }, (_, i) => `stroke-${i}`);
    const parts = splitRecord(erase(...ids));
    expect(parts.length).toBeGreaterThan(1);
    const erased = parts.flatMap((part) => {
      expect(byteLength(part.note)).toBeLessThanOrEqual(MAX_ITEM_BYTES);
      const decoded = decodeRecord(part);
      return decoded.status === 'ok' && decoded.item.kind === 'removal' ? decoded.item.strokes : [];
    });
    expect(erased).toEqual(ids);
  });
});

describe('a stroke too long for one item', () => {
  const long = stroke('long', 40000);
  const short = stroke('short', 5);

  test('is stored in parts that each fit, and shown as the one it was', () => {
    const parts = splitRecord(drawing([short, long, stroke('last', 5)]));
    expect(parts.length).toBeGreaterThan(2);
    for (const part of parts) {
      expect(byteLength(part.note)).toBeLessThanOrEqual(MAX_ITEM_BYTES);
    }
    expect(shown(parts).find(({ id }) => id === 'long')).toEqual(long);
    expect(
      shown(parts)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(['last', 'long', 'short']);
    expect(shown([...parts].reverse()).find(({ id }) => id === 'long')).toEqual(long);
  });

  test('shows what has arrived of it, without joining what is apart', () => {
    const parts = storedStrokes(splitRecord(drawing([long])));
    expect(parts.length).toBeGreaterThanOrEqual(3);
    const [first, second, third] = parts;
    expect(joinStrokes([second!, first!])).toEqual([
      { ...long, points: long.points.slice(0, first!.points.length + second!.points.length - 1) },
    ]);
    const apart = joinStrokes([first!, third!]);
    expect(apart.map(({ id }) => id)).toEqual(['long', 'long']);
    expect(apart.map((s) => s.points)).toEqual([first!.points, third!.points]);
    expect(joinStrokes([first!, first!])).toHaveLength(1);
  });

  test('is erased as one', () => {
    const parts = splitRecord(drawing([long], 'nb-1'));
    expect(parts.length).toBeGreaterThan(1);
    const all = [...parts, drawing([short], 'nb-2')];
    expect(
      shown(all)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(['long', 'short']);
    const erased = [...all, erase('long')];
    expect(shown(erased)).toEqual([short]);
    expect(fullyErasedItems(erased).sort()).toEqual(parts.map(({ id }) => id).sort());
  });
});

describe('what is sent at once', () => {
  const note = (record: NotebookRecord) => recordToNote(record, 'h1');
  const sizeOf = (batch: unknown) => byteLength(JSON.stringify({ notes: batch }));

  test('is at most 100 items, all of them once and in order', () => {
    const notes = Array.from({ length: 1500 }, (_, i) => note(drawing([stroke(`s${i}`, 2)])));
    const batches = toBatches(notes);
    expect(batches.map((batch) => batch.length)).toEqual(Array(15).fill(MAX_BATCH_ITEMS));
    expect(batches.flat()).toEqual(notes);
  });

  test('is at most 1 MB as it is sent, for 20 MB of drawings', () => {
    const records: NotebookRecord[] = [];
    let size = 0;
    for (let i = 0; size < 20 * 1024 * 1024; i++) {
      const record = drawing(Array.from({ length: 20 }, (_, n) => stroke(`${i}-${n}`, 900, i + n)));
      size += record.note.length;
      records.push(...splitRecord(record));
    }
    const batches = toBatches(records.map(note));
    expect(batches.length).toBeGreaterThanOrEqual(20);
    for (const batch of batches) {
      expect(batch.length).toBeGreaterThan(0);
      expect(sizeOf(batch)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    }
    const sent = batches.flat();
    expect(sent.map(({ id }) => id)).toEqual(records.map(({ id }) => id));
    expect(sent.every(({ note: text }, i) => text === records[i]!.note)).toBe(true);
  });

  test('counts the quotes in a text as they are sent', () => {
    const text = '"'.repeat(MAX_TEXT_BYTES);
    const notes = Array.from({ length: 12 }, () =>
      note(
        encodeItem({
          id: createItemId(),
          section: SECTION,
          createdAt: 1,
          kind: 'text',
          text,
          x: 0,
          y: 0,
          width: 1,
          color: 'ink',
        }),
      ),
    );
    const batches = toBatches(notes);
    for (const batch of batches) expect(sizeOf(batch)).toBeLessThanOrEqual(MAX_BATCH_BYTES);
    expect(batches.flat()).toEqual(notes);
  });

  test('sends something larger on its own, and nothing when there is nothing', () => {
    expect(toBatches([])).toEqual([]);
    const small = note(drawing([stroke('s', 2)]));
    const large = { ...small, id: 'nb-large', note: 'a'.repeat(MAX_BATCH_BYTES) };
    expect(toBatches([small, large, small])).toEqual([[small], [large], [small]]);
  });
});
