import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import fc from 'fast-check';

vi.mock('@/utils/supabase', async () => (await import('./fakeSyncServer')).mockSupabase());
vi.mock('@/utils/access', async () => (await import('./fakeSyncServer')).mockAccess());

import type { NotebookRecord, TextItem } from '@/services/sectionNotebook/types';
import { createItemId, decodeRecord } from '@/services/sectionNotebook/codec';
import { readNotebooks } from '@/services/sectionNotebook/merge';
import { NotebookStore } from '@/services/sectionNotebook/store';
import { NotebookSync } from '@/services/sectionNotebook/sync';
import { database, FakeConnection } from './fakeSyncServer';
import { FakeFs, FakeLocks } from './helpers';

/**
 * Anything people do in three tabs on two devices, with a connection and a
 * disk that fail and an app that is killed. Whatever the order, each text and
 * stroke that was saved is there in the end, unless someone changed or erased
 * exactly that, and then it is not.
 */

const SECTION = { key: 'toc:a', title: '1.2' };
const TABS = 3;
/** The first two tabs are on one device. */
const deviceOf = (tab: number) => (tab < 2 ? 0 : 1);

const textItem = (text: string): TextItem => ({
  id: createItemId(),
  section: SECTION,
  createdAt: 1000,
  kind: 'text',
  text,
  x: 0,
  y: 0,
  width: 1,
  color: 'ink',
});

/** Also those of an app that was killed, as they listen to the page. */
const opened: NotebookStore[] = [];

class Tab {
  store!: NotebookStore;
  sync!: NotebookSync;
  connection = new FakeConnection('u1');
  /** The text box someone left open, and what they last put in it. */
  typing: { item: TextItem; from: NotebookRecord; text: string } | null = null;
  drawing: { id: string; strokes: string[]; from: NotebookRecord } | null = null;

  constructor(private readonly fs: FakeFs) {}

  async open() {
    this.typing = null;
    this.drawing = null;
    this.store = new NotebookStore(this.fs, 'h1');
    opened.push(this.store);
    await this.store.load();
    this.sync = new NotebookSync(this.store, this.connection, () => true);
    this.sync.setAccount('u1');
  }

  notebook = () => readNotebooks(this.store.getState().records).notebooks.get(SECTION.key);

  /** The nth text shown, with its record. */
  pick(n: number) {
    const found = this.store.getState().records.flatMap((record) => {
      const decoded = record.deletedAt === undefined ? decodeRecord(record) : null;
      return decoded?.status === 'ok' && decoded.item.kind === 'text'
        ? [{ item: decoded.item, record }]
        : [];
    });
    return found.length ? found[n % found.length]! : null;
  }
}

const action = fc.oneof(
  { weight: 4, arbitrary: fc.constant('write' as const) },
  { weight: 4, arbitrary: fc.constant('edit' as const) },
  { weight: 4, arbitrary: fc.constant('type' as const) },
  { weight: 1, arbitrary: fc.constant('stop typing' as const) },
  { weight: 2, arbitrary: fc.constant('remove' as const) },
  { weight: 4, arbitrary: fc.constant('draw' as const) },
  { weight: 2, arbitrary: fc.constant('erase' as const) },
  { weight: 3, arbitrary: fc.constant('save' as const) },
  { weight: 1, arbitrary: fc.constant('fail to save' as const) },
  { weight: 1, arbitrary: fc.constant('save half' as const) },
  { weight: 4, arbitrary: fc.constant('sync' as const) },
  { weight: 1, arbitrary: fc.constant('sync offline' as const) },
  { weight: 2, arbitrary: fc.constant('lose the answer' as const) },
  { weight: 1, arbitrary: fc.constant('restart' as const) },
  { weight: 1, arbitrary: fc.constant('write during a sync' as const) },
);
type StepOf<T> = T extends fc.Arbitrary<infer U> ? U : never;
const step = fc.record({
  tab: fc.nat(TABS - 1),
  action,
  n: fc.nat(20),
});

const run = async (steps: StepOf<typeof step>[]) => {
  database.rows.clear();
  const disks = [new FakeFs(), new FakeFs()];
  const tabs = Array.from({ length: TABS }, (_, i) => new Tab(disks[deviceOf(i)]!));
  for (const tab of tabs) await tab.open();

  const written = new Set<string>();
  /** Changed or removed by someone who had exactly this. */
  const gone = new Set<string>();
  const drawn = new Set<string>();
  const erased = new Set<string>();
  let count = 0;

  const write = (tab: Tab) => {
    const text = `text ${count++}`;
    written.add(text);
    tab.store.put(textItem(text), null);
  };

  for (const { tab: index, action: act, n } of steps) {
    const tab = tabs[index]!;
    const disk = disks[deviceOf(index)]!;
    if (act === 'write') write(tab);
    if (act === 'edit') {
      const picked = tab.pick(n);
      if (picked && picked.record.id !== tab.typing?.from.id) {
        const text = `text ${count++}`;
        written.add(text);
        gone.add(picked.item.text);
        tab.store.put({ ...picked.item, text }, picked.record);
      }
    }
    if (act === 'type') {
      const text = `text ${count++}`;
      if (tab.typing) {
        written.add(text);
        gone.add(tab.typing.text);
        const from = tab.store.put({ ...tab.typing.item, text }, tab.typing.from)!;
        tab.typing = { ...tab.typing, from, text };
      } else {
        const picked = tab.pick(n);
        if (picked) {
          tab.store.setEditing(picked.record);
          tab.typing = { item: picked.item, from: picked.record, text: picked.item.text };
        }
      }
    }
    if (act === 'stop typing') {
      tab.typing = null;
      tab.store.setEditing(null);
    }
    if (act === 'remove') {
      const picked = tab.pick(n);
      if (picked && picked.record.id !== tab.typing?.from.id) {
        gone.add(picked.item.text);
        tab.store.remove(picked.record);
      }
    }
    if (act === 'draw') {
      const stroke = `stroke ${count++}`;
      drawn.add(stroke);
      const id = tab.drawing?.id ?? createItemId();
      const strokes = tab.drawing?.strokes ?? [];
      strokes.push(stroke);
      const from = tab.store.put(
        {
          id,
          section: SECTION,
          createdAt: 1000,
          kind: 'strokes',
          strokes: strokes.map((s) => ({ id: s, color: 'ink', width: 0.1, points: [[0, 0]] })),
        },
        tab.drawing?.from ?? null,
      )!;
      tab.drawing = n % 5 ? { id, strokes, from } : null;
    }
    if (act === 'erase') {
      const strokes = tab.notebook()?.strokes ?? [];
      const picked = strokes[n % Math.max(1, strokes.length)];
      if (picked) {
        erased.add(picked.id);
        tab.store.put(
          {
            id: createItemId(),
            section: SECTION,
            createdAt: 1000,
            kind: 'removal',
            strokes: [picked.id],
          },
          null,
        );
      }
    }
    if (act === 'save') expect(await tab.store.flush()).toBe(true);
    if (act === 'fail to save') {
      disk.beforeWrite = () => {
        throw new Error('disk full');
      };
      await tab.store.flush();
    }
    if (act === 'save half') {
      let writes = 0;
      disk.beforeWrite = () => {
        if (writes++) throw new Error('killed');
      };
      await tab.store.flush();
    }
    disk.beforeWrite = () => {};
    if (act === 'sync') expect(await tab.sync.sync()).toBe(true);
    if (act === 'sync offline') {
      tab.connection.beforePull = () => {
        throw new Error('offline');
      };
      expect(await tab.sync.sync()).toBe(false);
    }
    if (act === 'lose the answer') {
      tab.connection.afterPush = () => {
        throw new Error('connection lost');
      };
      await tab.sync.sync();
    }
    if (act === 'write during a sync') {
      let isFirst = true;
      tab.connection.beforePush = () => {
        if (isFirst) write(tab);
        isFirst = false;
      };
      expect(await tab.sync.sync()).toBe(true);
    }
    tab.connection.beforePull = () => {};
    tab.connection.beforePush = () => {};
    tab.connection.afterPush = (result) => result;
    if (act === 'restart') {
      // Killed after it said it was saved, with no chance to close anything.
      expect(await tab.store.flush()).toBe(true);
      await tab.open();
    }
  }

  for (const tab of tabs) tab.store.setEditing(null);
  for (let round = 0; round < 2; round++) {
    for (const tab of tabs) expect(await tab.sync.sync()).toBe(true);
  }

  const expectedTexts = [...written].filter((text) => !gone.has(text)).sort();
  const expectedStrokes = [...drawn].filter((stroke) => !erased.has(stroke)).sort();
  const notebooks = tabs.map((tab) => tab.notebook());
  for (const notebook of notebooks) {
    expect((notebook?.texts ?? []).map(({ text }) => text).sort()).toEqual(expectedTexts);
    expect((notebook?.strokes ?? []).map(({ id }) => id).sort()).toEqual(expectedStrokes);
    expect(notebook).toEqual(notebooks[0]);
  }
  // The server has the same, and nothing left of what was removed.
  const live = database.ofUser('u1').filter((row) => !row['deleted_at']);
  const liveTexts = live.flatMap((row) => {
    const { kind, text } = JSON.parse(String(row['note'])) as { kind: string; text?: string };
    return kind === 'text' ? [text] : [];
  });
  expect(liveTexts.sort()).toEqual(expectedTexts);
  for (const tab of tabs) expect(tab.sync.getStatus()).toBe('synced');
  for (const row of database.ofUser('u1')) if (row['deleted_at']) expect(row['note']).toBe('');
};

const runAndClose = async (steps: StepOf<typeof step>[]) => {
  try {
    await run(steps);
  } finally {
    for (const store of opened.splice(0)) await store.close();
  }
};

beforeEach(() => {
  localStorage.clear();
  // Shared by both devices, which only makes them take turns.
  vi.stubGlobal('navigator', { ...globalThis.navigator, locks: new FakeLocks() });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('nothing is lost, repeated or brought back, whatever happens', async () => {
  const numRuns = Number(process.env['NOTEBOOK_RUNS'] ?? 40);
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 5, maxLength: 40 }), runAndClose), {
    numRuns,
  });
}, 600_000);
