import { useEffect, useRef } from 'react';
import { useAuth } from '@/context/AuthContext';
import { useEnv } from '@/context/EnvContext';
import { useSyncContext } from '@/context/SyncContext';
import { getReplacedBooks } from '@/services/bookService';
import { openNotebooks, type NotebookSession } from '@/services/sectionNotebook/session';
import { isSyncCategoryEnabled } from '@/services/sync/syncCategories';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';
import { useSettingsStore } from '@/store/settingsStore';

const isEnabled = () => isSyncCategoryEnabled('note');

/**
 * Opens the section notebooks of a book, and syncs them while it is open:
 * also where there is no room to show them.
 */
export const useNotebookSync = (bookKey: string): void => {
  const { user } = useAuth();
  const { appService } = useEnv();
  const { syncClient } = useSyncContext();
  const bookHash = useBookDataStore((s) => s.getBookData(bookKey)?.book?.hash);
  const enabled = useSettingsStore(isEnabled);
  const userId = user?.id ?? null;
  const userIdRef = useRef(userId);
  userIdRef.current = userId;
  const sessionRef = useRef<NotebookSession | null>(null);

  useEffect(() => {
    if (!appService || !bookHash) return;
    const { library, getBookByHash } = useLibraryStore.getState();
    const book = getBookByHash(bookHash) ?? library.find(({ hash }) => hash === bookHash);
    const { session, release } = openNotebooks(appService, bookHash, {
      replaced: book ? getReplacedBooks(book, library).map(({ hash }) => hash) : [],
      client: syncClient,
      isEnabled,
      userId: userIdRef.current,
    });
    sessionRef.current = session;
    return () => {
      sessionRef.current = null;
      release();
    };
  }, [appService, bookHash, syncClient]);

  useEffect(() => {
    sessionRef.current?.sync.setAccount(userId);
  }, [userId]);

  useEffect(() => {
    sessionRef.current?.sync.refresh();
  }, [enabled]);
};
