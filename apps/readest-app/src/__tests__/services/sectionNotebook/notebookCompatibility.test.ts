import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { NextRequest } from 'next/server';
import type { BookNote } from '@/types/book';
import type { DBBookNote } from '@/types/records';

/**
 * Section notebooks are stored as `book_notes` rows. Readest versions that
 * don't know them must neither show nor change them. These tests run a client
 * without notebooks (useNotesSync and the real book store) against the real
 * sync API; only PostgREST and the page are stand-ins.
 */

type Row = Record<string, unknown>;

const h = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const keyOf = (row: Record<string, unknown>) => `${row['book_hash']}|${row['id']}`;

  return {
    rows,
    // Stands in for PostgREST: filters by what the sync API asks for, and
    // writes every column named in `columns`, NULL where a row lacks it.
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const params = new URL(input.toString()).searchParams;
      if (init?.method === 'POST') {
        const columns = params.get('columns')!.replaceAll('"', '').split(',');
        const written = (JSON.parse(String(init.body)) as Record<string, unknown>[]).map((row) => {
          const key = keyOf(row);
          if (!params.get('on_conflict') && rows.has(key)) throw new Error(`duplicate key ${key}`);
          const merged = { ...rows.get(key) };
          for (const column of columns) merged[column] = row[column] ?? null;
          rows.set(key, merged);
          return merged;
        });
        return json(written);
      }
      const ids = params.get('id')?.match(/^in\.\((.*)\)$/)?.[1];
      const book = params.get('book_hash')?.replace(/^eq\./, '');
      const pairs = [
        ...(params.get('or') ?? '').matchAll(/book_hash\.eq\.([^,)]+),id\.eq\.([^,)]+)/g),
      ].map((m) => `${m[1]}|${m[2]}`);
      return json(
        [...rows.values()].filter((row) => {
          if (ids !== undefined) {
            return ids.replaceAll('"', '').split(',').includes(String(row['id']));
          }
          if (pairs.length) return pairs.includes(keyOf(row));
          return !book || row['book_hash'] === book;
        }),
      );
    },
    synced: { notes: null as unknown[] | null },
    pushes: [] as unknown[][],
    push: null as null | ((notes: unknown[]) => Promise<void>),
    addAnnotation: vi.fn(),
  };
});

vi.mock('@/utils/access', () => ({
  validateUserAndToken: async () => ({ user: { id: 'u1' }, token: 'test-token' }),
}));
vi.mock('@/utils/supabase', async () => {
  const { createClient } = await import('@supabase/supabase-js');
  return {
    supabase: {},
    createSupabaseClient: () =>
      createClient('http://postgrest.test', 'anon', {
        global: { fetch: h.fetch },
        auth: { persistSession: false, autoRefreshToken: false },
      }),
  };
});
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));
vi.mock('@/hooks/useSync', () => {
  const syncNotes = async (notes?: unknown[]) => {
    h.pushes.push(notes ?? []);
    if (notes?.length) await h.push?.(notes);
    return true;
  };
  return {
    useSync: () => ({
      syncedNotes: h.synced.notes,
      syncNotes,
      lastSyncedAtNotes: Date.UTC(2026, 10, 10),
      useSyncInited: true,
    }),
  };
});
vi.mock('@/store/readerStore', () => {
  const view = {
    renderer: { getContents: () => [{ doc: {}, index: 1 }], primaryIndex: 1 },
    addAnnotation: h.addAnnotation,
  };
  const state = { getView: () => view, getViewsById: () => [view] };
  return { useReaderStore: Object.assign(() => state, { getState: () => state }) };
});
vi.mock('@/utils/xcfi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/xcfi')>()),
  getXPointerFromCFI: async () => ({ pos0: '/body/p[1]/text().0', pos1: '/body/p[1]/text().5' }),
}));

import { GET, POST } from '@/pages/api/sync';
import { useNotesSync } from '@/app/reader/hooks/useNotesSync';
import { useBookDataStore } from '@/store/bookDataStore';
import { transformBookNoteFromDB } from '@/utils/transform';

const CFI = 'epubcfi(/6/4!/4/2,/1:0,/1:5)';
const OLD = Date.UTC(2026, 10, 1);
const NEWER = Date.UTC(2026, 10, 5);
const ITEM = 'nb-11111111-1111-4111-8111-111111111111';

const request = (url: string, init?: RequestInit) =>
  new Request(`https://example.com/api/sync${url}`, {
    ...init,
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
  }) as unknown as NextRequest;

const push = async (notes: unknown[]) => {
  const response = await POST(request('', { method: 'POST', body: JSON.stringify({ notes }) }));
  expect(response.status).toBe(200);
  return ((await response.json()) as { notes: Row[] }).notes;
};

const pull = async (book: string): Promise<BookNote[]> => {
  const response = await GET(request(`?since=0&type=notes&book=${book}&meta_hash=`));
  expect(response.status).toBe(200);
  const { notes } = (await response.json()) as { notes: DBBookNote[] };
  return notes.map(transformBookNoteFromDB);
};

/** A notebook item as it is pushed: no place in the book, and no meta hash. */
const item = (fields: Row = {}): Row => ({
  bookHash: 'h1',
  id: ITEM,
  type: 'notebook-item',
  cfi: '',
  note: '{"v":1,"text":"new"}',
  createdAt: OLD,
  updatedAt: 1,
  ...fields,
});

const tombstone = (at: number, fields: Row = {}): Row =>
  item({ note: '', updatedAt: at, deletedAt: at, ...fields });

const highlight = {
  id: 'n1',
  type: 'annotation',
  cfi: CFI,
  xpointer0: '/body/p[1]/text().0',
  text: 'hello',
  style: 'highlight',
  color: 'yellow',
  note: '',
  createdAt: Date.now(),
  updatedAt: Date.now(),
} as BookNote;

/** A highlight from another device: it arriving shows the pull was merged. */
const remoteHighlight = { ...highlight, id: 'n2', bookHash: 'h1', metaHash: 'm1' };

const openBook = (format: 'EPUB' | 'PDF', booknotes: BookNote[]) => {
  useBookDataStore.setState({
    booksData: {
      h1: {
        id: 'h1',
        book: { hash: 'h1', metaHash: 'm1', format },
        bookDoc: null,
        file: null,
        config: { updatedAt: OLD, location: CFI, booknotes },
        isFixedLayout: format === 'PDF',
      },
    },
  } as unknown as Parameters<typeof useBookDataStore.setState>[0]);
};

const localNotes = () => useBookDataStore.getState().getConfig('h1-key')!.booknotes!;
const serverRow = (book = 'h1') => h.rows.get(`${book}|${ITEM}`)!;

beforeEach(() => {
  h.rows.clear();
  h.pushes.length = 0;
  h.synced.notes = null;
  h.push = async (notes) => {
    await push(notes);
  };
  h.addAnnotation.mockClear();
});

afterEach(() => cleanup());

describe('a Readest client that has no notebooks', () => {
  test('would replace newer content with its stale copy if items had a cfi', async () => {
    h.rows.set(`h1|${ITEM}`, {
      user_id: 'u1',
      book_hash: 'h1',
      meta_hash: null,
      id: ITEM,
      type: 'notebook-item',
      cfi: CFI,
      note: 'newer',
      updated_at: new Date(NEWER).toISOString(),
      deleted_at: null,
    });
    const stale = item({ cfi: CFI, note: 'stale', updatedAt: OLD }) as unknown as BookNote;
    openBook('EPUB', [stale]);

    renderHook(() => useNotesSync('h1-key'));

    await waitFor(() => expect(serverRow()['note']).toBe('stale'));
    // KOReader would also import it as a highlight.
    expect(serverRow()['xpointer0']).toBe('/body/p[1]/text().0');
  });

  test.each(['EPUB', 'PDF'] as const)('ignores items without a cfi in a %s', async (format) => {
    await push([item()]);
    const before = { ...serverRow() };
    openBook(format, [highlight]);
    const { rerender } = renderHook(() => useNotesSync('h1-key'));
    await waitFor(() => expect(h.rows.has('h1|n1')).toBe(true));

    await push([remoteHighlight]);

    const pulled = await pull('h1');
    expect(pulled.map((note) => note.id).sort()).toEqual(['n1', 'n2', ITEM].sort());
    await act(async () => {
      h.synced.notes = pulled;
      rerender();
    });

    await waitFor(() => expect(localNotes().map((note) => note.id)).toContain('n2'));
    expect(
      localNotes()
        .map((note) => note.id)
        .sort(),
    ).toEqual(['n1', 'n2']);
    const drawn = h.addAnnotation.mock.calls.map(([note]) => note.id);
    expect(drawn).toContain('n2');
    expect(drawn).not.toContain(ITEM);
    expect(h.pushes.flat().map((note) => (note as BookNote).id)).not.toContain(ITEM);
    expect(serverRow()).toEqual(before);
  });

  test.each(['EPUB', 'PDF'] as const)('ignores a deleted item in a %s', async (format) => {
    await push([item()]);
    await push([tombstone(Date.now() + 1000)]);
    const before = { ...serverRow() };
    openBook(format, [highlight]);
    const { rerender } = renderHook(() => useNotesSync('h1-key'));
    await waitFor(() => expect(h.rows.has('h1|n1')).toBe(true));

    await push([remoteHighlight]);

    const pulled = await pull('h1');
    expect(pulled.find((note) => note.id === ITEM)?.deletedAt).toBeTruthy();
    await act(async () => {
      h.synced.notes = pulled;
      rerender();
    });

    await waitFor(() => expect(localNotes().map((note) => note.id)).toContain('n2'));
    expect(
      localNotes()
        .map((note) => note.id)
        .sort(),
    ).toEqual(['n1', 'n2']);
    expect(h.pushes.flat().map((note) => (note as BookNote).id)).not.toContain(ITEM);
    expect(serverRow()).toEqual(before);
  });
});

describe('the sync API of the installed server', () => {
  test('stores an item as sent and returns it', async () => {
    const note = JSON.stringify({ v: 1, text: 'Tensão "é" diferente\n\u0000 fim 😀' });
    await push([item({ note })]);
    const [pulled] = await pull('h1');
    expect(pulled).toMatchObject({ id: ITEM, type: 'notebook-item', cfi: '', note });
    expect(pulled!.xpointer0 ?? null).toBeNull();
    expect(pulled!.metaHash ?? null).toBeNull();
  });

  test('keeps one copy of an item pushed again, and answers with its id', async () => {
    await push([item()]);
    const before = { ...serverRow() };
    const answer = await push([item()]);
    expect(answer.map((row) => row['id'])).toEqual([ITEM]);
    expect(serverRow()).toEqual(before);
  });

  test('does not bring a deleted item back when its old copy is pushed', async () => {
    await push([item()]);
    const at = Date.now() + 1000;
    await push([tombstone(at)]);
    await push([item()]);
    expect(serverRow()).toMatchObject({ note: '', deleted_at: new Date(at).toISOString() });
  });

  test('takes a deletion from a device whose clock is behind', async () => {
    await push([item()]);
    await push([tombstone(OLD)]);
    expect(serverRow()).toMatchObject({ note: '', deleted_at: new Date(OLD).toISOString() });
  });

  test('stores the same item for a replaced book file', async () => {
    await push([item()]);
    await push([item({ bookHash: 'h2' })]);
    expect(serverRow('h2')).toMatchObject({ note: '{"v":1,"text":"new"}' });
    expect((await pull('h2')).map((note) => note.bookHash)).toEqual(['h2']);
  });
});
