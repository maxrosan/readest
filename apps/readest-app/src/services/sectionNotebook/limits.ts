import type { InkPoint } from '@/services/handwriting/model';
import type { BookNote } from '@/types/book';
import { createItemId, decodeRecord, encodeItem } from './codec';
import type { NotebookRecord, NotebookStroke } from './types';

/** The content of one drawing or list of erasures. */
export const MAX_ITEM_BYTES = 256 * 1024;
export const MAX_TEXT_BYTES = 64 * 1024;

/** One push. The server takes up to 8 MB, but must answer within 15 s. */
export const MAX_BATCH_BYTES = 1024 * 1024;
export const MAX_BATCH_ITEMS = 100;

const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

/** Whether a text box or passage can hold `text`. It is never cut to fit. */
export const fitsInText = (text: string): boolean => byteLength(text) <= MAX_TEXT_BYTES;

const jsonSize = (value: unknown) => byteLength(JSON.stringify(value));

/** Groups values so that each group takes at most `limit`, commas included. */
const pack = <T>(values: T[], limit: number, sizeOf: (value: T) => number): T[][] => {
  const groups: T[][] = [];
  let room = 0;
  for (const value of values) {
    const size = sizeOf(value) + 1;
    if (!groups.length || size > room) {
      groups.push([]);
      room = limit;
    }
    groups.at(-1)!.push(value);
    room -= size;
  }
  return groups;
};

/** A stroke as parts that each fit, every one starting where the last ended. */
const splitStroke = (stroke: NotebookStroke, limit: number): NotebookStroke[] => {
  if (jsonSize(stroke) <= limit) return [stroke];
  const { points, ...rest } = stroke;
  const longestPoint = points.reduce((longest, p) => Math.max(longest, jsonSize(p)), 0) + 1;
  const room = limit - jsonSize({ ...rest, part: points.length, points: [] }) - longestPoint;
  let last: InkPoint | undefined;
  return pack(points, room, jsonSize).map((group, part) => {
    const joined = last ? [last, ...group] : group;
    last = group.at(-1);
    return { ...rest, part, points: joined };
  });
};

/**
 * A drawing or list of erasures too large for one item, as several that fit.
 * Only for one that was never sent: the first keeps its id.
 */
export const splitRecord = (record: NotebookRecord): NotebookRecord[] => {
  if (byteLength(record.note) <= MAX_ITEM_BYTES) return [record];
  const decoded = decodeRecord(record);
  if (decoded.status !== 'ok') return [record];
  const { item } = decoded;
  if (item.kind !== 'strokes' && item.kind !== 'removal') return [record];
  const limit = MAX_ITEM_BYTES - byteLength(encodeItem({ ...item, strokes: [] }).note);
  const idOf = (i: number) => (i ? createItemId() : item.id);
  if (item.kind === 'removal') {
    return pack(item.strokes, limit, jsonSize).map((strokes, i) =>
      encodeItem({ ...item, id: idOf(i), strokes }),
    );
  }
  const strokes = item.strokes.flatMap((stroke) => splitStroke(stroke, limit - 1));
  return pack(strokes, limit, jsonSize).map((group, i) =>
    encodeItem({ ...item, id: idOf(i), strokes: group }),
  );
};

/**
 * Strokes as they were drawn: parts of one are put together again, in the
 * place of the first. Parts with one missing between them, which may still
 * have to arrive, stay apart.
 */
export const joinStrokes = (strokes: NotebookStroke[]): NotebookStroke[] => {
  const partsById = new Map<string, Map<number, NotebookStroke>>();
  for (const stroke of strokes) {
    if (stroke.part === undefined) continue;
    const parts = partsById.get(stroke.id) ?? new Map<number, NotebookStroke>();
    parts.set(stroke.part, stroke);
    partsById.set(stroke.id, parts);
  }
  if (!partsById.size) return strokes;
  for (const stroke of strokes) if (stroke.part === undefined) partsById.delete(stroke.id);

  return strokes.flatMap((stroke) => {
    if (stroke.part === undefined) return [stroke];
    const parts = partsById.get(stroke.id);
    if (!parts) return [];
    partsById.delete(stroke.id);
    const joined: NotebookStroke[] = [];
    let previous: number | undefined;
    for (const [part, { part: _part, ...rest }] of [...parts].sort(([a], [b]) => a - b)) {
      const before = joined.at(-1);
      if (before && previous === part - 1) {
        before.points = before.points.concat(rest.points.slice(1));
      } else {
        joined.push(rest);
      }
      previous = part;
    }
    return joined;
  });
};

/** Notes in the order given, in pushes the server takes. */
export const toBatches = (notes: BookNote[]): BookNote[][] => {
  const limit = MAX_BATCH_BYTES - jsonSize({ notes: [] });
  return pack(notes, limit, jsonSize).flatMap((batch) => {
    const batches: BookNote[][] = [];
    for (let i = 0; i < batch.length; i += MAX_BATCH_ITEMS) {
      batches.push(batch.slice(i, i + MAX_BATCH_ITEMS));
    }
    return batches;
  });
};
