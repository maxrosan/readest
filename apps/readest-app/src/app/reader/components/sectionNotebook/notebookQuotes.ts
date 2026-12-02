import { resolvePassageSection, type NotebookBook } from '@/services/sectionNotebook/section';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import type { FoliateView } from '@/types/view';

type PassageView = Pick<FoliateView, 'resolveCFI' | 'getProgressOf' | 'renderer'>;

/**
 * `added`: the notebook of the passage's section opens and adds it at its end.
 * `unknown`: its section can't be found. `no-room`: no notebook fits.
 */
export type AddPassageResult = 'added' | 'unknown' | 'no-room';

/** Adds a passage of the book to the notebook of the section it is in. */
export const addPassageToNotebook = (
  bookKey: string,
  book: NotebookBook,
  view: PassageView,
  passage: { text: string; cfi: string },
): AddPassageResult => {
  const text = passage.text.trim();
  const section = text ? resolvePassageSection(book, view, passage.cfi) : null;
  if (!section) return 'unknown';
  const isOpen = useSectionNotebookStore
    .getState()
    .openNotebook(bookKey, section, { kind: 'quote', text, target: passage.cfi });
  return isOpen ? 'added' : 'no-room';
};

/** Shows a passage of the book; false if its place is no longer in it. */
export const goToPassage = async (
  view: Pick<FoliateView, 'resolveCFI' | 'goTo'>,
  sectionCount: number,
  cfi: string,
): Promise<boolean> => {
  try {
    const { index } = view.resolveCFI(cfi);
    if (!Number.isInteger(index) || index < 0 || index >= sectionCount) return false;
    await view.goTo(cfi);
    return true;
  } catch {
    return false;
  }
};

/** The book of `bookKey` as notebooks know it, and its view. */
export const getNotebookBook = (
  bookKey: string,
): { book: NotebookBook; view: FoliateView } | null => {
  const data = useBookDataStore.getState().getBookData(bookKey);
  const view = useReaderStore.getState().getView(bookKey);
  if (!data?.bookDoc || !view) return null;
  return {
    book: {
      toc: data.bookDoc.toc ?? [],
      sections: data.bookDoc.sections ?? [],
      isFixedLayout: !!data.isFixedLayout,
    },
    view,
  };
};
