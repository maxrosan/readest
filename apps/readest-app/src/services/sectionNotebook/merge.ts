import { decodeRecord } from './codec';
import { joinStrokes } from './limits';
import type {
  DecodedItem,
  NotebookItem,
  NotebookPaper,
  NotebookRecord,
  NotebookSection,
  NotebookStroke,
  QuoteItem,
  TextItem,
} from './types';

export interface NotebookContent {
  section: NotebookSection;
  paper: NotebookPaper;
  strokes: NotebookStroke[];
  texts: TextItem[];
  quotes: QuoteItem[];
  /** The ids of items that are versions of one another, from edits on two devices. */
  versions: string[][];
}

const compare = <T extends string | number>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The record two copies merge into. A deletion always wins. Live copies are
 * the same, as a sent item never changes; should they differ, every device
 * still has to pick the same one.
 */
const pickRecord = (a: NotebookRecord, b: NotebookRecord): NotebookRecord => {
  if (a.deletedAt !== undefined && b.deletedAt !== undefined) {
    return {
      ...a,
      createdAt: Math.min(a.createdAt, b.createdAt),
      deletedAt: Math.min(a.deletedAt, b.deletedAt),
    };
  }
  if (a.deletedAt !== undefined) return a;
  if (b.deletedAt !== undefined) return b;
  return (compare(a.note, b.note) || compare(a.createdAt, b.createdAt)) >= 0 ? a : b;
};

const collect = (records: NotebookRecord[]): Map<string, NotebookRecord> => {
  const byId = new Map<string, NotebookRecord>();
  for (const record of records) {
    const clean = record.deletedAt === undefined ? record : { ...record, note: '' };
    const other = byId.get(record.id);
    byId.set(record.id, other ? pickRecord(other, clean) : clean);
  }
  return byId;
};

/**
 * Both sets of records as one, the same in whatever order they come, sorted
 * by id. `redelete` lists those deleted here that are live in `remote`: an old
 * copy reached the server after the deletion, which has to be sent again.
 */
export const mergeRecords = (
  local: NotebookRecord[],
  remote: NotebookRecord[],
): { records: NotebookRecord[]; redelete: string[] } => {
  const here = collect(local);
  const redelete: string[] = [];
  for (const { id, deletedAt } of collect(remote).values()) {
    if (deletedAt === undefined && here.get(id)?.deletedAt !== undefined) redelete.push(id);
  }
  const records = [...collect([...local, ...remote]).values()];
  return { records: records.sort((a, b) => compare(a.id, b.id)), redelete };
};

/** Every item that can be read, oldest first, and how many can't. */
const decodeAll = (
  records: NotebookRecord[],
  decode: (record: NotebookRecord) => DecodedItem = decodeRecord,
) => {
  const items: NotebookItem[] = [];
  const unreadable = { newer: 0, invalid: 0 };
  for (const record of records) {
    if (record.deletedAt !== undefined) continue;
    const decoded = decode(record);
    if (decoded.status === 'ok') items.push(decoded.item);
    else unreadable[decoded.status]++;
  }
  items.sort((a, b) => compare(a.createdAt, b.createdAt) || compare(a.id, b.id));
  return { items, ...unreadable };
};

/** Tells strokes apart, and the parts of one. */
export const strokeKey = ({ id, part }: NotebookStroke): string =>
  part === undefined ? id : `${id}:${part}`;

const erasedStrokes = (items: NotebookItem[]): Set<string> =>
  new Set(items.flatMap((item) => (item.kind === 'removal' ? item.strokes : [])));

const findVersions = (items: (TextItem | QuoteItem)[]): string[][] => {
  const byOrigin = new Map<string, string[]>();
  for (const { id, origin = id } of items) {
    byOrigin.set(origin, [...(byOrigin.get(origin) ?? []), id]);
  }
  return [...byOrigin.values()].filter((ids) => ids.length > 1).map((ids) => ids.sort(compare));
};

/**
 * What each section's notebook shows, by section key. `newer` and `invalid`
 * count the items this version can't read: kept, but not shown. `decode` can
 * remember what it has decoded.
 */
export const readNotebooks = (
  records: NotebookRecord[],
  decode?: (record: NotebookRecord) => DecodedItem,
): { notebooks: Map<string, NotebookContent>; newer: number; invalid: number } => {
  const { items, newer, invalid } = decodeAll(records, decode);
  const erased = erasedStrokes(items);
  // Two items can hold the same stroke.
  const seen = new Set<string>();
  const notebooks = new Map<string, NotebookContent>();
  for (const item of items) {
    const { section } = item;
    let notebook = notebooks.get(section.key);
    if (!notebook) {
      notebook = { section, paper: 'dots', strokes: [], texts: [], quotes: [], versions: [] };
      notebooks.set(section.key, notebook);
    }
    // Items come oldest first, so the latest title and paper stay.
    notebook.section = section;
    if (item.kind === 'text') notebook.texts.push(item);
    if (item.kind === 'quote') notebook.quotes.push(item);
    if (item.kind === 'paper') notebook.paper = item.paper;
    if (item.kind === 'strokes') {
      for (const stroke of item.strokes) {
        const key = strokeKey(stroke);
        if (erased.has(stroke.id) || seen.has(key)) continue;
        seen.add(key);
        notebook.strokes.push(stroke);
      }
    }
  }
  for (const notebook of notebooks.values()) {
    notebook.strokes = joinStrokes(notebook.strokes);
    notebook.versions = findVersions([...notebook.texts, ...notebook.quotes]);
  }
  return { notebooks, newer, invalid };
};

/**
 * The `strokes` items with every stroke erased, whether by one device or by
 * several together. Deleting them drops what was erased for good.
 */
export const fullyErasedItems = (records: NotebookRecord[]): string[] => {
  const { items } = decodeAll(records);
  const erased = erasedStrokes(items);
  return items.flatMap((item) =>
    item.kind === 'strokes' && item.strokes.every((stroke) => erased.has(stroke.id))
      ? [item.id]
      : [],
  );
};
