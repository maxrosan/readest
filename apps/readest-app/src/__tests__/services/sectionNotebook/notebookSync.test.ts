import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('@/utils/supabase', async () => (await import('./fakeSyncServer')).mockSupabase());
vi.mock('@/utils/access', async () => (await import('./fakeSyncServer')).mockAccess());

import type { NotebookItem, NotebookRecord, TextItem } from '@/services/sectionNotebook/types';
import { createItemId, encodeItem } from '@/services/sectionNotebook/codec';
import { emptyNotebookFile, parseNotebookFile } from '@/services/sectionNotebook/file';
import { withNotebooksRemoved } from '@/services/sectionNotebook/lifecycle';
import { readNotebooks } from '@/services/sectionNotebook/merge';
import { NotebookStore } from '@/services/sectionNotebook/store';
import { NOTEBOOK_RETRY_MS, NotebookSync } from '@/services/sectionNotebook/sync';
import { markNotebooksMoved } from '@/services/sectionNotebook/storage';
import { SYNC_NOTES_INTERVAL_SEC } from '@/services/constants';
import { database, FakeConnection } from './fakeSyncServer';
import { deferred, FakeFs, FakeLocks } from './helpers';

const SECTION = { key: 'toc:a', title: '1.2' };
const INTERVAL = SYNC_NOTES_INTERVAL_SEC * 1000;
const DAY = 24 * 60 * 60 * 1000;

const textItem = (text: string, id = createItemId()): TextItem => ({
  id,
  section: SECTION,
  createdAt: 1000,
  kind: 'text',
  text,
  x: 0,
  y: 0,
  width: 1,
  color: 'ink',
});

/** A device, with its own files, locks and connection. */
class Device {
  fs = new FakeFs();
  locks = new FakeLocks();
  connection: FakeConnection;
  enabled = true;
  store!: NotebookStore;
  sync!: NotebookSync;

  constructor(readonly userId = 'u1') {
    this.connection = new FakeConnection(userId);
  }

  /** Only one device's locks and marks are in use at a time. */
  use() {
    vi.stubGlobal('navigator', { ...globalThis.navigator, locks: this.locks });
    return this;
  }

  async open(hash = 'h1') {
    this.use();
    this.store = new NotebookStore(this.fs, hash);
    await this.store.load();
    this.sync = new NotebookSync(this.store, this.connection, () => this.enabled);
    this.sync.setAccount(this.userId);
    return this;
  }

  write = (text: string) => this.store.put(textItem(text), null)!;
  texts = () =>
    (readNotebooks(this.store.getState().records).notebooks.get(SECTION.key)?.texts ?? [])
      .map(({ text }) => text)
      .sort();
  find = (id: string) => this.store.getState().records.find((record) => record.id === id)!;
  saved = (hash = 'h1') => {
    const file = parseNotebookFile(this.fs.files.get(`${hash}/notebooks.json`) ?? '');
    expect(file).not.toBeNull();
    return file!;
  };

  async runSync() {
    this.use();
    return this.sync.sync();
  }
}

const serverTexts = (userId = 'u1') =>
  database
    .ofUser(userId)
    .filter((row) => row['type'] === 'notebook-item' && !row['deleted_at'])
    .map((row) => (JSON.parse(String(row['note'])) as { text: string }).text)
    .sort();

let devices: Device[];
const device = (userId?: string) => {
  const created = new Device(userId);
  devices.push(created);
  return created;
};

beforeEach(() => {
  database.rows.clear();
  database.maxRows = 1000;
  devices = [];
  localStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(async () => {
  for (const one of devices) {
    one.sync?.stop();
    one.fs.beforeWrite = () => {};
    await one.store?.close();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('syncing notebooks', () => {
  test('brings what one device wrote to another, both ways', async () => {
    const tablet = await device().open();
    tablet.write('from the tablet');
    expect(await tablet.runSync()).toBe(true);
    expect(tablet.sync.getStatus()).toBe('synced');
    expect(serverTexts()).toEqual(['from the tablet']);

    const web = await device().open();
    web.write('from the web');
    expect(await web.runSync()).toBe(true);
    expect(web.texts()).toEqual(['from the tablet', 'from the web']);
    await tablet.runSync();
    expect(tablet.texts()).toEqual(['from the tablet', 'from the web']);
    const [onTablet, onWeb] = [tablet, web].map((one) => new Set(one.saved().records));
    expect(onTablet).toEqual(onWeb);
  });

  test('asks for one book by its hash, and sends no meta hash', async () => {
    const one = await device().open();
    one.write('a');
    await one.runSync();
    expect(one.connection.pulls).toEqual([
      { since: 0, type: 'notes', book: 'h1', metaHash: undefined },
    ]);
    const [data] = one.connection.pushes;
    expect(Object.keys(data!)).toEqual(['notes']);
    expect(data!.notes![0]).toMatchObject({ bookHash: 'h1', type: 'notebook-item', cfi: '' });
    expect(data!.notes![0]).not.toHaveProperty('metaHash');
  });

  test('leaves the other notes of the book alone', async () => {
    const other = { user_id: 'u1', book_hash: 'h1', id: 'n1', type: 'annotation', cfi: 'x' };
    database.rows.set('u1|h1|n1', { ...other, note: 'a note', updated_at: '2026-11-01T00:00:00Z' });
    const before = structuredClone(database.rows.get('u1|h1|n1'));
    const one = await device().open();
    one.write('a');
    expect(await one.runSync()).toBe(true);
    expect(database.rows.get('u1|h1|n1')).toEqual(before);
    expect(one.saved().records).toHaveLength(1);
    expect(one.connection.pushedIds()).not.toContain('n1');
  });

  test('sends only what the server does not have', async () => {
    const one = await device().open();
    one.write('first');
    await one.runSync();
    one.write('second');
    await one.runSync();
    await one.runSync();
    expect(one.connection.pushes.map(({ notes }) => notes!.length)).toEqual([1, 1]);

    const again = device();
    again.fs = one.fs;
    await again.open();
    expect(await again.runSync()).toBe(true);
    expect(again.connection.pushes).toEqual([]);
    expect(again.sync.getStatus()).toBe('synced');
  });

  test('sends again what the server lost, as when it went back to a backup', async () => {
    const one = await device().open();
    one.write('kept');
    await one.runSync();
    database.rows.clear();
    await one.open();
    expect(await one.runSync()).toBe(true);
    expect(serverTexts()).toEqual(['kept']);
  });

  test('gets every one of more than a thousand items', async () => {
    const records = Array.from({ length: 1500 }, (_, i) => encodeItem(textItem(`text ${i}`)));
    const one = device();
    one.fs.files.set('h1/notebooks.json', JSON.stringify({ ...emptyNotebookFile(), records }));
    await one.open();
    expect(await one.runSync()).toBe(true);
    expect(one.connection.pushes.map(({ notes }) => notes!.length)).toEqual(Array(15).fill(100));

    const other = await device().open();
    expect(await other.runSync()).toBe(true);
    expect(other.saved().records).toHaveLength(1500);
    expect(other.connection.pushes).toEqual([]);
  });

  test('keeps an item it can not read, and the rest goes on', async () => {
    const newer: NotebookRecord = { id: 'nb-newer', note: '{"v":2,"kind":"audio"}', createdAt: 1 };
    const broken: NotebookRecord = { id: 'nb-broken', note: '{', createdAt: 1 };
    const records = [newer, broken, encodeItem(textItem('fine'))];
    const one = device();
    one.fs.files.set('h1/notebooks.json', JSON.stringify({ ...emptyNotebookFile(), records }));
    await one.open();
    expect(await one.runSync()).toBe(true);
    const other = await device().open();
    expect(await other.runSync()).toBe(true);
    expect(other.saved().records).toEqual(expect.arrayContaining([newer, broken]));
    expect(other.texts()).toEqual(['fine']);
  });
});

describe('sync that is off', () => {
  test.each([
    ['without an account', (one: Device) => one.sync.setAccount(null)],
    ['when it is switched off', (one: Device) => void (one.enabled = false)],
  ])('sends and gets nothing %s, but saves', async (_name, turnOff) => {
    const one = await device().open();
    turnOff(one);
    one.write('only here');
    expect(await one.runSync()).toBe(false);
    expect(one.sync.getStatus()).toBe('off');
    expect([one.connection.pulls, one.connection.pushes]).toEqual([[], []]);
    await one.store.flush();
    expect(one.saved().drafts).toHaveLength(1);

    one.enabled = true;
    one.sync.setAccount('u1');
    expect(await one.runSync()).toBe(true);
    expect(serverTexts()).toEqual(['only here']);
  });

  test('sends nothing more once it is switched off half-way', async () => {
    const one = await device().open();
    one.write('kept');
    one.connection.beforePull = () => void (one.enabled = false);
    expect(await one.runSync()).toBe(false);
    expect(one.connection.pulls).toHaveLength(1);
    expect(one.connection.pushes).toEqual([]);
    expect(one.sync.getStatus()).toBe('off');
  });

  test('can not use notebooks that can only be read, or not even that', async () => {
    const one = device();
    one.fs.files.set('h1/notebooks.json', '{');
    await one.open();
    expect(await one.runSync()).toBe(false);
    expect(one.connection.pulls).toEqual([]);
    expect(one.fs.files.get('h1/notebooks.json')).toBe('{');
    one.fs.files.clear();
    await one.open();
    expect(await one.runSync()).toBe(true);
  });
});

describe('another account', () => {
  test('gets the items of this device, and never those of the first account', async () => {
    const first = await device('u1').open();
    first.write('of the first');
    await first.runSync();

    const one = await device('u2').open();
    one.write('here');
    await one.runSync();
    expect(one.texts()).toEqual(['here']);
    expect([serverTexts('u1'), serverTexts('u2')]).toEqual([['of the first'], ['here']]);

    one.connection.userId = 'u3';
    one.sync.setAccount('u3');
    expect(await one.runSync()).toBe(true);
    expect(serverTexts('u3')).toEqual(['here']);
    expect(one.connection.pulls.at(-1)).toMatchObject({ since: 0 });
  });

  test('is sent nothing meant for the first when it changes half-way', async () => {
    const one = await device('u1').open();
    one.write('private');
    const other = encodeItem(textItem('of u2'));
    let switched = false;
    one.connection.beforePull = () => {
      if (switched) return;
      switched = true;
      one.connection.userId = 'u2';
      one.sync.setAccount(null);
    };
    database.rows.set(`u2|h1|${other.id}`, {
      user_id: 'u2',
      book_hash: 'h1',
      type: 'notebook-item',
      updated_at: new Date().toISOString(),
      id: other.id,
      note: other.note,
    });
    expect(await one.runSync()).toBe(false);
    expect(switched).toBe(true);
    expect(one.connection.pushes).toEqual([]);
    expect(one.texts()).toEqual(['private']);
  });
});

describe('a connection that fails', () => {
  test('before the server gets it keeps everything, and it is sent later', async () => {
    const one = await device().open();
    one.write('kept');
    one.connection.beforePull = () => {
      throw new Error('offline');
    };
    expect(await one.runSync()).toBe(false);
    expect(one.sync.getStatus()).toBe('failed');
    // Not sent, so it can still be edited in place.
    expect(one.saved().drafts).toHaveLength(1);

    one.connection.beforePull = () => {};
    await one.open();
    expect(await one.runSync()).toBe(true);
    expect(serverTexts()).toEqual(['kept']);
  });

  test('before its answer arrives makes no second copy, also after a restart', async () => {
    const one = await device().open();
    const item = textItem('once');
    const record = one.store.put(item, null)!;
    one.connection.afterPush = () => {
      throw new Error('connection lost');
    };
    expect(await one.runSync()).toBe(false);
    expect(serverTexts()).toEqual(['once']);
    expect(one.saved().records.map(({ id }) => id)).toEqual([item.id]);

    // Edited after that: what may have been sent is replaced, not changed.
    await one.open();
    const row = structuredClone(database.rows.get(`u1|h1|${item.id}`));
    one.store.put({ ...item, text: 'once, edited' }, record);
    one.connection.afterPush = (result) => result;
    expect(await one.runSync()).toBe(true);
    expect(serverTexts()).toEqual(['once, edited']);
    expect(row).toMatchObject({ note: record.note });
    expect(database.rows.get(`u1|h1|${item.id}`)).toMatchObject({ note: '' });
    expect(database.ofUser('u1')).toHaveLength(2);
  });

  test('half-way keeps what was confirmed, and sends the rest later', async () => {
    const records = Array.from({ length: 250 }, (_, i) => encodeItem(textItem(`text ${i}`)));
    const one = device();
    one.fs.files.set('h1/notebooks.json', JSON.stringify({ ...emptyNotebookFile(), records }));
    await one.open();
    let pushes = 0;
    one.connection.beforePush = () => {
      pushes++;
      if (pushes === 2) throw new Error('connection lost');
    };
    expect(await one.runSync()).toBe(false);
    expect(database.ofUser('u1')).toHaveLength(100);
    expect(pushes).toBe(2);
    expect(await one.runSync()).toBe(true);
    expect(database.ofUser('u1')).toHaveLength(250);
    expect(one.connection.pushes.map(({ notes }) => notes!.length)).toEqual([100, 100, 100, 50]);
    const sent = [...one.connection.pushes[0]!.notes!, ...one.connection.pushes[2]!.notes!];
    expect(new Set(sent.map(({ id }) => id)).size).toBe(200);
  });

  test('confirms only the ids in the answer', async () => {
    const one = await device().open();
    const [a, b] = [one.write('a'), one.write('b')];
    one.connection.afterPush = (result) => ({
      ...result,
      notes: result.notes!.filter(({ id }) => id !== b.id),
    });
    expect(await one.runSync()).toBe(false);
    expect(one.sync.getStatus()).toBe('failed');
    expect(one.connection.pushes).toHaveLength(1);
    database.rows.delete(`u1|h1|${b.id}`);
    one.connection.afterPush = (result) => result;
    expect(await one.runSync()).toBe(true);
    expect(one.connection.pushes[1]!.notes!.map(({ id }) => id)).toEqual([b.id]);
    expect(serverTexts()).toEqual(['a', 'b']);
    expect(a.id).not.toBe(b.id);
  });

  test('with an answer that has no notes is not taken for an empty server', async () => {
    const one = await device().open();
    one.write('kept');
    vi.spyOn(one.connection, 'pullChanges').mockResolvedValueOnce({
      books: null,
      configs: null,
      notes: null,
    });
    expect(await one.runSync()).toBe(false);
    expect(one.connection.pushes).toEqual([]);
    expect(await one.runSync()).toBe(true);
    expect(one.connection.pushes).toHaveLength(1);
  });

  test('is not used for items that could not be saved first', async () => {
    const one = await device().open();
    one.write('not saved');
    one.fs.beforeWrite = () => {
      throw new Error('disk full');
    };
    expect(await one.runSync()).toBe(false);
    expect(one.connection.pushes).toEqual([]);
    expect(one.texts()).toEqual(['not saved']);
    one.fs.beforeWrite = () => {};
    expect(await one.runSync()).toBe(true);
    expect(serverTexts()).toEqual(['not saved']);
  });
});

describe('changes on two devices', () => {
  test('of one text are both kept, the same on both', async () => {
    const tablet = await device().open();
    const item = textItem('Corrente');
    tablet.store.put(item, null);
    await tablet.runSync();
    const web = await device().open();
    await web.runSync();

    tablet.store.put({ ...item, text: 'Corrente forte' }, tablet.find(item.id));
    const weak = web.store.put({ ...item, text: 'Corrente fraca' }, web.find(item.id));
    web.store.put({ ...item, text: 'Corrente mais fraca' }, weak);
    for (const one of [tablet, web, tablet]) expect(await one.runSync()).toBe(true);
    const notebooks = [tablet, web].map(
      (one) => readNotebooks(one.store.getState().records).notebooks.get(SECTION.key)!,
    );
    expect(notebooks[0]!.texts).toHaveLength(2);
    expect(notebooks[0]).toEqual(notebooks[1]);
    expect(notebooks[0]!.versions).toHaveLength(1);
    expect(tablet.texts()).toEqual(['Corrente forte', 'Corrente mais fraca']);
  });

  test('never bring back what one deleted, if the other sends its old copy', async () => {
    const tablet = await device().open();
    const record = tablet.write('gone');
    await tablet.runSync();
    const web = await device().open();
    await web.runSync();
    tablet.use().store.remove(tablet.find(record.id));
    await tablet.runSync();
    expect(serverTexts()).toEqual([]);

    // An app with a clock a year ahead that ignores the rules.
    const ahead = Date.now() + 365 * DAY;
    await web.connection.pushChanges({
      notes: [
        {
          bookHash: 'h1',
          id: record.id,
          type: 'notebook-item',
          cfi: '',
          note: record.note,
          createdAt: 1,
          updatedAt: ahead,
        },
      ],
    });
    expect(serverTexts()).toEqual(['gone']);
    await tablet.open();
    expect(await tablet.runSync()).toBe(true);
    expect(tablet.texts()).toEqual([]);
    expect(serverTexts()).toEqual([]);
    expect(await web.runSync()).toBe(true);
    expect(web.texts()).toEqual([]);
  });

  test('show what was deleted between receiving and sending, with nothing failed', async () => {
    const tablet = await device().open();
    const { id } = tablet.write('gone');
    await tablet.runSync();
    const web = await device().open();
    await web.runSync();
    // Both send all they have to a server that went back to an empty backup.
    database.rows.clear();
    await web.open();
    web.connection.beforePush = async () => {
      web.connection.beforePush = () => {};
      const deletedAt = Date.now() - 7 * DAY;
      await tablet.connection.pushChanges({
        notes: [
          {
            bookHash: 'h1',
            id,
            type: 'notebook-item',
            cfi: '',
            note: '',
            createdAt: 1,
            updatedAt: deletedAt,
            deletedAt,
          },
        ],
      });
    };
    const synced = await web.runSync();
    expect(web.connection.pushedIds()).toEqual([id]);
    expect(web.texts()).toEqual([]);
    expect(web.saved().records).toMatchObject([{ id, note: '' }]);
    expect(serverTexts()).toEqual([]);
    expect([synced, web.sync.getStatus()]).toEqual([true, 'synced']);
  });

  test('keep arriving after a deletion from a clock that is a year ahead', async () => {
    const [tablet, web] = [await device().open(), await device().open()];
    const record = tablet.use().store.put(textItem('gone'), null)!;
    await tablet.runSync();
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 365 * DAY);
    tablet.store.remove(tablet.find(record.id));
    await tablet.store.flush();
    now.mockRestore();
    await tablet.runSync();

    web.write('first');
    await web.runSync();
    tablet.write('after that');
    await tablet.runSync();
    expect(await web.runSync()).toBe(true);
    expect(web.texts()).toEqual(['after that', 'first']);
    expect(web.connection.pulls.map(({ since }) => since > 0)).toEqual([false, true]);
    const oldest = Math.min(...web.connection.pulls.slice(1).map(({ since }) => since));
    expect(Date.now() - oldest).toBeGreaterThanOrEqual(DAY);
  });

  test('do not send the text someone is typing', async () => {
    const one = await device().open();
    const item = textItem('typ');
    one.store.setEditing(one.store.put(item, null));
    one.write('done');
    expect(await one.runSync()).toBe(true);
    expect(serverTexts()).toEqual(['done']);
    expect(one.sync.getStatus()).toBe('waiting');
    one.store.setEditing(null);
    expect(await one.runSync()).toBe(true);
    expect(serverTexts()).toEqual(['done', 'typ']);
    expect(one.sync.getStatus()).toBe('synced');
  });

  test('send what is written during a sync after it', async () => {
    const one = await device().open();
    const item = textItem('one');
    const record = one.store.put(item, null)!;
    const gate = deferred();
    one.connection.beforePush = () => gate.promise;
    const first = one.runSync();
    await vi.waitFor(() => expect(one.connection.pushes).toHaveLength(1));
    expect(one.sync.getStatus()).toBe('syncing');
    one.store.put({ ...item, text: 'two' }, record);
    one.store.put(
      {
        ...item,
        id: createItemId(),
        kind: 'strokes',
        strokes: [{ id: 's1', color: 'ink', width: 1, points: [[0, 0]] }],
      } as NotebookItem,
      null,
    );
    const second = one.sync.sync();
    gate.resolve();
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(one.texts()).toEqual(['two']);
    expect(database.ofUser('u1').filter((row) => !row['deleted_at'])).toHaveLength(2);
    expect(one.sync.getStatus()).toBe('synced');
  });
});

describe('a book removed or replaced during a sync', () => {
  test('is not sent again after all its data was deleted', async () => {
    const one = await device().open();
    one.write('private');
    const gate = deferred();
    one.connection.beforePull = () => gate.promise;
    const syncing = one.runSync();
    await vi.waitFor(() => expect(one.connection.pulls).toHaveLength(1));
    const order: string[] = [];
    one.connection.beforePush = () => void order.push('push');
    const removal = withNotebooksRemoved('h1', async () => {
      order.push('remove');
      database.rows.clear();
      one.fs.files.clear();
    });
    gate.resolve();
    await removal;
    await syncing;
    // All of a push is before the removal, or there is none.
    expect(order.at(-1)).toBe('remove');
    expect(database.ofUser('u1')).toEqual([]);
    expect(await one.runSync()).toBe(false);
    expect(one.store.getState().access).toBe('removed');
    expect(one.sync.getStatus()).toBe('off');
    expect(database.ofUser('u1')).toEqual([]);
  });

  test('is removed only after what is being sent has arrived', async () => {
    const one = await device().open();
    one.write('private');
    const gate = deferred();
    one.connection.beforePush = () => gate.promise;
    const syncing = one.runSync();
    await vi.waitFor(() => expect(one.connection.pushes).toHaveLength(1));
    let removing = false;
    const removal = withNotebooksRemoved('h1', async () => {
      removing = true;
      database.rows.clear();
      one.fs.files.clear();
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(removing).toBe(false);
    gate.resolve();
    await removal;
    await syncing;
    expect(database.ofUser('u1')).toEqual([]);
  });

  test('saves while something is being sent, which can take long', async () => {
    const one = await device().open();
    one.write('a');
    const gate = deferred();
    one.connection.beforePush = () => gate.promise;
    const syncing = one.runSync();
    await vi.waitFor(() => expect(one.connection.pushes).toHaveLength(1));
    one.write('b');
    expect(await one.store.flush()).toBe(true);
    expect(one.saved().drafts).toHaveLength(1);
    gate.resolve();
    await syncing;
  });

  test('is sent whole under the hash of the new file', async () => {
    const one = await device().open();
    one.write('before');
    await one.runSync();
    one.fs.files.set('h2/notebooks.json', one.fs.files.get('h1/notebooks.json')!);
    markNotebooksMoved('h1', 'h2');
    one.write('after');
    expect(await one.runSync()).toBe(true);
    expect(one.connection.pulls.at(-1)).toMatchObject({ since: 0, book: 'h2' });
    const inNew = database.ofUser('u1').filter((row) => row['book_hash'] === 'h2');
    expect(inNew).toHaveLength(2);
    expect(one.saved('h2').records).toHaveLength(2);
  });
});

describe('when it syncs on its own', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  const settle = () => vi.advanceTimersByTimeAsync(20);
  const started = async () => {
    const one = await device().open();
    one.sync.start();
    await settle();
    return one;
  };

  test('is when the book is opened', async () => {
    const one = await started();
    expect(one.connection.pulls).toHaveLength(1);
    expect(one.sync.getStatus()).toBe('synced');
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(one.connection.pulls).toHaveLength(1);
  });

  test('is a while after a change, once for many, with the last of them', async () => {
    const one = await started();
    const item = textItem('1');
    let record = one.store.put(item, null)!;
    expect(one.sync.getStatus()).toBe('waiting');
    for (let i = 2; i <= 8; i++) {
      await vi.advanceTimersByTimeAsync(INTERVAL / 10);
      record = one.store.put({ ...item, text: `${i}` }, record)!;
    }
    expect(one.connection.pushes).toEqual([]);
    await vi.advanceTimersByTimeAsync(INTERVAL / 2);
    expect(serverTexts()).toEqual(['8']);
    expect(one.connection.pushes).toHaveLength(1);
    // What the sync itself saves starts no other one.
    await vi.advanceTimersByTimeAsync(10 * INTERVAL);
    expect(one.connection.pulls).toHaveLength(2);
  });

  test('is when the app comes back, or is online again', async () => {
    const one = await started();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(one.connection.pulls).toHaveLength(1);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(one.connection.pulls).toHaveLength(2);
    window.dispatchEvent(new Event('online'));
    await settle();
    expect(one.connection.pulls).toHaveLength(3);
  });

  test('is again a while after it failed, and not once it is stopped', async () => {
    const one = device();
    one.connection.beforePull = () => {
      throw new Error('offline');
    };
    await one.open();
    one.sync.start();
    await settle();
    expect(one.sync.getStatus()).toBe('failed');
    expect(one.connection.pulls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(NOTEBOOK_RETRY_MS);
    expect(one.connection.pulls).toHaveLength(2);
    one.sync.stop();
    one.connection.beforePull = () => {};
    await vi.advanceTimersByTimeAsync(3 * NOTEBOOK_RETRY_MS);
    window.dispatchEvent(new Event('online'));
    one.store.put(textItem('a'), null);
    await vi.advanceTimersByTimeAsync(3 * INTERVAL);
    expect(one.connection.pulls).toHaveLength(2);
  });

  test('is as soon after a change when the last one failed', async () => {
    const one = await started();
    one.connection.beforePull = () => {
      throw new Error('offline');
    };
    expect(await one.runSync()).toBe(false);
    one.connection.beforePull = () => {};
    const { length } = one.connection.pulls;
    one.write('a');
    await vi.advanceTimersByTimeAsync(INTERVAL + 20);
    expect(one.connection.pulls).toHaveLength(length + 1);
    expect(serverTexts()).toEqual(['a']);
  });

  test('is again at once when the book was replaced meanwhile', async () => {
    const one = await started();
    one.write('a');
    one.connection.beforePull = () => {
      if (one.store.getBookHash() === 'h1') markNotebooksMoved('h1', 'h2');
    };
    expect(await one.runSync()).toBe(true);
    expect(one.connection.pulls.map(({ book }) => book)).toEqual(['h1', 'h1', 'h2']);
    expect(database.ofUser('u1').map((row) => row['book_hash'])).toEqual(['h2']);
  });

  test('is when someone signs in or switches it on', async () => {
    const one = device();
    one.enabled = false;
    await one.open();
    one.sync.start();
    await settle();
    expect(one.connection.pulls).toEqual([]);
    one.enabled = true;
    one.sync.refresh();
    await settle();
    expect(one.connection.pulls).toHaveLength(1);
    one.sync.setAccount(null);
    await settle();
    expect(one.sync.getStatus()).toBe('off');
    one.sync.setAccount('u1');
    await settle();
    expect(one.connection.pulls).toHaveLength(2);
    // The same account again is no reason to.
    one.sync.setAccount('u1');
    await settle();
    expect(one.connection.pulls).toHaveLength(2);
  });

  test('is after someone stops typing, but not for what they type', async () => {
    const one = await started();
    const item = textItem('typ');
    one.store.setEditing(one.store.put(item, null));
    await vi.advanceTimersByTimeAsync(3 * INTERVAL);
    expect(one.connection.pulls).toHaveLength(2);
    expect(serverTexts()).toEqual([]);
    one.store.setEditing(null);
    await vi.advanceTimersByTimeAsync(INTERVAL + 20);
    expect(serverTexts()).toEqual(['typ']);
  });
});
