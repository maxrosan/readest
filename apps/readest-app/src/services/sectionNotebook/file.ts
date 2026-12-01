import { v5 as uuidv5 } from 'uuid';
import { z } from 'zod';
import { createItemId, decodeRecord, encodeItem } from './codec';
import { splitRecord } from './limits';
import { fullyErasedItems, mergeRecords, strokeKey } from './merge';
import type { NotebookItem, NotebookRecord, RemovalItem, StrokesItem } from './types';

/**
 * A book's notebooks as they are kept on the device.
 *
 * `records` have been sent, or may have been: their content never changes.
 * `drafts` never left this device, so they can still be edited in place. A
 * draft moves to `records` before its first push, so the two never overlap.
 */
export interface NotebookFile {
  v: 1;
  records: NotebookRecord[];
  drafts: NotebookRecord[];
}

/**
 * A change made in one tab or window. `bases` are the contents it can replace:
 * the one it was made to, null for something new, and any this tab has tried
 * to save since. If something else is stored, another tab changed it, and both
 * contents are kept.
 */
export type NotebookChange =
  | {
      type: 'put';
      draft: NotebookRecord;
      bases: (string | null)[];
      /** The id to go on under if the draft can't be changed in place. */
      nextId: string;
    }
  | { type: 'delete'; id: string; bases: (string | null)[]; deletedAt: number };

export const emptyNotebookFile = (): NotebookFile => ({ v: 1, records: [], drafts: [] });

const record = z.object({
  id: z.string(),
  note: z.string(),
  createdAt: z.number(),
  deletedAt: z.number().optional(),
});
const notebookFile = z.looseObject({
  v: z.literal(1),
  records: z.array(record),
  drafts: z.array(record),
});

/** The file in `text`, or null if it is damaged or of a newer version. */
export const parseNotebookFile = (text: string): NotebookFile | null => {
  try {
    return notebookFile.parse(JSON.parse(text));
  } catch {
    return null;
  }
};

const byId = (records: NotebookRecord[]) => new Map(records.map((r) => [r.id, r]));

const readItem = (from: NotebookRecord | undefined): NotebookItem | null => {
  const decoded = from && decodeRecord(from);
  return decoded?.status === 'ok' ? decoded.item : null;
};

/** The same content as a new item: for a text or passage, another version of it. */
export const withId = (from: NotebookRecord, id: string): NotebookRecord => {
  const item = readItem(from);
  return item?.kind === 'text' || item?.kind === 'quote'
    ? encodeItem({ ...item, id, origin: item.origin ?? item.id })
    : { ...from, id };
};

/** Drawings and erasures only ever grow, so two copies of one add up. */
type PartsItem = StrokesItem | RemovalItem;
const isParts = (item: NotebookItem | null): item is PartsItem =>
  item?.kind === 'strokes' || item?.kind === 'removal';
const partIds = (item: PartsItem): string[] =>
  // A stroke is known whole by the id that its parts share.
  item.kind === 'strokes'
    ? item.strokes.flatMap((stroke) => [strokeKey(stroke), stroke.id])
    : item.strokes;
const withoutParts = (item: PartsItem, known: Set<string>): PartsItem =>
  item.kind === 'strokes'
    ? { ...item, strokes: item.strokes.filter((stroke) => !known.has(strokeKey(stroke))) }
    : { ...item, strokes: item.strokes.filter((id) => !known.has(id)) };
const addParts = (to: PartsItem, more: PartsItem): PartsItem => {
  const rest = withoutParts(more, new Set(partIds(to)));
  if (to.kind === 'strokes' && rest.kind === 'strokes') {
    return { ...to, strokes: [...to.strokes, ...rest.strokes] };
  }
  if (to.kind === 'removal' && rest.kind === 'removal') {
    return { ...to, strokes: [...to.strokes, ...rest.strokes] };
  }
  return to;
};

/**
 * Applies a tab's changes to the stored file, which other tabs may have
 * changed since. Nothing is lost, and applying the same changes again does
 * nothing. `renamed` gives the new id of each item that goes on under another.
 */
export const applyChanges = (
  file: NotebookFile,
  changes: NotebookChange[],
): { file: NotebookFile; renamed: Map<string, string> } => {
  const records = byId(file.records);
  const drafts = byId(file.drafts);
  const renamed = new Map<string, string>();

  const markDeleted = (id: string, createdAt: number, deletedAt: number) => {
    drafts.delete(id);
    records.set(id, { id, note: '', createdAt, deletedAt });
  };

  const putParts = (item: PartsItem, nextId: string) => {
    const own = readItem(drafts.get(item.id));
    if (isParts(own) && own.kind === item.kind) {
      drafts.set(item.id, encodeItem(addParts(own, item)));
      return;
    }
    const known = new Set<string>();
    for (const stored of [...records.values(), ...drafts.values()]) {
      const other = stored.deletedAt === undefined ? readItem(stored) : null;
      if (isParts(other) && other.kind === item.kind) {
        for (const id of partIds(other)) known.add(id);
      }
    }
    const rest = withoutParts(item, known);
    if (!rest.strokes.length) return;
    const next = readItem(drafts.get(nextId));
    if (isParts(next)) drafts.set(nextId, encodeItem(addParts(next, rest)));
    else {
      const id = records.has(nextId) ? createItemId() : nextId;
      drafts.set(id, encodeItem({ ...rest, id }));
    }
  };

  for (const change of changes) {
    if (change.type === 'delete') {
      const { id, bases, deletedAt } = change;
      const stored = drafts.get(id) ?? records.get(id);
      // Changed in another tab since, it stays.
      if (stored && stored.deletedAt === undefined && bases.includes(stored.note)) {
        markDeleted(id, stored.createdAt, deletedAt);
      }
      continue;
    }

    const { draft, bases, nextId } = change;
    const sent = records.get(draft.id);
    const stored = drafts.get(draft.id) ?? sent;
    if (stored && stored.deletedAt === undefined && stored.note === draft.note) continue;
    // A new item can only be there from an earlier try of this save. With only
    // this content ever tried, what became of it since is the latest.
    const isRetry = bases.includes(null) && bases.includes(draft.note);
    if (stored && isRetry && bases.every((note) => note === null || note === draft.note)) continue;
    const item = readItem(draft);
    // Strokes are added to a drawing, never replaced.
    const adds = isParts(item) && !!stored;
    if (!sent && !adds && bases.includes(stored?.note ?? null)) {
      drafts.set(draft.id, draft);
      continue;
    }
    // Added by an earlier try of this save, and deleted since.
    if (records.get(nextId)?.deletedAt !== undefined) continue;
    if (isParts(item)) {
      putParts(item, nextId);
      continue;
    }
    // What was edited has been sent since: the new item takes its place.
    if (sent && sent.deletedAt === undefined && bases.includes(sent.note)) {
      markDeleted(sent.id, sent.createdAt, Date.now());
    }
    const next = drafts.get(nextId);
    const isOwn = [draft.note, ...bases].some(
      (note) => note !== null && withId({ ...draft, note }, nextId).note === next?.note,
    );
    const id = records.has(nextId) || (next && !isOwn) ? createItemId() : nextId;
    drafts.set(id, withId(draft, id));
    renamed.set(draft.id, id);
  }

  return {
    file: { ...file, records: [...records.values()], drafts: [...drafts.values()] },
    renamed,
  };
};

const FORK_NAMESPACE = '2f0c9a52-5f0e-4c39-9a53-0d6a3c3e7b11';

/**
 * A draft from elsewhere as an item that never changes. The device it came
 * from may go on to send other content under its id, so its new id comes from
 * its content: the same on every device, and different for any other content.
 */
const forkDraft = (draft: NotebookRecord): NotebookRecord =>
  withId(draft, `nb-${uuidv5(`${draft.id}\n${draft.note}`, FORK_NAMESPACE)}`);

/**
 * Two files of notebooks as one. What either knows was deleted stays deleted.
 *
 * - `move`: `incoming` is from this device, for another copy of the book, and
 *   is the latest: its drafts can still be edited.
 * - `restore`: `incoming` is a backup, perhaps from another device. A draft
 *   that is known here is an older copy; any other is kept as it is.
 */
export const mergeNotebookFiles = (
  local: NotebookFile,
  incoming: NotebookFile,
  reason: 'move' | 'restore',
): NotebookFile => {
  const records = byId(mergeRecords(local.records, incoming.records).records);
  const drafts = byId(local.drafts);
  const forks: NotebookRecord[] = [];

  for (const draft of incoming.drafts) {
    if (reason === 'move') drafts.set(draft.id, draft);
    else if (!drafts.has(draft.id) && !records.has(draft.id)) forks.push(forkDraft(draft));
  }
  for (const [id, draft] of drafts) {
    const sent = records.get(id);
    if (!sent) continue;
    drafts.delete(id);
    if (sent.deletedAt === undefined && sent.note !== draft.note) forks.push(forkDraft(draft));
  }
  for (const fork of forks) {
    if (!records.has(fork.id) && !drafts.has(fork.id)) records.set(fork.id, fork);
  }
  return { ...local, records: [...records.values()], drafts: [...drafts.values()] };
};

/**
 * Adds records from the server; the same file if it already has them all. What
 * was deleted here stays deleted.
 */
export const receiveRecords = (file: NotebookFile, remote: NotebookRecord[]): NotebookFile => {
  const known = byId(file.records);
  const isNew = ({ id, note, deletedAt }: NotebookRecord) => {
    const own = known.get(id);
    if (!own) return true;
    return own.deletedAt === undefined && (deletedAt !== undefined || note > own.note);
  };
  return remote.some(isNew)
    ? mergeNotebookFiles(file, { ...emptyNotebookFile(), records: remote }, 'restore')
    : file;
};

/**
 * Makes drafts, other than those in `except`, records that can be sent: their
 * content can't change any more. Those too large are split first, and drawings
 * erased since lose their content. The same file if there is nothing to do.
 */
export const freezeDrafts = (file: NotebookFile, except: Set<string>): NotebookFile => {
  const drafts = file.drafts.filter(({ id }) => except.has(id));
  const frozen = file.drafts.filter(({ id }) => !except.has(id)).flatMap(splitRecord);
  const records = [...file.records, ...frozen];
  const erased = new Set(fullyErasedItems(records));
  if (!frozen.length && !erased.size) return file;
  const deletedAt = Date.now();
  return {
    ...file,
    records: records.map((r) => (erased.has(r.id) ? { ...r, note: '', deletedAt } : r)),
    drafts,
  };
};

export const isSameFile = (a: NotebookFile, b: NotebookFile): boolean => {
  const isSame = (one: NotebookRecord[], other: NotebookRecord[]) =>
    one.length === other.length &&
    one.every(({ id, note, deletedAt }, i) => {
      const match = other[i]!;
      return id === match.id && deletedAt === match.deletedAt && note === match.note;
    });
  return isSame(a.records, b.records) && isSame(a.drafts, b.drafts);
};
