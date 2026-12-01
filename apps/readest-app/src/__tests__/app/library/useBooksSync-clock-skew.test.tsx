// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { SyncData } from '@/libs/sync';
import type { Book } from '@/types/book';
import type { DBBook } from '@/types/records';
import type { SystemSettings } from '@/types/settings';
import { transformBookToDB } from '@/utils/transform';

/**
 * The pull cursor holds the server's time, but a book's changes hold the
 * device's. On a device whose clock runs ahead of the server's, a book it just
 * pushed still looks newer than the cursor. Each push replaces the library,
 * which starts the next sync, so the same book was pushed every few seconds.
 */

const USER = 'user-1';
const SKEW = 168;

const h = vi.hoisted(() => ({
  envConfig: {},
  translate: (text: string) => text,
  user: { id: 'user-1' },
  router: { push: () => {}, replace: () => {} },
  appService: {
    saveLibraryBooks: async () => {},
    generateCoverImageUrl: async () => 'blob:cover',
    downloadBookCovers: async () => {},
  },
  client: { pullChanges: vi.fn(), pushChanges: vi.fn() },
}));

vi.mock('next/navigation', () => ({ useRouter: () => h.router }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: h.user }) }));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: h.envConfig, appService: h.appService }),
}));
vi.mock('@/context/SyncContext', () => ({ useSyncContext: () => ({ syncClient: h.client }) }));
// Stable, as in the app: a new function on each render would restart the pull.
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => h.translate }));
vi.mock('@/services/sync/dataFlow/log', () => ({ recordFlow: vi.fn() }));
vi.mock('@/services/sync/syncCategories', () => ({ isSyncCategoryEnabled: () => true }));
vi.mock('@/services/sync/cloudSyncProvider', () => ({
  isReadestCloudEnabled: () => true,
  getActiveFileSyncBackends: () => [],
}));
vi.mock('@/services/sync/file/runLibrarySync', () => ({
  runFileLibrarySyncPass: async () => null,
}));
// Without the throttle, a repeated push shows up right away.
vi.mock('@/services/constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/constants')>()),
  SYNC_BOOKS_INTERVAL_SEC: 0,
}));

const { useBooksSync } = await import('@/app/library/hooks/useBooksSync');
const { useLibraryStore } = await import('@/store/libraryStore');
const { useSettingsStore } = await import('@/store/settingsStore');

const row = new Map<string, DBBook & { synced_at: string }>();
let now = 0;

const settle = async () => {
  await act(async () => {
    for (let i = 0; i < 40; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

const makeBook = (changes: Partial<Book> = {}): Book =>
  ({
    hash: 'abc123',
    format: 'PDF',
    title: 'Book',
    author: 'Author',
    createdAt: now,
    updatedAt: now,
    uploadedAt: now,
    downloadedAt: now,
    coverDownloadedAt: now,
    deletedAt: null,
    ...changes,
  }) as Book;

const pushes = () => h.client.pushChanges.mock.calls.map(([data]) => (data as SyncData).books!);

beforeEach(() => {
  now = Date.now();
  row.clear();
  h.user = { id: USER };
  h.client.pullChanges.mockReset().mockImplementation(async (since: number) => ({
    books: [...row.values()].filter((book) => new Date(book.synced_at).getTime() > since),
    configs: null,
    notes: null,
  }));
  // Like the server, it sets synced_at only when the book's change is newer.
  h.client.pushChanges.mockReset().mockImplementation(async ({ books }: SyncData) => {
    // Stops an endless loop, so the test fails on its count and not on time.
    if (h.client.pushChanges.mock.calls.length >= 10) await new Promise(() => {});
    for (const book of books ?? []) {
      const next = transformBookToDB(book, USER);
      const current = row.get(next.book_hash);
      if (current && new Date(current.updated_at!) >= new Date(next.updated_at!)) continue;
      const syncedAt = new Date(new Date(next.updated_at!).getTime() - SKEW).toISOString();
      row.set(next.book_hash, { ...next, synced_at: syncedAt });
    }
    return { books: [...row.values()], configs: null, notes: null };
  });
  useSettingsStore.setState({
    settings: { version: 1, lastSyncedAtBooks: now - 60_000 } as unknown as SystemSettings,
    saveSettings: vi.fn(async () => {}),
  });
  useLibraryStore.setState({ library: [], libraryLoaded: true, isSyncing: false });
});

afterEach(cleanup);

describe('useBooksSync on a device whose clock is ahead of the server', () => {
  it('pushes the same book once, not on every sync', async () => {
    renderHook(() => useBooksSync());
    await settle();
    act(() => useLibraryStore.getState().setLibrary([makeBook()]));
    await settle();

    expect(row.get('abc123')).toBeDefined();
    // The merge with the server's row can change the book once.
    expect(pushes().length).toBeGreaterThan(0);
    expect(pushes().length).toBeLessThanOrEqual(2);
  });

  it('still pushes a change made during a push', async () => {
    renderHook(() => useBooksSync());
    await settle();
    const answer = h.client.pushChanges.getMockImplementation()!;
    h.client.pushChanges.mockImplementationOnce(async (data: SyncData) => {
      const result = await answer(data);
      // The reader renames the book before the server's answer arrives.
      const [book] = useLibraryStore.getState().library;
      useLibraryStore.getState().setLibrary([{ ...book!, title: 'Renamed', updatedAt: now + 50 }]);
      return result;
    });
    act(() => useLibraryStore.getState().setLibrary([makeBook()]));
    await settle();

    expect(row.get('abc123')?.title).toBe('Renamed');
  });

  it('pushes again after a failed push', async () => {
    renderHook(() => useBooksSync());
    await settle();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.client.pushChanges.mockRejectedValueOnce(new Error('offline'));
    act(() => useLibraryStore.getState().setLibrary([makeBook()]));
    await settle();
    act(() => useLibraryStore.getState().setLibrary([...useLibraryStore.getState().library]));
    await settle();

    expect(row.get('abc123')?.title).toBe('Book');
    error.mockRestore();
  });

  it('pushes the book to another account', async () => {
    const { rerender } = renderHook(() => useBooksSync());
    await settle();
    act(() => useLibraryStore.getState().setLibrary([makeBook()]));
    await settle();
    const before = pushes().length;

    h.user = { id: 'user-2' };
    row.clear();
    rerender();
    act(() => useLibraryStore.getState().setLibrary([...useLibraryStore.getState().library]));
    await settle();

    expect(pushes().length).toBeGreaterThan(before);
  });
});
