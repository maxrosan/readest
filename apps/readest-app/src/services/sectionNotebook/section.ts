import { CFI, type TOCItem } from '@/libs/document';
import { collectAllTocItems } from '@/services/nav/grouping';
import type { FoliateView } from '@/types/view';
import { getIndexFromCfi } from '@/utils/cfi';
import type { NotebookSection } from './types';

/**
 * Which notebook a place in the book has:
 *
 * - `toc:<href>`: the table of contents entry it is under;
 * - `page:<index>`: with no such entry, its page in a fixed-layout book;
 * - `sec:<index>`: with no such entry, its part of the file in other books.
 *
 * None of them depends on the font size or the page breaks on screen.
 */
export interface NotebookBook {
  toc: TOCItem[];
  sections: { cfi?: string }[];
  isFixedLayout: boolean;
}

/** The entries that lead somewhere, in reading order; the first of each place. */
const listEntries = (toc: TOCItem[]): TOCItem[] => {
  const byHref = new Map<string, TOCItem>();
  for (const item of collectAllTocItems(toc)) {
    if (item.href && !byHref.has(item.href)) byHref.set(item.href, item);
  }
  return [...byHref.values()];
};

/** The section index an entry starts at: PDFs give it, EPUBs have a cfi. */
const startOf = (item: TOCItem): number | null => {
  // A PDF entry whose page can't be found has no index, despite its type.
  const index: number | undefined = item.index;
  return index ?? (item.cfi ? getIndexFromCfi(item.cfi) : null);
};

const cfiOfSection = (book: NotebookBook, index: number): string =>
  book.sections[index]?.cfi ?? CFI.fake.fromIndex(index);

/**
 * The last entry to start on or before a page. The reader's own lookup can
 * name different entries of one page for the page and for a passage on it, so
 * it is used only for books whose contents say no page at all.
 */
const findPageEntry = (
  entries: TOCItem[],
  page: number,
  tocItem: Pick<TOCItem, 'href'> | null | undefined,
): Pick<TOCItem, 'href'> | null | undefined => {
  let found: TOCItem | null = null;
  let foundStart = -1;
  let hasStarts = false;
  for (const entry of entries) {
    const start = startOf(entry);
    if (start === null) continue;
    hasStarts = true;
    if (start <= page && start >= foundStart) {
      found = entry;
      foundStart = start;
    }
  }
  return hasStarts ? found : tocItem;
};

/**
 * The notebook for a place: its section index, and the contents entry the
 * reader's own lookup gives for it (a book's progress, or `getProgressOf`).
 */
export const resolveNotebookSection = (
  book: NotebookBook,
  { index, tocItem }: { index: number; tocItem?: Pick<TOCItem, 'href'> | null },
): NotebookSection => {
  const entries = listEntries(book.toc);
  const match = book.isFixedLayout ? findPageEntry(entries, index, tocItem) : tocItem;
  const entry = match && entries.find(({ href }) => href === match.href);
  if (!entry) {
    const key = `${book.isFixedLayout ? 'page' : 'sec'}:${index}`;
    return { key, title: '', cfi: cfiOfSection(book, index) };
  }
  const start = startOf(entry);
  const cfi = entry.cfi ?? (start === null ? undefined : cfiOfSection(book, start));
  return { key: `toc:${entry.href}`, title: entry.label.trim(), ...(cfi ? { cfi } : {}) };
};

/**
 * The notebook for a passage, from its own place rather than the page's, or
 * null if it can't be found or its part of the book isn't open.
 */
export const resolvePassageSection = (
  book: NotebookBook,
  view: Pick<FoliateView, 'resolveCFI' | 'getProgressOf' | 'renderer'>,
  cfi: string,
): NotebookSection | null => {
  try {
    const { index, anchor } = view.resolveCFI(cfi);
    // A fixed-layout page is enough, unless its contents say no page.
    const doc = view.renderer.getContents().find((content) => content.index === index)?.doc;
    if (!doc && !book.isFixedLayout) return null;
    const tocItem = doc ? view.getProgressOf(index, anchor(doc)).tocItem : null;
    return resolveNotebookSection(book, { index, tocItem });
  } catch {
    return null;
  }
};

/**
 * Notebooks in the order of the book, under its current titles. Those of
 * sections it no longer has come last, under the titles they were saved with.
 */
export const orderNotebookSections = (
  book: NotebookBook,
  notebooks: NotebookSection[],
): (NotebookSection & { missing: boolean })[] => {
  const places = new Map<string, { start: number; order: number; title: string }>();
  let lastStart = 0;
  listEntries(book.toc).forEach((entry, order) => {
    // An entry with no known start stays after the one before it.
    const start = startOf(entry) ?? lastStart;
    lastStart = start;
    places.set(`toc:${entry.href}`, { start, order, title: entry.label.trim() });
  });
  const unlisted = book.isFixedLayout ? /^page:(\d+)$/ : /^sec:(\d+)$/;

  return notebooks
    .map((notebook) => {
      const listed = places.get(notebook.key);
      if (listed) return { ...notebook, ...listed, missing: false };
      const start = Number(unlisted.exec(notebook.key)?.[1] ?? Infinity);
      // What isn't listed comes before the entries that start in the same place.
      return { ...notebook, start, order: -1, missing: start >= book.sections.length };
    })
    .sort(
      (a, b) =>
        Number(a.missing) - Number(b.missing) ||
        (a.missing ? 0 : a.start - b.start || a.order - b.order),
    )
    .map(({ start: _start, order: _order, ...notebook }) => notebook);
};
