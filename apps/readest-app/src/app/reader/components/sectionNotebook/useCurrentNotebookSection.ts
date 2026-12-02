import { useMemo } from 'react';
import { resolveNotebookSection } from '@/services/sectionNotebook/section';
import type { NotebookSection } from '@/services/sectionNotebook/types';
import { useBookDataStore } from '@/store/bookDataStore';
import { useBookProgressValue } from '@/store/readerProgressStore';

/**
 * The notebook of the section being read, or null before the book shows a
 * page. A page turn within the section changes nothing.
 */
export const useCurrentNotebookSection = (bookKey: string): NotebookSection | null => {
  const place = useBookProgressValue(bookKey, ({ index, sectionHref }) =>
    JSON.stringify([index, sectionHref ?? '']),
  );
  const bookDoc = useBookDataStore((s) => s.getBookData(bookKey)?.bookDoc);
  const isFixedLayout = useBookDataStore((s) => !!s.getBookData(bookKey)?.isFixedLayout);
  return useMemo(() => {
    if (!place || !bookDoc) return null;
    const [index, href] = JSON.parse(place) as [number, string];
    return resolveNotebookSection(
      { toc: bookDoc.toc ?? [], sections: bookDoc.sections ?? [], isFixedLayout },
      { index, tocItem: href ? { href } : null },
    );
  }, [place, bookDoc, isFixedLayout]);
};
