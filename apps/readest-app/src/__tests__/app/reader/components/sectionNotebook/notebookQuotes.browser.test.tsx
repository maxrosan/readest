import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import NotebookPanel from '@/app/reader/components/sectionNotebook/NotebookPanel';
import {
  addPassageToNotebook,
  goToPassage,
} from '@/app/reader/components/sectionNotebook/notebookQuotes';
import type { NotebookTheme } from '@/app/reader/components/sectionNotebook/notebookView';
import type { TOCItem } from '@/libs/document';
import { MAX_TEXT_BYTES } from '@/services/sectionNotebook/limits';
import { readNotebooks } from '@/services/sectionNotebook/merge';
import type { NotebookBook } from '@/services/sectionNotebook/section';
import type { NotebookSession } from '@/services/sectionNotebook/session';
import { NotebookStore } from '@/services/sectionNotebook/store';
import type { NotebookSync } from '@/services/sectionNotebook/sync';
import type { NotebookSection } from '@/services/sectionNotebook/types';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import type { FoliateView } from '@/types/view';
import {
  ALL_ANNOTATION_TOOL_TYPES,
  DEFAULT_ANNOTATION_TOOLBAR_ITEMS,
} from '@/utils/annotationToolbar';
import { annotationToolButtons } from '@/app/reader/components/annotator/AnnotationTools';
import { NotebookMarkLayer } from '@/app/reader/components/sectionNotebook/NotebookMarks';
import { NotebookDocument } from '@/services/sectionNotebook/document';
import { Overlayer } from 'foliate-js/overlayer.js';
import { FakeFs } from '../../../../services/sectionNotebook/helpers';

await import('@/styles/globals.css');

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, options?: Record<string, string>) =>
    key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => options?.[name] ?? ''),
}));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (size: number) => size }));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService: null }) }));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: { globalViewSettings: { isEink: false, isColorEink: false } },
  }),
}));

const S11: NotebookSection = { key: 'toc:ch1.xhtml#s1', title: '1.1' };
const S12: NotebookSection = { key: 'toc:ch1.xhtml#s2', title: '1.2' };
const LIGHT: NotebookTheme = { bg: '#ffffff', fg: '#171717', isBwEink: false };
const CFI_11 = 'epubcfi(/6/4!/4/6/1:0)';
const CFI_12 = 'epubcfi(/6/4!/4/10/1:0)';

const tocItem = (label: string, href: string, fields: Partial<TOCItem> = {}) =>
  ({ id: 0, label, href, ...fields }) as TOCItem;

/** One chapter file with 1.1 and 1.2 in it; a passage's section comes from its own place. */
const epub: NotebookBook = {
  toc: [
    tocItem('1.1', 'ch1.xhtml#s1', { cfi: 'epubcfi(/6/4!/4/4)' }),
    tocItem('1.2', 'ch1.xhtml#s2', { cfi: 'epubcfi(/6/4!/4/8)' }),
  ],
  sections: [{ cfi: 'epubcfi(/6/2)' }, { cfi: 'epubcfi(/6/4)' }, { cfi: 'epubcfi(/6/6)' }],
  isFixedLayout: false,
};
const epubView = {
  resolveCFI: (cfi: string) => {
    if (!cfi.startsWith('epubcfi(/6/4')) throw new Error('not in the book');
    return { index: 1, anchor: () => cfi };
  },
  getProgressOf: (_index: number, anchor: unknown) => ({
    tocItem: { href: anchor === CFI_11 ? 'ch1.xhtml#s1' : 'ch1.xhtml#s2' },
  }),
  renderer: { getContents: () => [{ index: 1, doc: document }] },
} as unknown as FoliateView;

/** A PDF: pages, a contents with page numbers, and no document for a page. */
const pdf: NotebookBook = {
  toc: [tocItem('One', '["One"]', { index: 1 }), tocItem('Two', '["Two"]', { index: 9 })],
  sections: Array.from({ length: 20 }, () => ({})),
  isFixedLayout: true,
};
const pdfView = {
  resolveCFI: () => ({ index: 11, anchor: () => null }),
  getProgressOf: () => ({ tocItem: null }),
  renderer: { getContents: () => [] },
} as unknown as FoliateView;

class FakeSync {
  sync = vi.fn(async () => true);
  getStatus = () => 'synced' as const;
  subscribe = () => () => {};
}

let fs: FakeFs;
let store: NotebookStore;
let session: NotebookSession;

beforeEach(async () => {
  await page.viewport(1200, 900);
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  fs = new FakeFs();
  store = new NotebookStore(fs, 'h1');
  await store.load();
  session = { store, sync: new FakeSync() as unknown as NotebookSync };
  useSectionNotebookStore.setState({ sizes: { a: { width: 1000, height: 800 } }, panels: {} });
});

afterEach(async () => {
  cleanup();
  await store.close();
});

const panels = () => useSectionNotebookStore.getState().panels;
const quotesOf = (key: string) =>
  readNotebooks(store.getState().records).notebooks.get(key)?.quotes ?? [];

const Reader = ({ goTo }: { goTo?: (cfi: string) => Promise<boolean> }) => {
  const panel = useSectionNotebookStore((s) => s.panels['a']);
  if (!panel) return null;
  return (
    <div style={{ width: 1000, height: 424 }}>
      <NotebookPanel
        bookKey='a'
        session={session}
        currentSection={S12}
        theme={LIGHT}
        goToPassage={goTo}
      />
    </div>
  );
};

const add = (text: string, cfi: string, book = epub, view = epubView) => {
  let result: ReturnType<typeof addPassageToNotebook> | undefined;
  act(() => {
    result = addPassageToNotebook('a', book, view, { text, cfi });
  });
  return result;
};

describe('adding a passage of the book', () => {
  it('opens the notebook of the section the passage is in, not the one of the page', () => {
    expect(add('The parts of a motor.', CFI_11)).toBe('added');
    expect(panels()['a']?.section.key).toBe(S11.key);
    expect(panels()['a']?.request).toMatchObject({
      kind: 'quote',
      text: 'The parts of a motor.',
      target: CFI_11,
    });
    expect(add('How it starts to turn.', CFI_12)).toBe('added');
    expect(panels()['a']?.section.key).toBe(S12.key);
  });

  it('finds the section of a passage of a PDF from its page', () => {
    expect(add('On page twelve', 'epubcfi(/6/24!/0)', pdf, pdfView)).toBe('added');
    expect(panels()['a']?.section.key).toBe('toc:["Two"]');
  });

  it('opens nothing for a passage whose place is unknown, or with no room', () => {
    expect(add('Lost', 'epubcfi(/6/99!/4)')).toBe('unknown');
    expect(add('   ', CFI_11)).toBe('unknown');
    expect(panels()['a']).toBeUndefined();
    useSectionNotebookStore.setState({ sizes: { a: { width: 400, height: 800 } } });
    expect(add('Narrow', CFI_11)).toBe('no-room');
    expect(panels()['a']).toBeUndefined();
  });

  it('adds it at the end of that notebook, with its text and its place, once', async () => {
    render(<Reader />);
    add('First passage', CFI_12);
    await expect.poll(() => quotesOf(S12.key).length).toBe(1);
    add('Second passage', CFI_12);
    await expect.poll(() => quotesOf(S12.key).length).toBe(2);
    const [first, second] = quotesOf(S12.key);
    expect(first).toMatchObject({ text: 'First passage', target: CFI_12 });
    expect(second).toMatchObject({ text: 'Second passage', target: CFI_12 });
    expect(second!.y).toBeGreaterThan(first!.y);
    expect(panels()['a']?.request).toBeUndefined();
    expect(screen.getByText('Second passage')).toBeDefined();
    // Undone like anything else written in it.
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.queryByText('Second passage')).toBeNull();
  });

  it('adds it to the notebook it belongs to when another one is open', async () => {
    render(<Reader />);
    act(() => useSectionNotebookStore.getState().openNotebook('a', S12));
    await screen.findByRole('region', { name: 'Notebook' });
    add('From 1.1', CFI_11);
    await expect.poll(() => quotesOf(S11.key).length).toBe(1);
    expect(quotesOf(S12.key)).toHaveLength(0);
    expect(screen.getByRole('heading', { name: '1.1' })).toBeDefined();
  });

  it('refuses a passage too long to save whole, and says so', async () => {
    render(<Reader />);
    add('x'.repeat(MAX_TEXT_BYTES + 1), CFI_12);
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.getByRole('alert').textContent).toContain('too long');
    expect(quotesOf(S12.key)).toHaveLength(0);
    expect(panels()['a']?.request).toBeUndefined();
  });

  it('adds nothing where the notebooks can only be read', async () => {
    vi.spyOn(store, 'getState').mockReturnValue({ access: 'readonly', save: 'saved', records: [] });
    render(<Reader />);
    add('Not here', CFI_12);
    await expect.poll(() => panels()['a']?.request).toBeUndefined();
    expect(screen.queryByText('Not here')).toBeNull();
  });
});

describe('the link of a passage', () => {
  const showQuote = async (goTo: (cfi: string) => Promise<boolean>) => {
    render(<Reader goTo={goTo} />);
    add('A linked passage', CFI_12);
    await screen.findByText('A linked passage');
    return screen.getByRole('button', { name: 'Go to the passage in the book' });
  };

  it('shows the passage in the book from the keyboard, with the book beside the notebook', async () => {
    const goTo = vi.fn(async () => true);
    const link = await showQuote(goTo);
    act(() => useSectionNotebookStore.getState().setNotebookMode('a', 'full'));
    link.focus();
    expect(document.activeElement).toBe(link);
    // A button: Enter and Space click it.
    fireEvent.click(link);
    await expect.poll(() => goTo.mock.calls.length).toBe(1);
    expect(goTo).toHaveBeenCalledWith(CFI_12);
    expect(panels()['a']?.mode).toBe('split');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('is never taken as writing with the pen', async () => {
    const link = await showQuote(async () => true);
    expect(screen.getByRole('button', { name: 'Pen' }).getAttribute('aria-pressed')).toBe('true');
    const box = link.getBoundingClientRect();
    const at = { clientX: box.left + 4, clientY: box.top + 4, pointerId: 1, pointerType: 'pen' };
    fireEvent.pointerDown(link, { ...at, buttons: 1 });
    fireEvent.pointerMove(link, { ...at, clientX: at.clientX + 30, buttons: 1 });
    fireEvent.pointerUp(link, at);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(readNotebooks(store.getState().records).notebooks.get(S12.key)?.strokes).toEqual([]);
  });

  it('keeps the text and says so when the place is no longer in the book', async () => {
    const link = await showQuote(async () => false);
    fireEvent.click(link);
    expect(await screen.findByRole('alert')).toBeDefined();
    expect(screen.getByRole('alert').textContent).toContain("wasn't found");
    expect(screen.getByText('A linked passage')).toBeDefined();
    expect(quotesOf(S12.key)).toHaveLength(1);
  });
});

describe('going to a passage', () => {
  const view = (index: number | (() => number)) => {
    const goTo = vi.fn();
    const resolveCFI = () => ({
      index: typeof index === 'function' ? index() : index,
      anchor: () => null,
    });
    return { view: { resolveCFI, goTo } as unknown as FoliateView, goTo };
  };

  it('goes to a place the book has', async () => {
    const { view: shown, goTo } = view(2);
    expect(await goToPassage(shown, 3, CFI_12)).toBe(true);
    expect(goTo).toHaveBeenCalledWith(CFI_12);
  });

  it('is false for a part the book no longer has, or a cfi it cannot read', async () => {
    const { view: gone, goTo } = view(7);
    expect(await goToPassage(gone, 3, CFI_12)).toBe(false);
    const { view: broken } = view(() => {
      throw new Error('bad cfi');
    });
    expect(await goToPassage(broken, 3, 'nonsense')).toBe(false);
    expect(goTo).not.toHaveBeenCalled();
  });
});

describe('the selection toolbar', () => {
  it('offers Add to Notebook after the tools it had, which stay as they were', () => {
    expect(ALL_ANNOTATION_TOOL_TYPES.at(-1)).toBe('notebook');
    expect(DEFAULT_ANNOTATION_TOOLBAR_ITEMS).toEqual([
      'copy',
      'highlight',
      'annotate',
      'search',
      'dictionary',
      'translate',
      'tts',
      'proofread',
      'notebook',
    ]);
    const button = annotationToolButtons.find(({ type }) => type === 'notebook');
    expect(button?.label).toBe('Add to Notebook');
    expect(button?.quickAction).toBeFalsy();
  });
});

describe('the marks of linked passages', () => {
  const MARK_A = 'epubcfi(/6/4!/4/2/1:0)';
  const MARK_B = 'epubcfi(/6/4!/4/4/1:0)';
  const ids: Record<string, string> = { [MARK_A]: 'p1', [MARK_B]: 'p2' };

  /** A page in a frame, with the reader's own overlays on it. */
  const openPage = () => {
    const frame = document.createElement('iframe');
    Object.assign(frame.style, {
      position: 'absolute',
      left: '100px',
      top: '50px',
      width: '600px',
      height: '400px',
      border: '0',
    });
    document.body.append(frame);
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(
      '<body style="margin:40px;font-size:16px;position:relative">' +
        '<p id="p1">The parts of a motor.</p><p id="p2">How it starts to turn.</p></body>',
    );
    doc.close();
    const overlayer = new Overlayer(doc);
    doc.body.append(overlayer.element);
    const rangeOf = (d: Document, id: string) => {
      const range = d.createRange();
      range.selectNodeContents(d.getElementById(id)!);
      return range;
    };
    const view = Object.assign(new EventTarget(), {
      resolveCFI: (cfi: string) => {
        const id = ids[cfi];
        if (!id) throw new Error('not here');
        return { index: 0, anchor: (d: Document) => rangeOf(d, id) };
      },
      renderer: { getContents: () => [{ index: 0, doc, overlayer }] },
    }) as unknown as FoliateView;
    return { frame, doc, overlayer, view, rangeOf };
  };

  let frame: HTMLIFrameElement | null = null;
  let clock = 1_000_000;
  afterEach(() => frame?.remove());

  const addQuotes = (section: NotebookSection, ...quotes: [string, string][]) => {
    const doc = new NotebookDocument(store, section);
    for (const [text, target] of quotes) {
      // Each one added later than the one before.
      vi.spyOn(Date, 'now').mockReturnValue(++clock);
      doc.addQuote({ text, target, x: 0.05, y: 0.1, width: 0.9 });
      vi.mocked(Date.now).mockRestore();
    }
    return doc;
  };

  const showMarks = (isBwEink = false) => {
    const page = openPage();
    frame = page.frame;
    render(
      <div style={{ position: 'absolute', left: 100, top: 50, width: 600, height: 400 }}>
        <NotebookMarkLayer bookKey='a' view={page.view} session={session} isBwEink={isBwEink} />
      </div>,
    );
    return page;
  };
  const marksIn = (doc: Document) => doc.querySelectorAll('[data-notebook-mark]');
  const markButtons = () => screen.queryAllByRole('button', { name: /^Open in the notebook/ });

  it('shows one mark for the passages at one place, named for the latest, at its start', async () => {
    addQuotes(S12, ['Older', MARK_A], ['Newer', MARK_A]);
    addQuotes(S11, ['Other', MARK_B]);
    const { doc, rangeOf } = showMarks();
    await expect.poll(() => marksIn(doc).length).toBe(2);
    expect(markButtons()).toHaveLength(2);
    const button = screen.getByRole('button', { name: 'Open in the notebook: Newer' });
    const start = rangeOf(doc, 'p1').getClientRects()[0]!;
    const box = button.getBoundingClientRect();
    // Over the start of the passage, in the window's own coordinates.
    expect(Math.abs(box.left + box.width / 2 - (100 + start.left))).toBeLessThan(16);
    expect(Math.abs(box.top + box.height / 2 - (50 + start.top))).toBeLessThan(16);
  });

  it('opens the notebook of the latest passage from the keyboard', async () => {
    addQuotes(S12, ['Older', MARK_A], ['Newer', MARK_A]);
    showMarks();
    const button = await screen.findByRole('button', { name: 'Open in the notebook: Newer' });
    button.focus();
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(panels()['a']?.section.key).toBe(S12.key);
    expect(panels()['a']?.request).toMatchObject({ kind: 'show', target: MARK_A });
  });

  it('opens it from a tap on the mark, which is its only hit area', async () => {
    addQuotes(S11, ['Tapped', MARK_A]);
    const { doc, overlayer, view, rangeOf } = showMarks();
    await expect.poll(() => marksIn(doc).length).toBe(1);
    const start = rangeOf(doc, 'p1').getClientRects()[0]!;
    const [value] = overlayer.hitTest({ x: start.left, y: start.top - 6 });
    expect(value).toBe(`foliate-notebook:${MARK_A}`);
    // The rest of the passage is left to highlights and notes.
    expect(overlayer.hitTest({ x: start.right - 4, y: start.bottom - 2 })).toEqual([]);
    act(() => {
      view.dispatchEvent(new CustomEvent('show-annotation', { detail: { value } }));
    });
    expect(panels()['a']).toMatchObject({
      section: { key: S11.key },
      request: { kind: 'show', target: MARK_A },
    });
  });

  it('follows the theme, at full strength on black-and-white e-ink', async () => {
    addQuotes(S11, ['Themed', MARK_A]);
    const { doc } = showMarks();
    await expect.poll(() => marksIn(doc).length).toBe(1);
    const mark = marksIn(doc)[0] as SVGGElement;
    expect(mark.style.opacity).toBe('0.75');
    expect(mark.querySelector('rect')?.getAttribute('stroke')).toContain('--color-base-content');
    cleanup();
    frame?.remove();
    const eink = showMarks(true);
    await expect.poll(() => marksIn(eink.doc).length).toBe(1);
    expect((marksIn(eink.doc)[0] as SVGGElement).style.opacity).toBe('1');
  });

  it('moves with the text when the font changes', async () => {
    addQuotes(S11, ['Moving', MARK_B]);
    const { doc, overlayer, view, rangeOf } = showMarks();
    const button = await screen.findByRole('button', { name: 'Open in the notebook: Moving' });
    // Saved, so nothing else redraws the marks.
    await expect.poll(() => store.getState().save, { timeout: 3000 }).toBe('saved');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = button.getBoundingClientRect().top;
    doc.body.style.fontSize = '32px';
    overlayer.redraw();
    act(() => {
      view.dispatchEvent(new Event('relocate'));
    });
    const start = rangeOf(doc, 'p2').getClientRects()[0]!;
    const [value] = overlayer.hitTest({ x: start.left, y: start.top - 6 });
    expect(value).toBe(`foliate-notebook:${MARK_B}`);
    await expect.poll(() => button.getBoundingClientRect().top).toBeGreaterThan(before + 10);
  });

  it('goes away with the last passage linked to it, leaving highlights as they were', async () => {
    const notebook = addQuotes(S11, ['Only one', MARK_A]);
    const { doc, overlayer, rangeOf } = showMarks();
    await expect.poll(() => marksIn(doc).length).toBe(1);
    const highlight = vi.fn(() => document.createElementNS('http://www.w3.org/2000/svg', 'g'));
    overlayer.add(MARK_A, rangeOf(doc, 'p1'), highlight);
    const quote = notebook.getState().content.quotes[0]!;
    act(() => {
      notebook.select({ strokes: [], items: [quote.id] });
      notebook.removeSelection();
    });
    await expect.poll(() => marksIn(doc).length).toBe(0);
    expect(markButtons()).toHaveLength(0);
    // The highlight at the same place is still there.
    const start = rangeOf(doc, 'p1').getClientRects()[0]!;
    expect(overlayer.hitTest({ x: start.left + 20, y: start.top + 4 })[0]).toBe(MARK_A);
  });

  it('shows the latest passage of a mark in the notebook it opens', async () => {
    addQuotes(S12, ['Older', MARK_A], ['Newer', MARK_A], ['Elsewhere', MARK_B]);
    render(<Reader />);
    act(() => {
      useSectionNotebookStore.getState().openNotebook('a', S12, { kind: 'show', target: MARK_A });
    });
    await expect.poll(() => panels()['a']?.request).toBeUndefined();
    const newer = screen.getByText('Newer').closest('blockquote')!;
    await expect.poll(() => newer.contains(document.activeElement)).toBe(true);
    expect(newer.style.outline).toContain('dashed');
  });
});
