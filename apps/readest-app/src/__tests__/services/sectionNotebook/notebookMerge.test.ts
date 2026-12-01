// @vitest-environment node
import { describe, expect, test } from 'vitest';
import fc from 'fast-check';
import type { NotebookItem, NotebookRecord } from '@/services/sectionNotebook/types';
import { decodeRecord, encodeItem } from '@/services/sectionNotebook/codec';
import { fullyErasedItems, mergeRecords, readNotebooks } from '@/services/sectionNotebook/merge';

const SECTION = { key: 'toc:a', title: '1.2' };

type Fields<T> = T extends NotebookItem ? Omit<T, 'id' | 'section' | 'createdAt'> : never;

const record = (
  id: string,
  fields: Fields<NotebookItem>,
  { createdAt = 1000, section = SECTION } = {},
): NotebookRecord => encodeItem({ id, section, createdAt, ...fields } as NotebookItem);

const text = (id: string, value: string, origin?: string, createdAt = 1000) =>
  record(
    id,
    {
      kind: 'text',
      text: value,
      x: 0.1,
      y: 0.2,
      width: 0.5,
      color: 'ink',
      ...(origin ? { origin } : {}),
    },
    { createdAt },
  );
const strokes = (id: string, ...ids: string[]) =>
  record(id, {
    kind: 'strokes',
    strokes: ids.map((stroke) => ({
      id: stroke,
      color: 'ink',
      width: 0.004,
      points: [[0.1, 0.1, 0.5]],
    })),
  });
const removal = (id: string, ...ids: string[]) => record(id, { kind: 'removal', strokes: ids });
const paper = (id: string, value: 'dots' | 'lines' | 'blank', createdAt = 1000) =>
  record(id, { kind: 'paper', paper: value }, { createdAt });
const deleted = (id: string, deletedAt = 5000): NotebookRecord => ({
  id,
  note: '',
  createdAt: 1000,
  deletedAt,
});

const notebookOf = (records: NotebookRecord[]) => {
  const { notebooks } = readNotebooks(records);
  expect([...notebooks.keys()]).toContain(SECTION.key);
  return notebooks.get(SECTION.key)!;
};

/** What two devices hold after each has taken the other's records. */
const syncBoth = (a: NotebookRecord[], b: NotebookRecord[]) => {
  const onA = mergeRecords(a, b).records;
  const onB = mergeRecords(b, a).records;
  expect(onA).toEqual(onB);
  return notebookOf(onA);
};
const textsOf = (records: NotebookRecord[]) =>
  (readNotebooks(records).notebooks.get(SECTION.key)?.texts ?? []).map((item) => item.text);

describe('merging notebook records', () => {
  test('keeps what each device added, whatever its clock says', () => {
    const day = 24 * 60 * 60 * 1000;
    const notebook = syncBoth(
      [text('nb-a', 'on the tablet', undefined, 1000 + day)],
      [text('nb-b', 'on the web'), strokes('nb-c', 's1')],
    );
    expect(notebook.texts.map((item) => item.text)).toEqual(['on the web', 'on the tablet']);
    expect(notebook.strokes.map((stroke) => stroke.id)).toEqual(['s1']);
  });

  test('keeps one copy of a record received twice', () => {
    const item = text('nb-a', 'once');
    const { records } = mergeRecords([item], [item, item, text('nb-b', 'other')]);
    expect(records.map(({ id }) => id)).toEqual(['nb-a', 'nb-b']);
  });

  test('changes neither list it is given', () => {
    const local = Object.freeze([Object.freeze(text('nb-a', 'a'))]) as NotebookRecord[];
    const remote = Object.freeze([Object.freeze(deleted('nb-a'))]) as NotebookRecord[];
    expect(mergeRecords(local, remote).records).toEqual([deleted('nb-a')]);
    expect(local).toEqual([text('nb-a', 'a')]);
  });

  test('never brings a deleted record back, and deletes it on the server again', () => {
    // From a device a year ahead: later than the deletion by its own clock.
    const oldCopy = text('nb-a', 'back?', undefined, 5000 + 365 * 24 * 60 * 60 * 1000);
    const merged = mergeRecords([deleted('nb-a')], [oldCopy]);
    expect(merged.records).toHaveLength(1);
    expect(merged.records[0]).toMatchObject({ id: 'nb-a', note: '', deletedAt: 5000 });
    expect(merged.redelete).toEqual(['nb-a']);
    expect(textsOf(merged.records)).toEqual([]);
  });

  test('takes a deletion without sending it again', () => {
    const merged = mergeRecords([text('nb-a', 'gone')], [deleted('nb-a')]);
    expect(merged).toEqual({ records: [deleted('nb-a')], redelete: [] });
    expect(mergeRecords([deleted('nb-a')], [deleted('nb-a')]).redelete).toEqual([]);
  });

  test('drops the content of a deleted record', () => {
    const { records } = mergeRecords([], [{ ...deleted('nb-a'), note: 'secret' }]);
    expect(records).toEqual([deleted('nb-a')]);
  });

  test('gives the same result in any order, however often it is repeated', () => {
    const id = fc.constantFrom('nb-a', 'nb-b', 'nb-c', 'nb-d');
    const anyRecord = fc.oneof(
      fc
        .record({ id, note: fc.string({ maxLength: 4 }), createdAt: fc.nat(3) })
        .map((live): NotebookRecord => live),
      fc
        .record({ id, deletedAt: fc.integer({ min: 1, max: 3 }), createdAt: fc.nat(3) })
        .map((gone): NotebookRecord => ({ ...gone, note: '' })),
    );
    const list = fc.array(anyRecord, { maxLength: 8 });
    const merge = (a: NotebookRecord[], b: NotebookRecord[]) => mergeRecords(a, b).records;
    fc.assert(
      fc.property(list, list, list, (a, b, c) => {
        expect(merge(a, b)).toEqual(merge(b, a));
        expect(merge(merge(a, b), c)).toEqual(merge(a, merge(b, c)));
        expect(merge(merge(a, b), b)).toEqual(merge(a, b));
        const ids = new Set([...a, ...b].map((r) => r.id));
        expect(new Set(merge(a, b).map((r) => r.id))).toEqual(ids);
        for (const gone of [...a, ...b].filter((r) => r.deletedAt !== undefined)) {
          expect(merge(a, b).find((r) => r.id === gone.id)).toMatchObject({
            note: '',
            deletedAt: expect.any(Number),
          });
        }
      }),
    );
  });
});

describe('two versions of a text', () => {
  const first = text('nb-0', 'Corrente');

  test('are both kept, in the same order everywhere', () => {
    const notebook = syncBoth(
      [first, deleted('nb-0'), text('nb-b', 'Corrente forte', 'nb-0')],
      [first, deleted('nb-0', 9000), text('nb-a', 'Corrente fraca', 'nb-0')],
    );
    expect(notebook.texts.map((item) => item.text).sort()).toEqual([
      'Corrente forte',
      'Corrente fraca',
    ]);
    expect(notebook.versions).toEqual([['nb-a', 'nb-b']]);
  });

  test('are found when one device edited the text more than once', () => {
    const notebook = syncBoth(
      [
        first,
        deleted('nb-0'),
        text('nb-a1', 'Corrente mais', 'nb-0'),
        deleted('nb-a1'),
        text('nb-a2', 'Corrente mais forte', 'nb-0'),
      ],
      [first, deleted('nb-0'), text('nb-b', 'Corrente fraca', 'nb-0')],
    );
    expect(notebook.versions).toEqual([['nb-a2', 'nb-b']]);
  });

  test('are found when the first version is still there', () => {
    // The deletion that goes with an edit can arrive after it.
    const notebook = syncBoth([first], [text('nb-b', 'Corrente fraca', 'nb-0')]);
    expect(notebook.versions).toEqual([['nb-0', 'nb-b']]);
  });

  test('are no longer two once one is deleted, and the other stays as it was', () => {
    const kept = text('nb-b', 'Corrente forte', 'nb-0');
    const both = [deleted('nb-0'), text('nb-a', 'Corrente fraca', 'nb-0'), kept];
    expect(notebookOf(both).versions).toHaveLength(1);
    const notebook = syncBoth(both, [deleted('nb-a')]);
    expect(notebook.versions).toEqual([]);
    expect(decodeRecord(kept)).toEqual({ status: 'ok', item: notebook.texts[0] });
  });

  test('do not include separate texts', () => {
    const notebook = syncBoth([text('nb-a', 'same')], [text('nb-b', 'same')]);
    expect(notebook.texts).toHaveLength(2);
    expect(notebook.versions).toEqual([]);
  });

  test('keep an edit of a text another device deleted', () => {
    const notebook = syncBoth(
      [first, deleted('nb-0')],
      [first, deleted('nb-0'), text('nb-a', 'Corrente fraca', 'nb-0')],
    );
    expect(notebook.texts.map((item) => item.text)).toEqual(['Corrente fraca']);
    expect(notebook.versions).toEqual([]);
  });

  test('are found for a passage moved on two devices', () => {
    const quote = (id: string, y: number) =>
      record(id, {
        kind: 'quote',
        text: 'um trecho',
        target: 'epubcfi(/6/4!/4/2)',
        x: 0,
        y,
        width: 1,
        origin: 'nb-0',
      });
    const notebook = syncBoth([quote('nb-a', 1)], [quote('nb-b', 2)]);
    expect(notebook.quotes.map((item) => item.y).sort()).toEqual([1, 2]);
    expect(notebook.versions).toEqual([['nb-a', 'nb-b']]);
  });
});

describe('strokes', () => {
  const idsOf = (a: NotebookRecord[], b: NotebookRecord[] = []) =>
    syncBoth(a, b)
      .strokes.map((stroke) => stroke.id)
      .sort();

  test('erased on one device stay erased beside new ones from the other', () => {
    const drawing = strokes('nb-d', 's1', 's2', 's3');
    expect(idsOf([drawing])).toEqual(['s1', 's2', 's3']);
    expect(idsOf([drawing, removal('nb-r', 's1')], [drawing, strokes('nb-e', 's4')])).toEqual([
      's2',
      's3',
      's4',
    ]);
  });

  test('are erased even when the erasure arrives first', () => {
    const early = mergeRecords([removal('nb-r', 's1')], []).records;
    expect(idsOf(early, [strokes('nb-d', 's1', 's2')])).toEqual(['s2']);
  });

  test('moved on two devices show in both places', () => {
    const drawing = strokes('nb-d', 's1');
    expect(
      idsOf(
        [drawing, removal('nb-r', 's1'), strokes('nb-e', 'moved-a')],
        [drawing, removal('nb-q', 's1'), strokes('nb-f', 'moved-b')],
      ),
    ).toEqual(['moved-a', 'moved-b']);
  });

  test('all erased, if on two devices, leave a drawing to delete', () => {
    const drawing = strokes('nb-d', 's1', 's2');
    const one = [drawing, removal('nb-r', 's1')];
    expect(fullyErasedItems(one)).toEqual([]);
    const { records } = mergeRecords(one, [drawing, removal('nb-q', 's2'), strokes('nb-e', 's3')]);
    expect(fullyErasedItems(records)).toEqual(['nb-d']);
    expect(fullyErasedItems(mergeRecords(records, [deleted('nb-d')]).records)).toEqual([]);
  });
});

describe('paper', () => {
  test('is dotted until one is chosen', () => {
    expect(syncBoth([text('nb-a', 'a')], []).paper).toBe('dots');
  });

  test('chosen on two devices is the same on both, and nothing else changes', () => {
    const shared = [text('nb-t', 'a'), strokes('nb-d', 's1')];
    const notebook = syncBoth(
      [...shared, paper('nb-a', 'lines', 2000)],
      [...shared, paper('nb-b', 'blank', 1000)],
    );
    expect(notebook.paper).toBe('lines');
    expect(notebook.texts).toHaveLength(1);
    expect(notebook.strokes).toHaveLength(1);
    // Chosen in the same millisecond: the id decides.
    expect(syncBoth([paper('nb-a', 'lines')], [paper('nb-b', 'blank')]).paper).toBe('blank');
  });
});

describe('reading notebooks', () => {
  test('keeps each section apart, with the title last saved for it', () => {
    const at = (id: string, key: string, title: string, createdAt: number) =>
      record(
        id,
        { kind: 'text', text: id, x: 0, y: 0, width: 1, color: 'ink' },
        { createdAt, section: { key, title } },
      );
    const { notebooks } = readNotebooks([
      at('nb-1', 'toc:a', 'New title', 2000),
      at('nb-2', 'toc:a', 'Old title', 1000),
      at('nb-3', 'toc:b', 'Other', 1000),
    ]);
    expect([...notebooks.keys()].sort()).toEqual(['toc:a', 'toc:b']);
    expect(notebooks.get('toc:a')!.section.title).toBe('New title');
    expect(notebooks.get('toc:a')!.texts.map((item) => item.id)).toEqual(['nb-2', 'nb-1']);
    expect(notebooks.get('toc:b')!.texts).toHaveLength(1);
  });

  test('keeps and counts what it cannot read, and reads the rest', () => {
    const newer: NotebookRecord = { id: 'nb-n', note: '{"v":2}', createdAt: 1 };
    const damaged: NotebookRecord = { id: 'nb-x', note: '{', createdAt: 1 };
    const { records } = mergeRecords([text('nb-a', 'readable')], [newer, damaged]);
    expect(records).toEqual(expect.arrayContaining([newer, damaged]));
    expect(readNotebooks(records)).toMatchObject({ newer: 1, invalid: 1 });
    expect(textsOf(records)).toEqual(['readable']);
  });

  test('does not count deleted records as damaged', () => {
    const result = readNotebooks([deleted('nb-a'), text('nb-b', 'b')]);
    expect(result).toMatchObject({ newer: 0, invalid: 0 });
    expect(result.notebooks.size).toBe(1);
  });
});
