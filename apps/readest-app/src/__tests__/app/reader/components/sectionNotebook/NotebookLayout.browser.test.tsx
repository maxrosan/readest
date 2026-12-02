import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { useEffect, useRef } from 'react';
import 'foliate-js/view.js';
import NotebookLayout, {
  useBookInsets,
} from '@/app/reader/components/sectionNotebook/NotebookLayout';
import { CFI, DocumentLoader } from '@/libs/document';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import type { Insets } from '@/types/misc';
import type { FoliateView } from '@/types/view';

await import('@/styles/globals.css');

const SECTION = { key: 'toc:a', title: '1.2' };
const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

beforeEach(async () => {
  await page.viewport(1400, 900);
  useSectionNotebookStore.setState({ sizes: {}, panels: {} });
});

afterEach(() => cleanup());

const store = () => useSectionNotebookStore.getState();
const bookArea = (bookKey = 'a') => document.getElementById(`gridcell-${bookKey}`)!;
const panel = () => screen.getByTestId('notebook-panel');
const rect = (el: Element) => el.getBoundingClientRect();

const FakeBook = ({
  bookKey,
  insets,
  seen,
  children,
}: {
  bookKey: string;
  insets: Insets;
  seen: Insets[];
  children: React.ReactNode;
}) => {
  seen.push(useBookInsets(bookKey, insets));
  return children;
};

const Cell = ({
  bookKey = 'a',
  width,
  height,
  insets = NO_INSETS,
  isAnimated = false,
  seen = [] as Insets[],
  children = null as React.ReactNode,
}: {
  bookKey?: string;
  width: number;
  height: number;
  insets?: Insets;
  isAnimated?: boolean;
  seen?: Insets[];
  children?: React.ReactNode;
}) => (
  <div style={{ width, height, position: 'relative' }} data-testid={`cell-${bookKey}`}>
    <NotebookLayout
      bookKey={bookKey}
      insets={insets}
      isAnimated={isAnimated}
      book={
        children ?? (
          <FakeBook bookKey={bookKey} insets={insets} seen={seen}>
            <div data-testid={`book-${bookKey}`} className='h-full w-full' />
          </FakeBook>
        )
      }
      notebook={<div data-testid='notebook-content' className='h-full w-full' />}
    />
  </div>
);

const open = async (bookKey = 'a') => {
  let opened = false;
  act(() => {
    opened = store().openNotebook(bookKey, SECTION);
  });
  await frame();
  return opened;
};

describe('the book and its notebook', () => {
  it('puts the book above the notebook, covering none of the book', async () => {
    const seen: Insets[] = [];
    render(<Cell width={1000} height={800} insets={{ ...NO_INSETS, bottom: 30 }} seen={seen} />);
    await frame();
    expect(await open()).toBe(true);
    expect(rect(bookArea()).height).toBeCloseTo(376, 0);
    expect(rect(panel()).top).toBeGreaterThanOrEqual(rect(bookArea()).bottom);
    expect(rect(panel()).bottom).toBeCloseTo(800, 0);
    // The bottom safe area is the notebook's alone.
    expect(seen.at(-1)).toEqual(NO_INSETS);
    expect(parseFloat(getComputedStyle(panel()).paddingBottom)).toBe(30);
  });

  it('changes the size of the book once, after the notebook slid in', async () => {
    render(<Cell width={1000} height={800} isAnimated />);
    await frame();
    const heights: number[] = [];
    const observer = new ResizeObserver(() => heights.push(Math.round(rect(bookArea()).height)));
    observer.observe(bookArea());
    await frame();
    await open();
    expect(rect(bookArea()).height).toBe(800);
    expect(panel()).toBeDefined();
    await expect.poll(() => store().panels['a']?.isSettled, { timeout: 2000 }).toBe(true);
    await frame();
    await frame();
    observer.disconnect();
    expect(heights).toEqual([800, 376]);
  });

  it('covers all of the book when it is less than 600 px tall, and the book keeps its size', async () => {
    render(<Cell width={1000} height={500} insets={{ top: 24, right: 10, bottom: 30, left: 0 }} />);
    await frame();
    await open();
    expect(store().panels['a']?.mode).toBe('full');
    // No control under the status bar, the cutout or the system's gesture area.
    const style = getComputedStyle(panel());
    expect([style.paddingTop, style.paddingRight, style.paddingBottom]).toEqual([
      '24px',
      '10px',
      '30px',
    ]);
    expect(rect(bookArea()).height).toBe(500);
    expect(rect(panel()).top).toBe(rect(screen.getByTestId('cell-a')).top);
    expect(rect(panel()).height).toBe(500);
  });

  it('keeps the way it opened when the height changes', async () => {
    const view = render(<Cell width={1000} height={800} />);
    await frame();
    await open();
    view.rerender(<Cell width={1000} height={550} />);
    await frame();
    await frame();
    expect(store().panels['a']?.mode).toBe('split');
    expect(rect(bookArea()).height).toBe(Math.round(550 * 0.47));
  });

  it('does not open in less than 600 px of width, and closes when it gets that narrow', async () => {
    const view = render(<Cell width={400} height={800} />);
    await frame();
    expect(await open()).toBe(false);
    expect(screen.queryByTestId('notebook-panel')).toBeNull();
    expect(store().canOpenNotebook('a')).toBe(false);

    view.rerender(<Cell width={1000} height={800} />);
    await frame();
    await frame();
    expect(store().canOpenNotebook('a')).toBe(true);
    expect(await open()).toBe(true);
    view.rerender(<Cell width={590} height={800} />);
    await frame();
    await frame();
    expect(screen.queryByTestId('notebook-panel')).toBeNull();
    expect(rect(bookArea()).height).toBe(800);
  });

  it('opens in one of two books', async () => {
    render(
      <div style={{ display: 'flex' }}>
        <Cell bookKey='a' width={650} height={700} />
        <Cell bookKey='b' width={650} height={700} />
      </div>,
    );
    await frame();
    await open('b');
    expect(rect(bookArea('a')).height).toBe(700);
    expect(rect(bookArea('b')).height).toBeCloseTo(329, 0);
    expect(rect(panel()).left).toBeCloseTo(rect(bookArea('b')).left, 0);
    expect(rect(panel()).width).toBeCloseTo(650, 0);
  });

  it('slides in without animation on e-ink', async () => {
    render(<Cell width={1000} height={800} isAnimated={false} />);
    await frame();
    await open();
    expect(store().panels['a']?.isSettled).toBe(true);
    expect(getComputedStyle(panel()).transitionDuration).toBe('0s');
  });
});

/** A real book in the book's space. */
const loadBook = async (name: string, type: string) => {
  const response = await fetch(new URL(`../../../../fixtures/data/${name}`, import.meta.url).href);
  const file = new File([await response.arrayBuffer()], name, { type });
  const { book } = await new DocumentLoader(file).open();
  return book;
};

type Located = FoliateView & {
  lastLocation?: { cfi?: string; fraction?: number; index?: number };
  goToFraction: (fraction: number) => Promise<void>;
  renderer: HTMLElement;
};

const RealBook = ({ onView }: { onView: (view: Located) => void }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const view = document.createElement('foliate-view') as Located;
    view.style.cssText = 'display:block;width:100%;height:100%';
    ref.current!.append(view);
    onView(view);
    return () => view.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <div ref={ref} className='h-full w-full' />;
};

/** Where the book is once it stopped moving. */
const settledLocation = async (view: Located) => {
  let last = '';
  await expect
    .poll(
      async () => {
        const now = `${view.lastLocation?.cfi}:${view.lastLocation?.index}`;
        const isSame = now === last;
        last = now;
        await new Promise((resolve) => setTimeout(resolve, 400));
        return isSame && !!view.lastLocation;
      },
      { timeout: 10000, interval: 50 },
    )
    .toBe(true);
  return { ...view.lastLocation! };
};

const showBook = async (name: string, type: string) => {
  const book = await loadBook(name, type);
  const holder: { view: Located | null } = { view: null };
  render(
    <Cell width={1000} height={800}>
      <RealBook onView={(view) => (holder.view = view)} />
    </Cell>,
  );
  await frame();
  const view = holder.view!;
  await view.open(book);
  return view;
};

/** Whether the start of `passage` is on the page `shown`. */
const isVisible = (passage: string, shown: string) => {
  const start = CFI.collapse(passage);
  return (
    CFI.compare(CFI.collapse(shown), start) <= 0 &&
    CFI.compare(start, CFI.collapse(shown, true)) <= 0
  );
};

describe('the book keeps its place', () => {
  it('shows the passage at the top of the page after opening and closing, without moving the progress', async () => {
    const view = await showBook('sample-alice.epub', 'application/epub+zip');
    await view.goToFraction(0.3);
    const before = await settledLocation(view);

    await open();
    expect(rect(bookArea()).height).toBeCloseTo(376, 0);
    const opened = await settledLocation(view);
    expect(isVisible(before.cfi!, opened.cfi!)).toBe(true);
    expect(opened.fraction!).toBeLessThanOrEqual(before.fraction! + 0.001);

    act(() => store().closeNotebook('a'));
    await frame();
    const closed = await settledLocation(view);
    expect(isVisible(before.cfi!, closed.cfi!)).toBe(true);
    expect(closed.fraction!).toBeLessThanOrEqual(before.fraction! + 0.001);
  });

  it('fits the same page of a PDF above the notebook', async () => {
    const view = await showBook('sample-alice.pdf', 'application/pdf');
    await view.goTo(2);
    const before = await settledLocation(view);

    await open();
    expect(rect(bookArea()).height).toBeCloseTo(376, 0);
    const opened = await settledLocation(view);
    expect(opened.index).toBe(before.index);
    const area = rect(bookArea());
    // Pages kept for the next turns are hidden.
    const pages = [...(view.renderer.shadowRoot?.querySelectorAll('iframe') ?? [])]
      .filter((page) => getComputedStyle(page).visibility !== 'hidden')
      .map(rect)
      .filter((page) => page.width > 0 && page.right > area.left && page.left < area.right);
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      expect(page.top).toBeGreaterThanOrEqual(area.top - 1);
      expect(page.bottom).toBeLessThanOrEqual(area.bottom + 1);
    }
  });
});
