import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createItemId, decodeRecord } from '@/services/sectionNotebook/codec';
import { parseNotebookFile } from '@/services/sectionNotebook/file';
import { withNotebooksRemoved } from '@/services/sectionNotebook/lifecycle';
import { getNotebookFilename } from '@/services/sectionNotebook/storage';
import { NotebookStore } from '@/services/sectionNotebook/store';
import { WebAppService } from '@/services/webAppService';

/**
 * The browser's own locks and storage, shared with a page of the same site in
 * another frame: a separate global, as another tab has.
 */
const HASH = 'notebook-tabs-test';
const LOCK = `readest-notebooks-${HASH}`;

const textItem = (text: string) => ({
  id: createItemId(),
  section: { key: 'toc:a', title: '1.2' },
  createdAt: 1000,
  kind: 'text' as const,
  text,
  x: 0,
  y: 0,
  width: 1,
  color: 'ink',
});

const fs = new WebAppService();
const savedTexts = async () => {
  if (!(await fs.exists(getNotebookFilename(HASH), 'Books'))) return null;
  const content = (await fs.readFile(getNotebookFilename(HASH), 'Books', 'text')) as string;
  return parseNotebookFile(content)!
    .drafts.flatMap((draft) => {
      const decoded = decodeRecord(draft);
      return decoded.status === 'ok' && decoded.item.kind === 'text' ? [decoded.item.text] : [];
    })
    .sort();
};

let frame: HTMLIFrameElement;

beforeEach(async () => {
  await fs.deleteDir(HASH, 'Books', true);
  localStorage.clear();
  frame = document.createElement('iframe');
  document.body.append(frame);
});
afterEach(async () => {
  frame.remove();
  await fs.deleteDir(HASH, 'Books', true);
});

describe('notebooks in two tabs of a browser', () => {
  test('wait for a page that holds the lock, and then save', async () => {
    const other = frame.contentWindow!.navigator;
    expect(other).not.toBe(navigator);
    const store = new NotebookStore(fs, HASH);
    await store.load();
    store.put(textItem('waiting'), null);

    let release = () => {};
    const held = new Promise<void>((taken) => {
      void other.locks.request(LOCK, async () => {
        taken();
        await new Promise<void>((done) => {
          release = done;
        });
      });
    });
    await held;
    const closed = store.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await savedTexts()).toBeNull();
    expect(store.getState().save).toBe('unsaved');
    release();
    expect(await closed).toBe(true);
    expect(await savedTexts()).toEqual(['waiting']);
  });

  test('go on when the page that held the lock is closed', async () => {
    const store = new NotebookStore(fs, HASH);
    await store.load();
    store.put(textItem('not stuck'), null);
    await new Promise<void>((taken) => {
      void frame.contentWindow!.navigator.locks.request(LOCK, () => {
        taken();
        return new Promise(() => {});
      });
    });
    const closed = store.close();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await savedTexts()).toBeNull();
    frame.remove();
    expect(await closed).toBe(true);
    expect(await savedTexts()).toEqual(['not stuck']);
  });

  test('keep what each of many saves at once', async () => {
    const stores = Array.from({ length: 5 }, () => new NotebookStore(new WebAppService(), HASH));
    await Promise.all(stores.map((store) => store.load()));
    stores.forEach((store, i) => {
      for (const n of [1, 2]) store.put(textItem(`tab ${i}, text ${n}`), null);
    });
    expect(await Promise.all(stores.map((store) => store.close()))).toEqual(Array(5).fill(true));
    expect(await savedTexts()).toHaveLength(10);
  });

  test('do not bring back what was deleted with all of the book', async () => {
    const store = new NotebookStore(fs, HASH);
    await store.load();
    store.put(textItem('saved'), null);
    await store.flush();
    expect(await savedTexts()).toEqual(['saved']);
    store.put(textItem('too late'), null);
    await withNotebooksRemoved(HASH, () => fs.deleteDir(HASH, 'Books', true));
    expect(await store.close()).toBe(false);
    expect(store.getState().access).toBe('removed');
    expect(await savedTexts()).toBeNull();
  });
});
