import { describe, expect, test } from 'vitest';
import { TOCProgress } from 'foliate-js/progress.js';
import { CFI, type TOCItem } from '@/libs/document';
import type { FoliateView } from '@/types/view';
import {
  orderNotebookSections,
  resolveNotebookSection,
  resolvePassageSection,
  type NotebookBook,
} from '@/services/sectionNotebook/section';

const tocItem = (label: string, href: string, fields: Partial<TOCItem> = {}) =>
  ({ id: 0, label, href, ...fields }) as TOCItem;

/** One chapter file with two sections, read with the reader's own TOC lookup. */
const openEpub = async () => {
  const doc = new DOMParser().parseFromString(
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head><body>
      <p id="before">Before any section.</p>
      <h2 id="s1">1.1</h2><p id="p1">The parts of a motor.</p>
      <h2 id="s2">1.2</h2><p id="p2">How it starts to turn.</p><p id="p3">More current.</p>
    </body></html>`,
    'application/xhtml+xml',
  );
  const toc = [
    tocItem('1.1 Parts', 'ch1.xhtml#s1', { cfi: 'epubcfi(/6/4!/4/4[s1])' }),
    tocItem(' 1.2 Starting ', 'ch1.xhtml#s2', { cfi: 'epubcfi(/6/4!/4/8[s2])' }),
    // Listed twice, as under "Contents" and again under "Figures".
    tocItem('Figures', 'ch1.xhtml#s2', { cfi: 'epubcfi(/6/4!/4/8[s2])' }),
    tocItem('2.1 Control', 'ch2.xhtml', { cfi: 'epubcfi(/6/6)' }),
  ];
  const ids = ['intro.xhtml', 'ch1.xhtml', 'ch2.xhtml', 'ch2-more.xhtml'];
  const progress = new TOCProgress();
  await progress.init({
    toc,
    ids,
    splitHref: (href: string) => href.split('#'),
    getFragment: (document: Document, id: string) => document.getElementById(id),
  });

  const rangeOf = (id: string, start = 0, end = 4) => {
    const node = doc.getElementById(id)!.firstChild!;
    const range = doc.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return range;
  };
  const book: NotebookBook = {
    toc,
    sections: ids.map((_, i) => ({ cfi: CFI.fake.fromIndex(i) })),
    isFixedLayout: false,
  };
  const loaded = [{ doc, index: 1 }];
  const view = {
    renderer: { getContents: () => loaded },
    getProgressOf: (index: number, range: Range) => ({
      tocItem: progress.getProgress(index, range) as TOCItem | null,
    }),
    // As foliate-js resolves one.
    resolveCFI: (cfi: string) => {
      const parts = CFI.parse(cfi);
      const index = CFI.fake.toIndex((parts.parent ?? parts).shift());
      return { index, anchor: (document: Document) => CFI.toRange(document, parts) };
    },
  } as unknown as FoliateView;

  return {
    book,
    view,
    loaded,
    /** The notebook for a page on screen. */
    at: (index: number, range?: Range) =>
      resolveNotebookSection(book, {
        index,
        tocItem: progress.getProgress(index, range) as TOCItem | null,
      }),
    cfiOf: (id: string, start?: number, end?: number) =>
      CFI.joinIndir(CFI.fake.fromIndex(1), CFI.fromRange(rangeOf(id, start, end))),
    rangeOf,
  };
};

describe('the notebook of a reflowable book', () => {
  test('is one per section, also within one file', async () => {
    const { at, rangeOf } = await openEpub();
    expect(at(1, rangeOf('p1'))).toEqual({
      key: 'toc:ch1.xhtml#s1',
      title: '1.1 Parts',
      cfi: 'epubcfi(/6/4!/4/4[s1])',
    });
    expect(at(1, rangeOf('p2'))).toMatchObject({ key: 'toc:ch1.xhtml#s2', title: '1.2 Starting' });
  });

  test('is the same wherever in the section a page break falls', async () => {
    const { at, rangeOf } = await openEpub();
    const pages = [rangeOf('p2', 0, 3), rangeOf('p2', 8, 12), rangeOf('p3')];
    expect(pages.map((page) => at(1, page).key)).toEqual(Array(3).fill('toc:ch1.xhtml#s2'));
  });

  test('goes on through a file the contents do not list', async () => {
    const { at } = await openEpub();
    expect(at(2).key).toBe('toc:ch2.xhtml');
    expect(at(3).key).toBe('toc:ch2.xhtml');
  });

  test('is that part of the book before the first section', async () => {
    const { at, rangeOf } = await openEpub();
    expect(at(0)).toEqual({ key: 'sec:0', title: '', cfi: 'epubcfi(/6/2)' });
    expect(at(1, rangeOf('before')).key).toBe('sec:1');
  });

  test('is that part of the book when there are no contents to go by', () => {
    const book = { toc: [], sections: [{}, {}], isFixedLayout: false };
    expect(resolveNotebookSection(book, { index: 1 })).toEqual({
      key: 'sec:1',
      title: '',
      cfi: 'epubcfi(/6/4)',
    });
  });

  test('is that part of the book under an entry that leads nowhere', () => {
    const entry = tocItem('Part One', '');
    const book = { toc: [entry], sections: [{}], isFixedLayout: false };
    expect(resolveNotebookSection(book, { index: 0, tocItem: entry }).key).toBe('sec:0');
  });

  test('takes the title of the first entry for a place listed twice', async () => {
    const { book } = await openEpub();
    const section = resolveNotebookSection(book, { index: 1, tocItem: book.toc[2] });
    expect(section).toMatchObject({ key: 'toc:ch1.xhtml#s2', title: '1.2 Starting' });
  });

  test('is found for an entry inside another', () => {
    const inner = tocItem('1.1', 'a.xhtml#x');
    const book = {
      toc: [tocItem('Chapter 1', 'a.xhtml', { subitems: [inner] })],
      sections: [{}],
      isFixedLayout: false,
    };
    expect(resolveNotebookSection(book, { index: 0, tocItem: inner })).toEqual({
      key: 'toc:a.xhtml#x',
      title: '1.1',
    });
  });
});

describe('the notebook of a selected passage', () => {
  test('is that of the section the passage is in, not of the page', async () => {
    const { book, view, at, rangeOf, cfiOf } = await openEpub();
    // A page that shows the end of 1.1 and the start of 1.2.
    const page = rangeOf('p1');
    page.setEnd(rangeOf('p2').endContainer, 4);
    expect(at(1, page).key).toBe('toc:ch1.xhtml#s2');
    expect(resolvePassageSection(book, view, cfiOf('p1'))).toMatchObject({
      key: 'toc:ch1.xhtml#s1',
    });
    expect(resolvePassageSection(book, view, cfiOf('p2'))).toMatchObject({
      key: 'toc:ch1.xhtml#s2',
    });
    expect(resolvePassageSection(book, view, cfiOf('before'))).toMatchObject({ key: 'sec:1' });
  });

  test('is unknown while its part of the book is not open, or for a bad cfi', async () => {
    const { book, view, loaded, cfiOf } = await openEpub();
    const cfi = cfiOf('p1');
    expect(resolvePassageSection(book, view, cfi)?.key).toBe('toc:ch1.xhtml#s1');
    expect(resolvePassageSection(book, view, 'not a cfi')).toBeNull();
    loaded.length = 0;
    expect(resolvePassageSection(book, view, cfi)).toBeNull();
  });
});

describe('the notebook of a fixed-layout book', () => {
  const pdf = (toc: TOCItem[]): NotebookBook => ({
    toc,
    // A PDF has no cfi of its own for its pages, nor for its contents.
    sections: Array.from({ length: 20 }, () => ({})),
    isFixedLayout: true,
  });
  const entry = (label: string, page: number | undefined, subitems?: TOCItem[]) =>
    tocItem(label, `["${label}"]`, { index: page as number, subitems });
  const chapters = pdf([
    entry('1', 1),
    entry('2', 9, [entry('2.1', 9), entry('2.2', 14), entry('broken', undefined)]),
  ]);
  const keyAt = (book: NotebookBook, index: number, item?: TOCItem) =>
    resolveNotebookSection(book, { index, tocItem: item }).key;

  test('is the same on every page of a section, and the deepest one listed', () => {
    const keys = [9, 11, 13].map((page) => keyAt(chapters, page));
    expect(keys).toEqual(Array(3).fill('toc:["2.1"]'));
    expect(keyAt(chapters, 14)).toBe('toc:["2.2"]');
    expect(keyAt(chapters, 19)).toBe('toc:["2.2"]');
    expect(resolveNotebookSection(chapters, { index: 13 })).toEqual({
      key: 'toc:["2.1"]',
      title: '2.1',
      cfi: 'epubcfi(/6/20)',
    });
  });

  test('is the same for the page and for a passage on it', () => {
    // The reader's lookup names another entry of the page for each of them.
    const [, two] = chapters.toc;
    expect(keyAt(chapters, 9, two)).toBe('toc:["2.1"]');
    expect(keyAt(chapters, 9, two!.subitems![0])).toBe('toc:["2.1"]');
    const view = {
      renderer: { getContents: () => [] },
      resolveCFI: () => ({ index: 9, anchor: () => new Range() }),
      getProgressOf: () => ({ tocItem: two }),
    } as unknown as FoliateView;
    expect(resolvePassageSection(chapters, view, 'epubcfi(/6/20!/4)')?.key).toBe('toc:["2.1"]');
  });

  test('is that page before the first section', () => {
    expect(keyAt(chapters, 1)).toBe('toc:["1"]');
    expect(keyAt(chapters, 0, chapters.toc[0])).toBe('page:0');
  });

  test('is one per page without contents', () => {
    expect([2, 3].map((page) => keyAt(pdf([]), page))).toEqual(['page:2', 'page:3']);
    expect(resolveNotebookSection(pdf([]), { index: 2 })).toEqual({
      key: 'page:2',
      title: '',
      cfi: 'epubcfi(/6/6)',
    });
  });

  test('does not depend on the order of the contents', () => {
    const book = pdf([entry('2', 10), entry('1', 2)]);
    expect([5, 12].map((page) => keyAt(book, page))).toEqual(['toc:["1"]', 'toc:["2"]']);
  });

  test('is found from the cfi an EPUB gives its contents', () => {
    const book: NotebookBook = {
      toc: [
        tocItem('1', 'p1.xhtml', { cfi: 'epubcfi(/6/4)' }),
        tocItem('2', 'p4.xhtml', { cfi: 'epubcfi(/6/10)' }),
      ],
      sections: Array.from({ length: 6 }, (_, i) => ({ cfi: CFI.fake.fromIndex(i) })),
      isFixedLayout: true,
    };
    expect([0, 1, 3, 4, 5].map((page) => keyAt(book, page))).toEqual([
      'page:0',
      'toc:p1.xhtml',
      'toc:p1.xhtml',
      'toc:p4.xhtml',
      'toc:p4.xhtml',
    ]);
  });

  test('follows the reader where the contents say no page, as in a comic', () => {
    const book: NotebookBook = {
      toc: [tocItem('01.jpg', '01.jpg'), tocItem('02.jpg', '02.jpg')],
      sections: [{}, {}],
      isFixedLayout: true,
    };
    expect(keyAt(book, 1, book.toc[1])).toBe('toc:02.jpg');
  });
});

describe('the order of notebooks', () => {
  const saved = (key: string, title = '') => ({ key, title });
  const summary = (book: NotebookBook, keys: string[]) =>
    orderNotebookSections(
      book,
      keys.map((key) => saved(key, `saved ${key}`)),
    ).map(({ key, missing }) => (missing ? `${key} (missing)` : key));

  test('is that of the book, with the sections it no longer has last', async () => {
    const { book } = await openEpub();
    expect(
      summary(book, [
        'toc:gone.xhtml',
        'toc:ch2.xhtml',
        'toc:ch1.xhtml#s2',
        'sec:1',
        'sec:99',
        'toc:ch1.xhtml#s1',
        'sec:0',
      ]),
    ).toEqual([
      'sec:0',
      'sec:1',
      'toc:ch1.xhtml#s1',
      'toc:ch1.xhtml#s2',
      'toc:ch2.xhtml',
      'toc:gone.xhtml (missing)',
      'sec:99 (missing)',
    ]);
  });

  test('keeps the saved title of a section the book no longer has', async () => {
    const { book } = await openEpub();
    const [present, gone] = orderNotebookSections(book, [
      saved('toc:gone.xhtml', 'Old chapter'),
      saved('toc:ch1.xhtml#s1', 'Old title'),
    ]);
    expect(present).toMatchObject({ title: '1.1 Parts', missing: false });
    expect(gone).toEqual({ key: 'toc:gone.xhtml', title: 'Old chapter', missing: true });
  });

  test('puts pages and sections of a PDF together, by page', () => {
    const book: NotebookBook = {
      toc: [
        tocItem('2', '[2]', { index: 10, subitems: [tocItem('2.1', '[21]', { index: 10 })] }),
        tocItem('1', '[1]', { index: 2 }),
      ],
      sections: Array.from({ length: 12 }, () => ({})),
      isFixedLayout: true,
    };
    expect(
      summary(book, ['toc:[21]', 'page:11', 'toc:[2]', 'page:0', 'toc:[1]', 'page:12']),
    ).toEqual(['page:0', 'toc:[1]', 'toc:[2]', 'toc:[21]', 'page:11', 'page:12 (missing)']);
  });

  test('does not read other keys as places in the book', async () => {
    const { book } = await openEpub();
    expect(summary(book, ['sec:', 'sec:1x', 'other', 'page:0'])).toEqual([
      'sec: (missing)',
      'sec:1x (missing)',
      'other (missing)',
      'page:0 (missing)',
    ]);
  });
});
