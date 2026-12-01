// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * CrossPoint readers sync highlights from the table section notebooks are
 * stored in. PostgREST does the filtering, so its stand-in here applies the
 * filters the routes really send instead of returning canned rows.
 */

const h = vi.hoisted(() => {
  const tables: Record<string, Record<string, unknown>[]> = {};
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
  const NOT_FILTERS = new Set(['select', 'order', 'offset', 'limit', 'columns', 'on_conflict']);

  const matches = (row: Record<string, unknown>, column: string, filter: string): boolean => {
    const value = row[column] ?? null;
    if (filter.startsWith('not.')) return !matches(row, column, filter.slice(4));
    if (filter === 'is.null') return value === null;
    if (filter.startsWith('eq.')) return String(value) === filter.slice(3);
    throw new Error(`unsupported filter ${column}=${filter}`);
  };

  return {
    tables,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input.toString());
      const rows = (tables[url.pathname.split('/').pop()!] ??= []);
      const found = rows.filter((row) =>
        [...url.searchParams].every(([column, filter]) =>
          NOT_FILTERS.has(column) ? true : matches(row, column, filter),
        ),
      );
      if (init?.method === 'PATCH') {
        const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
        for (const row of found) Object.assign(row, patch);
      } else if (init?.method === 'POST') {
        rows.push(...[JSON.parse(String(init.body))].flat());
      }
      return json(found);
    },
  };
});

vi.mock('@/utils/supabase', async () => {
  const { createClient } = await import('@supabase/supabase-js');
  return {
    createSupabaseAdminClient: () =>
      createClient('http://postgrest.test', 'service', {
        global: { fetch: h.fetch },
        auth: { persistSession: false, autoRefreshToken: false },
      }),
  };
});

import { createHash } from 'crypto';
import { GET, PUT } from '@/app/api/crosspoint/api/v1/clippings/[document]/route';

const USER = '11111111-2222-4333-8444-555555555555';
const BOOK = '0123456789abcdef0123456789abcdef';
const COPY = '32bb20d7452627491831bb64a8d0dd94';
const FILE_NAME = 'book.epub';
const md5 = (s: string) => createHash('md5').update(s).digest('hex');
const KEY_MD5 = md5('device-key');
const NAMED = md5(FILE_NAME);

const note = (fields: Record<string, unknown>) => ({
  user_id: USER,
  book_hash: BOOK,
  text: null,
  crosspoint: null,
  created_at: '2026-11-01T00:00:00.000Z',
  updated_at: '2026-11-01T00:00:00.000Z',
  deleted_at: null,
  ...fields,
});
const highlight = (fields: Record<string, unknown> = {}) =>
  note({
    id: 'hl-1',
    type: 'annotation',
    text: 'a highlight',
    crosspoint: { spine: 2, start_offset: 10, end_offset: 21 },
    ...fields,
  });
const item = (fields: Record<string, unknown> = {}) =>
  note({ id: 'nb-1', type: 'notebook-item', cfi: '', note: '{"v":1}', ...fields });
const deletedItem = (fields: Record<string, unknown> = {}) =>
  item({ id: 'nb-2', note: '', deleted_at: '2026-11-02T00:00:00.000Z', ...fields });

const call = (handler: typeof GET, document: string, init?: RequestInit) =>
  handler(
    new Request(`https://example.com/api/crosspoint/api/v1/clippings/${document}?cursor=0`, {
      ...init,
      headers: { 'x-auth-key': KEY_MD5, 'content-type': 'application/json' },
    }),
    { params: Promise.resolve({ document }) },
  );

const itemsIn = (rows: Record<string, unknown>[]) =>
  rows.filter((row) => row['type'] === 'notebook-item');

beforeEach(() => {
  h.tables['crosspoint_devices'] = [
    { user_id: USER, key_hash: createHash('sha256').update(KEY_MD5).digest('hex') },
  ];
  h.tables['crosspoint_documents'] = [];
  h.tables['books'] = [
    { user_id: USER, book_hash: BOOK, original_filename: FILE_NAME, deleted_at: null },
  ];
  h.tables['book_notes'] = [highlight(), item(), deletedItem()];
});

describe('a CrossPoint reader and section notebooks', () => {
  it('is sent the highlights, and no item or deleted item', async () => {
    const before = structuredClone(h.tables['book_notes']);
    const response = await call(GET, BOOK);
    expect(response.status).toBe(200);
    const { items } = (await response.json()) as { items: { id: string }[] };
    expect(items.map(({ id }) => id)).toEqual(['hl-1']);
    expect(h.tables['book_notes']).toEqual(before);
  });

  it('changes no item when it deletes a highlight', async () => {
    const before = structuredClone(itemsIn(h.tables['book_notes']!));
    const response = await call(PUT, BOOK, {
      method: 'PUT',
      body: JSON.stringify({ items: [{ id: 'hl-1', deleted: 1 }] }),
    });
    expect(response.status).toBe(200);
    const [deleted] = h.tables['book_notes']!;
    expect(deleted).toMatchObject({ id: 'hl-1', deleted_at: expect.any(String) });
    expect(itemsIn(h.tables['book_notes']!)).toEqual(before);
  });

  it('moves highlights, but no item, when its copy is linked to a book', async () => {
    const other = { book_hash: NAMED };
    h.tables['book_notes'] = [highlight(other), item(other), deletedItem(other)];
    const before = structuredClone(itemsIn(h.tables['book_notes']));
    const response = await call(GET, NAMED);
    expect(response.status).toBe(200);
    expect(h.tables['book_notes'][0]).toMatchObject({ id: 'hl-1', book_hash: BOOK });
    expect(itemsIn(h.tables['book_notes'])).toEqual(before);
  });

  it('reads nothing of an unlinked copy but its own highlights', async () => {
    h.tables['book_notes']!.push(item({ id: 'nb-3', book_hash: COPY }));
    const { items } = (await (await call(GET, COPY)).json()) as { items: unknown[] };
    expect(items).toEqual([]);
  });
});
