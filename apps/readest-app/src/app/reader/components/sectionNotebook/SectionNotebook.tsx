import type React from 'react';
import { useMemo } from 'react';
import { getNotebookSession } from '@/services/sectionNotebook/session';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useThemeStore } from '@/store/themeStore';
import NotebookPanel from './NotebookPanel';
import { getNotebookBook, goToPassage } from './notebookQuotes';
import SectionNotebookButton from './SectionNotebookButton';
import { useCurrentNotebookSection } from './useCurrentNotebookSection';

/** The open notebook of a book, with the notebooks the reader opened for it. */
const SectionNotebook: React.FC<{ bookKey: string }> = ({ bookKey }) => {
  const bookHash = useBookDataStore((s) => s.getBookData(bookKey)?.book?.hash);
  const viewSettings = useReaderStore((s) => s.viewStates[bookKey]?.viewSettings);
  const themeCode = useThemeStore((s) => s.themeCode);
  const currentSection = useCurrentNotebookSection(bookKey);
  const isBwEink = !!viewSettings?.isEink && !viewSettings.isColorEink;
  const theme = useMemo(
    () => ({ bg: themeCode.bg, fg: themeCode.fg, isBwEink }),
    [themeCode.bg, themeCode.fg, isBwEink],
  );
  // Opened with the book by useNotebookSync, which is there before any notebook is.
  const session = bookHash ? getNotebookSession(bookHash) : undefined;
  if (!session) return null;
  return (
    <NotebookPanel
      bookKey={bookKey}
      session={session}
      currentSection={currentSection}
      theme={theme}
      goToPassage={async (cfi) => {
        const found = getNotebookBook(bookKey);
        return !!found && goToPassage(found.view, found.book.sections.length, cfi);
      }}
    />
  );
};

export default SectionNotebook;

/** The header's button for the notebook of the section being read. */
export const SectionNotebookHeaderButton: React.FC<{ bookKey: string }> = ({ bookKey }) => (
  <SectionNotebookButton bookKey={bookKey} currentSection={useCurrentNotebookSection(bookKey)} />
);
