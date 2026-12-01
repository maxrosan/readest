// @vitest-environment node
import { describe, expect, test } from 'vitest';
import type { NotebookItem, NotebookRecord } from '@/services/sectionNotebook/types';
import { createItemId, decodeRecord, encodeItem } from '@/services/sectionNotebook/codec';
import { readNotebooks } from '@/services/sectionNotebook/merge';
import {
  applyChanges,
  emptyNotebookFile,
  mergeNotebookFiles,
  parseNotebookFile,
  type NotebookChange,
  type NotebookFile,
} from '@/services/sectionNotebook/file';

const SECTION = { key: 'toc:a', title: '1.2' };
const base = { section: SECTION, createdAt: 1000 };

const text = (id: string, value: string, origin?: string) =>
  encodeItem({
    ...base,
    id,
    kind: 'text',
    text: value,
    x: 0,
    y: 0,
    width: 1,
    color: 'ink',
    ...(origin ? { origin } : {}),
  });
const strokes = (id: string, ...ids: string[]) =>
  encodeItem({
    ...base,
    id,
    kind: 'strokes',
    strokes: ids.map((s) => ({ id: s, color: 'ink', width: 0.01, points: [[0, 0]] })),
  });
const removal = (id: string, ...ids: string[]) =>
  encodeItem({ ...base, id, kind: 'removal', strokes: ids });
const paper = (id: string, value: 'dots' | 'lines' | 'blank') =>
  encodeItem({ ...base, id, kind: 'paper', paper: value });
const deleted = (id: string): NotebookRecord => ({ id, note: '', createdAt: 1000, deletedAt: 50 });

const file = (fields: Partial<NotebookFile> = {}): NotebookFile => ({
  ...emptyNotebookFile(),
  ...fields,
});
const put = (draft: NotebookRecord, from: NotebookRecord | null): NotebookChange => ({
  type: 'put',
  draft,
  bases: [from?.note ?? null],
  nextId: createItemId(),
});
const remove = (record: NotebookRecord): NotebookChange => ({
  type: 'delete',
  id: record.id,
  bases: [record.note],
  deletedAt: 50,
});

const itemsOf = ({ records, drafts }: NotebookFile): NotebookItem[] =>
  [...records, ...drafts].flatMap((record) => {
    const decoded = decodeRecord(record);
    return decoded.status === 'ok' ? [decoded.item] : [];
  });
const textsOf = (result: NotebookFile) =>
  itemsOf(result)
    .flatMap((item) => (item.kind === 'text' ? [item.text] : []))
    .sort();
const notebookOf = ({ records, drafts }: NotebookFile) => {
  const notebook = readNotebooks([...records, ...drafts]).notebooks.get(SECTION.key);
  expect(notebook).toBeDefined();
  return notebook!;
};
const strokeIds = (result: NotebookFile) =>
  notebookOf(result)
    .strokes.map((stroke) => stroke.id)
    .sort();

describe('the notebooks file', () => {
  test('is read as it was written, with fields this version does not know', () => {
    const saved = {
      ...file({ records: [deleted('nb-1')], drafts: [text('nb-2', 'a')] }),
      extra: 1,
    };
    expect(parseNotebookFile(JSON.stringify(saved))).toEqual(saved);
  });

  test.each([
    ['cut short', '{"v":1,"records":['],
    ['empty', ''],
    ['of a newer version', '{"v":2,"records":[],"drafts":[]}'],
    ['without its records', '{"v":1,"drafts":[]}'],
    ['with a record that has no content', '{"v":1,"records":[{"id":"a"}],"drafts":[]}'],
  ])('is not read when it is %s', (_name, content) => {
    expect(parseNotebookFile(JSON.stringify(emptyNotebookFile()))).not.toBeNull();
    expect(parseNotebookFile(content)).toBeNull();
  });
});

describe('a change to a draft', () => {
  const v1 = text('nb-1', 'one');
  const v2 = text('nb-1', 'two');

  test('adds it, then updates it in place', () => {
    const added = applyChanges(file(), [put(v1, null)]);
    expect(added.file.drafts).toEqual([v1]);
    const updated = applyChanges(added.file, [put(v2, v1)]);
    expect(updated.file).toEqual(file({ drafts: [v2] }));
    expect(updated.renamed.size).toBe(0);
  });

  test('leaves the file it is given as it was', () => {
    const before = file({ drafts: [v1] });
    expect(applyChanges(before, [put(v2, v1)]).file.drafts).toEqual([v2]);
    expect(before.drafts).toEqual([v1]);
  });

  test('can be repeated after a save that failed half-way', () => {
    const once = applyChanges(file({ drafts: [v1] }), [put(v2, v1)]).file;
    expect(once.drafts).toEqual([v2]);
    expect(applyChanges(once, [put(v2, v1)]).file).toEqual(once);
    const gone = applyChanges(file({ drafts: [v1] }), [remove(v1)]).file;
    expect(gone).toEqual(file({ records: [deleted('nb-1')] }));
    expect(applyChanges(gone, [remove(v1)]).file).toEqual(gone);
  });

  test('adds one new item, however often a save of it is tried', () => {
    const change = put(v2, v1);
    const first = applyChanges(file({ records: [v1] }), [change]);
    const again = applyChanges(first.file, [change]);
    expect(textsOf(first.file)).toEqual(['two']);
    expect(again).toEqual(first);
    // Typed on before the save was tried again.
    const more = { ...change, draft: text('nb-1', 'two, three'), bases: [v1.note, v2.note] };
    const typed = applyChanges(first.file, [more]);
    expect(textsOf(typed.file)).toEqual(['two, three']);
    expect(typed.renamed).toEqual(first.renamed);
    // Unless another tab has edited the new item by then.
    const id = first.renamed.get('nb-1')!;
    const edited = { ...first.file, drafts: [text(id, 'edited elsewhere', 'nb-1')] };
    expect(textsOf(applyChanges(edited, [more]).file)).toEqual(['edited elsewhere', 'two, three']);
  });

  test('knows its own earlier content when a save of more is tried again', () => {
    const v3 = text('nb-1', 'three');
    const change = { ...put(v3, v1), bases: [v1.note, v2.note] };
    for (const stored of [v1, v2, v3]) {
      const { file: result } = applyChanges(file({ drafts: [stored] }), [change]);
      expect(result).toEqual(file({ drafts: [v3] }));
    }
    const erase = { ...remove(v1), bases: [null, v1.note] };
    expect(applyChanges(file({ drafts: [v1] }), [erase]).file.records).toEqual([deleted('nb-1')]);
    expect(applyChanges(file(), [erase]).file).toEqual(file());
  });

  test('brings nothing back when a new item was deleted before a save was tried again', () => {
    const edit = put(v2, v1);
    const first = applyChanges(file({ records: [v1] }), [edit]).file;
    const [added] = first.drafts;
    expect(textsOf(first)).toEqual(['two']);
    const changes = [edit, remove(added!)];
    const once = applyChanges(first, changes).file;
    expect(textsOf(once)).toEqual([]);
    expect(applyChanges(once, changes).file).toEqual(once);

    const drawing = put(strokes('nb-d', 's1', 's2'), strokes('nb-d', 's1'));
    const drawn = applyChanges(file({ records: [strokes('nb-d', 's1')] }), [drawing]).file;
    expect(strokeIds(drawn)).toEqual(['s1', 's2']);
    const drawingChanges = [drawing, remove(drawn.drafts[0]!)];
    const erased = applyChanges(drawn, drawingChanges).file;
    expect(strokeIds(erased)).toEqual(['s1']);
    expect(applyChanges(erased, drawingChanges).file).toEqual(erased);
  });

  test('keeps both texts when another tab changed the draft too', () => {
    const other = text('nb-1', 'from the other tab');
    const { file: result, renamed } = applyChanges(file({ drafts: [other] }), [put(v2, v1)]);
    expect(textsOf(result)).toEqual(['from the other tab', 'two']);
    expect(result.drafts[0]).toEqual(other);
    expect(renamed.get('nb-1')).toBe(result.drafts[1]!.id);
    expect(notebookOf(result).versions).toHaveLength(1);
  });

  test('makes a new item once the draft is being sent, and replaces the sent one', () => {
    const { file: result, renamed } = applyChanges(file({ records: [v1] }), [put(v2, v1)]);
    expect(result.records).toEqual([{ ...deleted('nb-1'), deletedAt: expect.any(Number) }]);
    expect(textsOf(result)).toEqual(['two']);
    expect(result.drafts[0]!.id).toBe(renamed.get('nb-1'));
    expect(result.drafts[0]!.id).not.toBe('nb-1');
    expect(itemsOf(result)[0]).toMatchObject({ origin: 'nb-1' });
    expect(notebookOf(result).versions).toEqual([]);
  });

  test('keeps the origin of a text edited before', () => {
    const sent = text('nb-5', 'one', 'nb-1');
    const { file: result } = applyChanges(file({ records: [sent] }), [
      put(text('nb-5', 'two', 'nb-1'), sent),
    ]);
    expect(itemsOf(result)).toMatchObject([{ text: 'two', origin: 'nb-1' }]);
  });

  test('keeps both texts when what was sent is not what was edited', () => {
    const sent = text('nb-1', 'sent by the other tab');
    const { file: result } = applyChanges(file({ records: [sent] }), [put(v2, v1)]);
    expect(textsOf(result)).toEqual(['sent by the other tab', 'two']);
    expect(notebookOf(result).versions).toHaveLength(1);
  });

  test('keeps an edit of a text another tab deleted', () => {
    const { file: result } = applyChanges(file({ records: [deleted('nb-1')] }), [put(v2, v1)]);
    expect(textsOf(result)).toEqual(['two']);
    expect(result.records).toEqual([deleted('nb-1')]);
    expect(result.drafts[0]!.id).not.toBe('nb-1');
  });

  test('keeps a text another tab changed when this one deletes it', () => {
    const other = text('nb-1', 'changed');
    expect(applyChanges(file({ drafts: [v1] }), [remove(v1)]).file.drafts).toEqual([]);
    expect(applyChanges(file({ drafts: [other] }), [remove(v1)]).file.drafts).toEqual([other]);
  });

  test('remembers a deleted draft without its content', () => {
    const { file: result } = applyChanges(file({ drafts: [v1] }), [remove(v1)]);
    expect(result).toEqual(file({ records: [deleted('nb-1')] }));
  });

  test('deletes an item that was sent', () => {
    const { file: result } = applyChanges(file({ records: [v1] }), [remove(v1)]);
    expect(result).toEqual(file({ records: [deleted('nb-1')] }));
  });

  test('keeps a paper chosen after the first was sent', () => {
    const first = paper('nb-1', 'lines');
    const { file: result } = applyChanges(file({ records: [first] }), [
      put(paper('nb-1', 'blank'), first),
    ]);
    expect(notebookOf(result).paper).toBe('blank');
  });
});

describe('strokes added to a drawing in two tabs', () => {
  const start = strokes('nb-1', 's1');

  test('are all kept in the one draft', () => {
    const other = strokes('nb-1', 's1', 's2');
    const { file: result, renamed } = applyChanges(file({ drafts: [other] }), [
      put(strokes('nb-1', 's1', 's3'), start),
    ]);
    expect(result.drafts).toHaveLength(1);
    expect(strokeIds(result)).toEqual(['s1', 's2', 's3']);
    expect(renamed.size).toBe(0);
  });

  test('are kept even when the tab has seen them without drawing them itself', () => {
    const both = strokes('nb-1', 's1', 's2');
    const { file: result } = applyChanges(file({ drafts: [both] }), [
      put(strokes('nb-1', 's1', 's3'), both),
    ]);
    expect(strokeIds(result)).toEqual(['s1', 's2', 's3']);
  });

  test('become a drawing of their own once the first is being sent', () => {
    const { file: result } = applyChanges(file({ records: [start] }), [
      put(strokes('nb-1', 's1', 's2'), start),
    ]);
    expect(result.records).toEqual([start]);
    expect(itemsOf(result)[1]).toMatchObject({ kind: 'strokes', strokes: [{ id: 's2' }] });
    // The same drawing, still under its first id, with one more stroke.
    const again = applyChanges(result, [
      put(strokes('nb-1', 's1', 's2', 's3'), strokes('nb-1', 's1', 's2')),
    ]).file;
    expect(itemsOf(again).flatMap((i) => (i.kind === 'strokes' ? i.strokes : []))).toHaveLength(3);
    expect(strokeIds(again)).toEqual(['s1', 's2', 's3']);
  });

  test('are not added again whole after they were split', () => {
    const [split] = [strokes('nb-1', 'long')].map((whole) => {
      const decoded = decodeRecord(whole);
      if (decoded.status !== 'ok' || decoded.item.kind !== 'strokes') throw new Error('unreadable');
      const [stroke] = decoded.item.strokes;
      return encodeItem({
        ...decoded.item,
        strokes: [0, 1].map((part) => ({
          ...stroke!,
          part,
          points: [[0, part]] as [number, number][],
        })),
      });
    });
    expect(split).toBeDefined();
    const { file: result } = applyChanges(file({ records: [split!] }), [
      put(strokes('nb-1', 'long', 'new'), strokes('nb-1', 'long')),
    ]);
    expect(itemsOf(result)[1]).toMatchObject({ strokes: [{ id: 'new' }] });
    expect(strokeIds(result)).toEqual(['long', 'new']);
  });

  test('that were erased in one stay erased', () => {
    const { file: result } = applyChanges(
      file({ drafts: [strokes('nb-1', 's1', 's2'), removal('nb-r', 's1')] }),
      [put(strokes('nb-1', 's1', 's3', 's4'), start), put(removal('nb-r', 's3'), null)],
    );
    expect(strokeIds(result)).toEqual(['s2', 's4']);
  });

  test('show once, even when two items hold them', () => {
    const both = file({ records: [strokes('nb-1', 's1'), strokes('nb-2', 's1', 's2')] });
    expect(notebookOf(both).strokes.map((stroke) => stroke.id)).toEqual(['s1', 's2']);
  });
});

describe('moving notebooks on the same device', () => {
  test('keeps every item and draft under its id', () => {
    const merged = mergeNotebookFiles(
      file({ records: [text('nb-1', 'a')], drafts: [text('nb-2', 'b')] }),
      file({ records: [deleted('nb-1'), text('nb-3', 'c')], drafts: [text('nb-4', 'd')] }),
      'move',
    );
    expect(merged).toEqual(
      file({
        records: [deleted('nb-1'), text('nb-3', 'c')],
        drafts: [text('nb-2', 'b'), text('nb-4', 'd')],
      }),
    );
  });

  test('takes the latest draft over one an import that failed left behind', () => {
    const merged = mergeNotebookFiles(
      file({ drafts: [text('nb-1', 'left behind')] }),
      file({ drafts: [text('nb-1', 'latest')] }),
      'move',
    );
    expect(merged.drafts).toEqual([text('nb-1', 'latest')]);
  });

  test('does not bring a deleted draft back', () => {
    const left = file({ drafts: [text('nb-1', 'left behind')] });
    const merged = mergeNotebookFiles(left, file({ records: [deleted('nb-1')] }), 'move');
    expect(merged).toEqual(file({ records: [deleted('nb-1')] }));
  });

  test('keeps a draft that says more than the item sent under its id', () => {
    const merged = mergeNotebookFiles(
      file({ records: [text('nb-1', 'sent')] }),
      file({ drafts: [text('nb-1', 'sent and more')] }),
      'move',
    );
    expect(textsOf(merged)).toEqual(['sent', 'sent and more']);
    expect(new Set(itemsOf(merged).map((item) => item.id)).size).toBe(2);
  });
});

describe('restoring notebooks from a backup', () => {
  const backup = file({ records: [text('nb-1', 'sent')], drafts: [text('nb-2', 'draft')] });

  test('keeps what is here and adds what is missing', () => {
    const here = file({ records: [text('nb-8', 'here')], drafts: [text('nb-9', 'draft here')] });
    const merged = mergeNotebookFiles(here, backup, 'restore');
    expect(textsOf(merged)).toEqual(['draft', 'draft here', 'here', 'sent']);
    expect(merged.drafts).toEqual(here.drafts);
  });

  test('never brings back what was deleted here', () => {
    const here = file({ records: [deleted('nb-1'), deleted('nb-2')] });
    const other = mergeNotebookFiles(here, file({ drafts: [text('nb-7', 'new')] }), 'restore');
    expect(textsOf(other)).toEqual(['new']);
    expect(mergeNotebookFiles(here, backup, 'restore')).toEqual(here);
  });

  test('takes what the backup knows was deleted', () => {
    const merged = mergeNotebookFiles(
      file({ records: [text('nb-1', 'a')], drafts: [text('nb-2', 'b')] }),
      file({ records: [deleted('nb-1'), deleted('nb-2')] }),
      'restore',
    );
    expect(merged).toEqual(file({ records: [deleted('nb-1'), deleted('nb-2')] }));
  });

  test('ignores an older copy of a draft that is here, or was sent since', () => {
    const drafted = file({ drafts: [text('nb-2', 'draft, and more')] });
    expect(textsOf(mergeNotebookFiles(drafted, backup, 'restore'))).toEqual([
      'draft, and more',
      'sent',
    ]);
    const sent = file({ records: [text('nb-2', 'draft, and more')] });
    expect(textsOf(mergeNotebookFiles(sent, backup, 'restore'))).toEqual([
      'draft, and more',
      'sent',
    ]);
  });

  test('gives a draft from elsewhere the same new id on every device, and never edits it', () => {
    const one = mergeNotebookFiles(file(), backup, 'restore');
    const two = mergeNotebookFiles(file(), backup, 'restore');
    expect(textsOf(one)).toEqual(['draft', 'sent']);
    expect(one).toEqual(two);
    // Under its own id, it could be sent with other content by the first device.
    expect(itemsOf(one).map((item) => item.id)).not.toContain('nb-2');
    expect(one.drafts).toEqual([]);
    expect(mergeNotebookFiles(one, backup, 'restore')).toEqual(one);
  });

  test('gives two contents of a draft two ids, and finds them to be versions', () => {
    const later = file({ drafts: [text('nb-2', 'draft, later')] });
    const merged = mergeNotebookFiles(
      mergeNotebookFiles(file(), backup, 'restore'),
      later,
      'restore',
    );
    expect(textsOf(merged)).toEqual(['draft', 'draft, later', 'sent']);
    expect(notebookOf(merged).versions).toHaveLength(1);
  });

  test('does not bring back a restored draft that was deleted since', () => {
    const restored = mergeNotebookFiles(file(), backup, 'restore');
    const draft = restored.records.find(({ note }) => note.includes('"draft"'))!;
    expect(draft).toBeDefined();
    const { file: after } = applyChanges(restored, [remove(draft)]);
    expect(textsOf(mergeNotebookFiles(after, backup, 'restore'))).toEqual(['sent']);
  });

  test('keeps a draft it cannot read as it is', () => {
    const newer = { id: 'nb-2', note: '{"v":9}', createdAt: 1 };
    const merged = mergeNotebookFiles(file(), file({ drafts: [newer] }), 'restore');
    expect(merged.records).toHaveLength(1);
    expect(merged.records[0]).toMatchObject({ note: '{"v":9}', createdAt: 1 });
  });
});
