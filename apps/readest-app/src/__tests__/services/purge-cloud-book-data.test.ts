// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { SyncClient } from '@/libs/sync';
import type { SystemSettings } from '@/types/settings';
import { purgeCloudBookData } from '@/services/purgeCloudBookData';
import { useSettingsStore } from '@/store/settingsStore';

const makeSyncClient = () =>
  ({
    pullChanges: vi.fn().mockResolvedValue({ configs: [], notes: [] }),
    pushChanges: vi.fn().mockResolvedValue({}),
  }) as unknown as SyncClient & {
    pullChanges: ReturnType<typeof vi.fn>;
    pushChanges: ReturnType<typeof vi.fn>;
  };

const setSettings = (settings: Partial<SystemSettings>) => {
  useSettingsStore.setState({ settings: settings as SystemSettings });
};

beforeEach(() => {
  setSettings({});
});

describe('purgeCloudBookData', () => {
  test('skips Readest server calls when Readest Cloud is explicitly disabled (#7826)', async () => {
    setSettings({ readestCloud: { enabled: false } } as Partial<SystemSettings>);
    const syncClient = makeSyncClient();
    syncClient.pullChanges.mockRejectedValue(new Error('Network unreachable'));

    await expect(purgeCloudBookData('book-1', syncClient)).resolves.toBeUndefined();
    expect(syncClient.pullChanges).not.toHaveBeenCalled();
    expect(syncClient.pushChanges).not.toHaveBeenCalled();
  });

  test('skips Readest server calls when only a third-party provider is enabled', async () => {
    setSettings({ webdav: { enabled: true } } as Partial<SystemSettings>);
    const syncClient = makeSyncClient();

    await purgeCloudBookData('book-1', syncClient);
    expect(syncClient.pullChanges).not.toHaveBeenCalled();
    expect(syncClient.pushChanges).not.toHaveBeenCalled();
  });

  test('purges configs and notes when Readest Cloud is enabled alongside a third-party provider (#5062)', async () => {
    setSettings({
      readestCloud: { enabled: true },
      webdav: { enabled: true },
    } as Partial<SystemSettings>);
    const syncClient = makeSyncClient();
    syncClient.pullChanges
      .mockResolvedValueOnce({ configs: [{ book_hash: 'book-1', meta_hash: 'm1' }] })
      .mockResolvedValueOnce({
        notes: [{ id: 'n1', book_hash: 'book-1', type: 'bookmark', deleted_at: null }],
      });

    await purgeCloudBookData('book-1', syncClient);

    expect(syncClient.pullChanges).toHaveBeenCalledTimes(2);
    expect(syncClient.pushChanges).toHaveBeenCalledTimes(1);
    const payload = syncClient.pushChanges.mock.calls[0]![0];
    expect(payload.configs).toHaveLength(1);
    expect(payload.configs[0]).toMatchObject({
      bookHash: 'book-1',
      metaHash: 'm1',
      location: null,
      progress: null,
    });
    expect(payload.notes).toHaveLength(1);
    expect(payload.notes[0].deletedAt).toBeTypeOf('number');
  });

  test('empties section notebooks, and leaves other books and deleted items alone', async () => {
    setSettings({ readestCloud: { enabled: true } } as Partial<SystemSettings>);
    const syncClient = makeSyncClient();
    const row = (id: string, fields: Record<string, unknown> = {}) => ({
      id,
      book_hash: 'book-1',
      type: 'notebook-item',
      cfi: '',
      note: '{"v":1,"text":"private"}',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z',
      deleted_at: null,
      ...fields,
    });
    syncClient.pullChanges.mockResolvedValueOnce({ configs: [] }).mockResolvedValueOnce({
      notes: [
        row('nb-1'),
        // One that another version of the app gave a meta hash.
        row('nb-2', { meta_hash: 'm1' }),
        row('nb-gone', { note: '', deleted_at: '2026-12-01T00:00:00.000Z' }),
        row('nb-other', { book_hash: 'book-2' }),
        row('n1', { type: 'annotation', cfi: 'epubcfi(/6/4)', note: 'a note', meta_hash: 'm1' }),
      ],
    });

    await purgeCloudBookData('book-1', syncClient);

    const { notes } = syncClient.pushChanges.mock.calls[0]![0];
    expect(notes.map((note: { id: string }) => note.id)).toEqual(['nb-1', 'nb-2', 'n1']);
    for (const note of notes.slice(0, 2)) {
      expect(note).toEqual({
        bookHash: 'book-1',
        id: note.id,
        type: 'notebook-item',
        cfi: '',
        note: '',
        createdAt: Date.UTC(2026, 11, 1),
        updatedAt: note.deletedAt,
        deletedAt: expect.any(Number),
      });
    }
    expect(notes[2]).toMatchObject({ note: 'a note', metaHash: 'm1' });
    expect(JSON.stringify(notes)).not.toContain('private');
  });

  test('fails fast when Readest Cloud is enabled and the server is unreachable', async () => {
    const syncClient = makeSyncClient();
    syncClient.pullChanges.mockRejectedValue(new Error('Failed to pull changes'));

    await expect(purgeCloudBookData('book-1', syncClient)).rejects.toThrow(
      'Failed to pull changes',
    );
  });

  test('does not push when the book has no cloud configs or active notes', async () => {
    const syncClient = makeSyncClient();

    await purgeCloudBookData('book-1', syncClient);
    expect(syncClient.pullChanges).toHaveBeenCalledTimes(2);
    expect(syncClient.pushChanges).not.toHaveBeenCalled();
  });
});
