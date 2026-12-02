import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { SectionNotebookList } from '@/app/reader/components/sectionNotebook/SectionNotebookList';
import type { NotebookTheme } from '@/app/reader/components/sectionNotebook/notebookView';
import type { TOCItem } from '@/libs/document';
import { NotebookDocument } from '@/services/sectionNotebook/document';
import type { NotebookBook } from '@/services/sectionNotebook/section';
import type { NotebookSession } from '@/services/sectionNotebook/session';
import { NotebookStore } from '@/services/sectionNotebook/store';
import type { NotebookSync } from '@/services/sectionNotebook/sync';
import type { NotebookSection } from '@/services/sectionNotebook/types';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import { FakeFs } from '../../../../services/sectionNotebook/helpers';

await import('@/styles/globals.css');

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, options?: Record<string, string>) =>
    key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => options?.[name] ?? ''),
}));

const tocItem = (label: string, href: string, cfi: string) =>
  ({ id: 0, label, href, cfi }) as TOCItem;

const book: NotebookBook = {
  toc: [
    tocItem('1.1 Parts', 'ch1.xhtml#s1', 'epubcfi(/6/4!/4/4)'),
    tocItem('1.2 Starting', 'ch1.xhtml#s2', 'epubcfi(/6/4!/4/8)'),
    tocItem('2.1 Control', 'ch2.xhtml', 'epubcfi(/6/6)'),
  ],
  sections: [{ cfi: 'epubcfi(/6/2)' }, { cfi: 'epubcfi(/6/4)' }, { cfi: 'epubcfi(/6/6)' }],
  isFixedLayout: false,
};
const S11: NotebookSection = {
  key: 'toc:ch1.xhtml#s1',
  title: '1.1 Parts',
  cfi: 'epubcfi(/6/4!/4/4)',
};
const S12: NotebookSection = { key: 'toc:ch1.xhtml#s2', title: '1.2 Starting' };
const S21: NotebookSection = { key: 'toc:ch2.xhtml', title: '2.1 Control', cfi: 'epubcfi(/6/6)' };
/** Saved under a section a newer copy of the book doesn't have. */
const GONE: NotebookSection = { key: 'toc:old.xhtml', title: 'An old chapter' };
const LIGHT: NotebookTheme = { bg: '#ffffff', fg: '#171717', isBwEink: false };

class FakeSync {
  sync = vi.fn(async () => true);
  getStatus = () => 'synced' as const;
  subscribe = () => () => {};
}

let store: NotebookStore;
let session: NotebookSession;
let open: NotebookDocument[] = [];

beforeEach(async () => {
  await page.viewport(1200, 900);
  store = new NotebookStore(new FakeFs(), 'h1');
  await store.load();
  session = { store, sync: new FakeSync() as unknown as NotebookSync };
  useSectionNotebookStore.setState({ sizes: { a: { width: 1000, height: 800 } }, panels: {} });
});

afterEach(async () => {
  cleanup();
  for (const doc of open) doc.close();
  open = [];
  await store.close();
});

const notebookOf = (section: NotebookSection) => {
  const doc = new NotebookDocument(store, section);
  open.push(doc);
  return doc;
};
const type = (section: NotebookSection, text: string) => {
  const doc = notebookOf(section);
  doc.startText({ x: 0.1, y: 0.1, width: 0.5, color: 'ink' });
  doc.setText(text);
  doc.finishText();
};
const draw = (section: NotebookSection, tool?: 'marker') => {
  const points: [number, number][] = [
    [0.1, 0.3],
    [0.4, 0.35],
  ];
  notebookOf(section).addStroke({ color: 'ink', width: 0.01, points, ...(tool ? { tool } : {}) });
};
const quote = (section: NotebookSection, text: string) =>
  notebookOf(section).addQuote({ text, target: 'epubcfi(/6/4!/4/2)', x: 0.05, y: 0.6, width: 0.9 });

const show = (goTo = vi.fn()) => {
  render(
    <div style={{ width: 320, height: 600, overflow: 'auto' }} data-testid='scroller'>
      <SectionNotebookList bookKey='a' book={book} session={session} theme={LIGHT} goTo={goTo} />
    </div>,
  );
  return goTo;
};
const entries = () => screen.queryAllByRole('listitem').map((item) => item.textContent ?? '');
const titles = () => entries().map((text) => text.split(/(Text|Pen|Passages)/)[0]!.trim());
const search = (text: string) =>
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search the notebooks' }), {
    target: { value: text },
  });

describe('the list of section notebooks', () => {
  it('lists the notebooks with something in them in the order of the book, those of missing sections last', () => {
    type(S21, 'Second chapter');
    type(GONE, 'From an older copy');
    draw(S11);
    // Its paper was chosen, and nothing written in it.
    notebookOf(S12).setPaper('lines');
    show();
    expect(titles()).toEqual(['1.1 Parts', '2.1 Control', 'An old chapter']);
    const gone = screen.getAllByRole('listitem')[2]!;
    expect(within(gone).getByText('This section is no longer in the book')).toBeDefined();
  });

  it('tells what each one holds, without relying on its thumbnail', () => {
    type(S11, 'Notes');
    draw(S11, 'marker');
    quote(S21, 'A passage');
    show();
    const [first, second] = screen.getAllByRole('listitem');
    expect(first!.textContent).toContain('Text · Pen');
    expect(second!.textContent).toContain('Passages');
  });

  it('finds typed text and passages whatever their case, but not handwriting', () => {
    type(S11, 'The Motor turns');
    quote(S21, 'the rotor and the MOTOR');
    draw(S12);
    show();
    search('motor');
    expect(titles()).toEqual(['1.1 Parts', '2.1 Control']);
    search('ROTOR');
    expect(titles()).toEqual(['2.1 Control']);
    // A word only written by hand finds nothing, and the list says why.
    search('stator');
    expect(entries()).toEqual([]);
    expect(screen.getByText('No notebook matches.')).toBeDefined();
    expect(screen.getByText("The search doesn't include what was written by hand.")).toBeDefined();
  });

  it('filters by what they hold, the pen including the marker and notebooks with text too', () => {
    type(S11, 'Only typed');
    draw(S12, 'marker');
    type(S21, 'Typed and drawn');
    draw(S21);
    show();
    const pen = screen.getByRole('button', { name: 'Pen' });
    fireEvent.click(pen);
    expect(pen.getAttribute('aria-pressed')).toBe('true');
    expect(titles()).toEqual(['1.2 Starting', '2.1 Control']);
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    expect(titles()).toEqual(['1.1 Parts', '2.1 Control']);
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(titles()).toHaveLength(3);
  });

  it('opens a notebook at the start of its section, and one of a missing section where the book is', () => {
    type(S21, 'Second chapter');
    type(GONE, 'Older');
    const goTo = show();
    fireEvent.click(screen.getByRole('button', { name: /2\.1 Control/ }));
    expect(goTo).toHaveBeenCalledWith('epubcfi(/6/6)');
    expect(useSectionNotebookStore.getState().panels['a']?.section.key).toBe(S21.key);
    fireEvent.click(screen.getByRole('button', { name: /An old chapter/ }));
    expect(goTo).toHaveBeenCalledTimes(1);
    expect(useSectionNotebookStore.getState().panels['a']?.section.key).toBe(GONE.key);
  });

  it('says so when there is no room to open a notebook', () => {
    type(S21, 'Second chapter');
    useSectionNotebookStore.setState({ sizes: { a: { width: 400, height: 800 } } });
    show();
    fireEvent.click(screen.getByRole('button', { name: /2\.1 Control/ }));
    expect(screen.getByRole('alert').textContent).toContain('no room');
  });

  it('draws a thumbnail only once it shows', async () => {
    for (let i = 0; i < 12; i++) {
      const section = { key: `sec:${i}`, title: `Part ${i}` };
      draw(section);
    }
    show();
    const thumbs = () =>
      [...document.querySelectorAll<HTMLCanvasElement>('[data-notebook-thumbnail]')].map(
        (canvas) => canvas.dataset['notebookThumbnail'],
      );
    await expect.poll(() => thumbs()[0]).toBe('drawn');
    expect(thumbs().at(-1)).toBe('waiting');
    const scroller = screen.getByTestId('scroller');
    scroller.scrollTop = scroller.scrollHeight;
    await expect.poll(() => thumbs().at(-1)).toBe('drawn');
  });

  it('says that only Readest Cloud syncs the notebooks, and when there are none', () => {
    show();
    expect(screen.getByText('Section notebooks sync only with Readest Cloud.')).toBeDefined();
    expect(screen.getByText('No notebook of this book has anything in it yet.')).toBeDefined();
  });
});
