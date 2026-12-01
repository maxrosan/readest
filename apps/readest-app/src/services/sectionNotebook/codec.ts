import { v4 as uuidv4 } from 'uuid';
import { z } from 'zod';
import type { InkPoint } from '@/services/handwriting/model';
import type { BookNote } from '@/types/book';
import {
  NOTEBOOK_ITEM_VERSION,
  NOTEBOOK_PAPERS,
  type DecodedItem,
  type NotebookItem,
  type NotebookRecord,
} from './types';

export const createItemId = (): string => `nb-${uuidv4()}`;

const isPoint = (value: unknown): value is InkPoint =>
  Array.isArray(value) &&
  (value.length === 2 || value.length === 3) &&
  value.every((n) => Number.isFinite(n));

const id = z.string().min(1);
const size = z.number().positive();
const place = {
  x: z.number(),
  y: z.number().nonnegative(),
  width: size,
  origin: id.optional(),
};
const section = z.object({ key: id, title: z.string(), cfi: id.optional() });
const stroke = z.object({
  id,
  color: id,
  width: size,
  tool: z.literal('marker').optional(),
  part: z.int().nonnegative().optional(),
  // Checked in one go: a page of handwriting has thousands of points.
  points: z.custom<InkPoint[]>(
    (value) => Array.isArray(value) && value.length > 0 && value.every(isPoint),
  ),
});

const version = z.object({ v: z.number() });
const head = z.object({ kind: z.string() });
const items = {
  strokes: z.object({ section, kind: z.literal('strokes'), strokes: z.array(stroke).min(1) }),
  text: z.object({ section, kind: z.literal('text'), text: z.string(), color: id, ...place }),
  quote: z.object({ section, kind: z.literal('quote'), text: z.string(), target: id, ...place }),
  paper: z.object({ section, kind: z.literal('paper'), paper: z.enum(NOTEBOOK_PAPERS) }),
  removal: z.object({ section, kind: z.literal('removal'), strokes: z.array(id).min(1) }),
};
const isKind = (kind: string): kind is keyof typeof items => Object.hasOwn(items, kind);

export const encodeItem = ({ id, createdAt, ...content }: NotebookItem): NotebookRecord => ({
  id,
  note: JSON.stringify({ v: NOTEBOOK_ITEM_VERSION, ...content }),
  createdAt,
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

export const decodeRecord = ({ id, note, createdAt }: NotebookRecord): DecodedItem => {
  const json = parseJson(note);
  const v = version.safeParse(json).data?.v;
  if (v === undefined) return { status: 'invalid' };
  if (v > NOTEBOOK_ITEM_VERSION) return { status: 'newer' };
  const kind = head.safeParse(json).data?.kind;
  if (v !== NOTEBOOK_ITEM_VERSION || kind === undefined) return { status: 'invalid' };
  if (!isKind(kind)) return { status: 'newer' };
  const content = items[kind].safeParse(json);
  return content.success
    ? { status: 'ok', item: { id, createdAt, ...content.data } }
    : { status: 'invalid' };
};

/**
 * A record as it is pushed. It has no cfi, xpointer or CrossPoint anchor:
 * clients without notebooks, KOReader and CrossPoint skip a note with no place
 * in the book, while one with a cfi would be restamped and pushed back, and
 * could replace newer content. It has no meta hash either, which would let the
 * server answer with the row of another copy of the book.
 *
 * A live record never changes, so its stamp loses to whatever row the server
 * already has: sent again, it can't undo a deletion.
 */
export const recordToNote = (record: NotebookRecord, bookHash: string): BookNote => {
  const { id, note, createdAt, deletedAt } = record;
  const base = { bookHash, id, type: 'notebook-item' as const, cfi: '', createdAt };
  return deletedAt === undefined
    ? { ...base, note, updatedAt: 1 }
    : { ...base, note: '', updatedAt: deletedAt, deletedAt };
};

/** The record in a pulled note, or null for any other kind of note. */
export const recordFromNote = (pulled: BookNote): NotebookRecord | null => {
  if (pulled.type !== 'notebook-item') return null;
  const { id, note, createdAt, deletedAt } = pulled;
  return deletedAt ? { id, note: '', createdAt, deletedAt } : { id, note, createdAt };
};
