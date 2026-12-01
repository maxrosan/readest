import type { NextRequest } from 'next/server';
import type { SyncData, SyncResult } from '@/libs/sync';
import type { NotebookSyncClient } from '@/services/sectionNotebook/sync';

/**
 * A stand-in for the database behind the real sync API. A test that uses it
 * mocks `@/utils/supabase` with `mockSupabase` and `@/utils/access` with
 * `mockAccess`.
 */
export type Row = Record<string, unknown>;

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const keyOf = (row: Row) => `${row['user_id']}|${row['book_hash']}|${row['id']}`;

class FakeDatabase {
  rows = new Map<string, Row>();
  /** Reads are answered in pages this long at most, as PostgREST's are. */
  maxRows = 1000;

  ofUser = (userId: string) => [...this.rows.values()].filter((row) => row['user_id'] === userId);

  fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const params = new URL(input.toString()).searchParams;
    if (init?.method === 'POST') return json(this.write(params, String(init.body)));

    const ids = params
      .get('id')
      ?.match(/^in\.\((.*)\)$/)?.[1]
      ?.replaceAll('"', '')
      .split(',');
    const eq = (column: string) => params.get(column)?.replace(/^eq\./, '');
    const or = params.get('or') ?? '';
    const keys = [
      ...or.matchAll(/user_id\.eq\.([^,)]+),book_hash\.eq\.([^,)]+),id\.eq\.([^,)]+)/g),
    ].map((m) => `${m[1]}|${m[2]}|${m[3]}`);
    const since = or.match(/updated_at\.gt\.([^,)]+),deleted_at\.gt\.\1/)?.[1];
    if (or && !keys.length && !since) throw new Error(`unsupported filter: ${or}`);
    const isAfter = (value: unknown) =>
      !!value && new Date(String(value)).getTime() > new Date(since!).getTime();

    const found = [...this.rows.values()].filter(
      (row) =>
        (!eq('user_id') || row['user_id'] === eq('user_id')) &&
        (!eq('book_hash') || row['book_hash'] === eq('book_hash')) &&
        (!ids || ids.includes(String(row['id']))) &&
        (!keys.length || keys.includes(keyOf(row))) &&
        (!since || isAfter(row['updated_at']) || isAfter(row['deleted_at'])),
    );
    found.sort((a, b) => (String(a['updated_at']) < String(b['updated_at']) ? 1 : -1));
    const offset = Number(params.get('offset') ?? 0);
    const limit = Math.min(Number(params.get('limit') ?? this.maxRows), this.maxRows);
    return json(found.slice(offset, offset + limit));
  };

  /** Writes every column named in `columns`, NULL where a row lacks it. */
  private write(params: URLSearchParams, body: string): Row[] {
    const columns = params.get('columns')!.replaceAll('"', '').split(',');
    return (JSON.parse(body) as Row[]).map((row) => {
      const key = keyOf(row);
      if (!params.get('on_conflict') && this.rows.has(key)) throw new Error(`duplicate ${key}`);
      const written = { ...this.rows.get(key) };
      for (const column of columns) written[column] = row[column] ?? null;
      this.rows.set(key, written);
      return written;
    });
  }
}

export const database = new FakeDatabase();

export const mockSupabase = async () => {
  const { createClient } = await import('@supabase/supabase-js');
  // One for every request: each listens to the page, and is never let go.
  const client = createClient('http://postgrest.test', 'anon', {
    global: { fetch: (input, init) => database.fetch(input as string, init) },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return { supabase: {}, createSupabaseClient: () => client };
};

/** The access token is the id of the user it belongs to. */
export const mockAccess = async () => ({
  getAccessToken: async () => 'unused',
  validateUserAndToken: async (header: string) => {
    const token = header?.replace('Bearer ', '');
    return { user: { id: token }, token };
  },
});

/** One device's connection to the sync API, which can fail before or after it. */
export class FakeConnection implements NotebookSyncClient {
  /** Who is signed in, as the app looks up the token for each request. */
  userId: string;
  pulls: { since: number; type?: string; book?: string; metaHash?: string }[] = [];
  pushes: SyncData[] = [];
  beforePull: () => Promise<void> | void = () => {};
  beforePush: (data: SyncData) => Promise<void> | void = () => {};
  afterPush: (result: SyncResult) => Promise<SyncResult> | SyncResult = (result) => result;

  constructor(userId: string) {
    this.userId = userId;
  }

  private request = (url: string, init?: RequestInit) =>
    new Request(`https://example.com/api/sync${url}`, {
      ...init,
      headers: { authorization: `Bearer ${this.userId}`, 'content-type': 'application/json' },
    }) as unknown as NextRequest;

  pullChanges: NotebookSyncClient['pullChanges'] = async (since, type, book, metaHash) => {
    this.pulls.push({ since, type, book, metaHash });
    await this.beforePull();
    const { GET } = await import('@/pages/api/sync');
    const query = `?since=${since}&type=${type ?? ''}&book=${book ?? ''}&meta_hash=${metaHash ?? ''}`;
    const response = await GET(this.request(query));
    if (!response.ok) throw new Error(`pull failed: ${response.status}`);
    return (await response.json()) as SyncResult;
  };

  pushChanges: NotebookSyncClient['pushChanges'] = async (data) => {
    this.pushes.push(data);
    await this.beforePush(data);
    const { POST } = await import('@/pages/api/sync');
    const response = await POST(this.request('', { method: 'POST', body: JSON.stringify(data) }));
    if (!response.ok) throw new Error(`push failed: ${response.status}`);
    return this.afterPush((await response.json()) as SyncResult);
  };

  pushedIds = () => this.pushes.flatMap(({ notes }) => (notes ?? []).map(({ id }) => id));
}
