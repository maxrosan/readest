import { act, cleanup, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import NotebookPullUp from '@/app/reader/components/sectionNotebook/NotebookPullUp';
import { useTouchEvent } from '@/app/reader/hooks/useIframeEvents';
import { registerTouchInterceptor } from '@/app/reader/hooks/useTouchInterceptor';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderProgressStore } from '@/store/readerProgressStore';
import { useReaderStore } from '@/store/readerStore';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import { useThemeStore } from '@/store/themeStore';
import type { BookData } from '@/store/bookDataStore';
import type { BookProgress, ViewSettings } from '@/types/book';
import type { FoliateView } from '@/types/view';

await import('@/styles/globals.css');

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string) => key,
}));

const h = vi.hoisted(() => ({ records: [] as unknown[] }));
vi.mock('@/services/sectionNotebook/session', () => ({
  getNotebookSession: () => ({
    store: { getState: () => ({ access: 'ready', save: 'saved', records: h.records }) },
  }),
}));
vi.mock('@/services/sectionNotebook/merge', async (original) => ({
  ...(await original<typeof import('@/services/sectionNotebook/merge')>()),
  readNotebooks: () => ({
    notebooks: new Map(
      h.records.length ? [['toc:ch1.xhtml', { strokes: [{}], texts: [], quotes: [] }]] : [],
    ),
    newer: 0,
    invalid: 0,
  }),
}));

const KEY = 'a-1';
const HEIGHT = 800;

let selection = '';
let isOverflowY = false;
let layout = 'reflowable';
const settings = (patch: Partial<ViewSettings> = {}) =>
  ({
    scrolled: false,
    vertical: false,
    isEink: false,
    isColorEink: false,
    ...patch,
  }) as ViewSettings;

const setSettings = (patch: Partial<ViewSettings> = {}) =>
  useReaderStore.setState((s) => ({
    viewStates: {
      ...s.viewStates,
      [KEY]: { ...s.viewStates[KEY]!, viewSettings: settings(patch) },
    },
  }));

beforeEach(async () => {
  await page.viewport(1000, HEIGHT);
  selection = '';
  isOverflowY = false;
  layout = 'reflowable';
  h.records = [];
  const view = {
    isOverflowY: () => isOverflowY,
    book: {
      get rendition() {
        return { layout };
      },
    },
    renderer: {
      scrollLocked: false,
      getContents: () => [{ index: 0, doc: { getSelection: () => ({ isCollapsed: !selection }) } }],
    },
  } as unknown as FoliateView;
  useReaderStore.setState({
    hoveredBookKey: null,
    viewStates: {
      [KEY]: { view, viewSettings: settings() } as never,
    },
  });
  useBookDataStore.setState({
    booksData: {
      a: {
        id: 'a',
        book: { hash: 'h1' },
        isFixedLayout: false,
        bookDoc: {
          toc: [{ id: 1, label: 'Chapter 1', href: 'ch1.xhtml', cfi: 'epubcfi(/6/2!)' }],
          sections: [{ cfi: 'epubcfi(/6/2!)' }],
        },
      } as unknown as BookData,
    },
  });
  useReaderProgressStore.setState({
    progresses: { [KEY]: { index: 0, sectionHref: 'ch1.xhtml' } as BookProgress },
  });
  useThemeStore.setState({ safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 } });
  useSectionNotebookStore.setState({
    sizes: { [KEY]: { width: 1000, height: HEIGHT } },
    panels: {},
  });
});

afterEach(() => cleanup());

type Touch = { clientX: number; clientY: number; screenX: number; screenY: number };
const touch = (x: number, y: number): Touch => ({
  clientX: x,
  clientY: y,
  screenX: window.screenX + x,
  screenY: window.screenY + y,
});
const ev = (touches: Touch[], changed: Touch[] = touches) => ({
  timeStamp: performance.now(),
  targetTouches: touches,
  changedTouches: changed,
});
/** A touch on the margins, which reaches the reader as a React event. */
const direct = (touches: Touch[], changed: Touch[] = touches) => ({
  ...ev(touches, changed),
  preventDefault: vi.fn(),
});

type Handlers = ReturnType<typeof useTouchEvent>;
const holder: { current: Handlers | null; slide: HTMLDivElement | null } = {
  current: null,
  slide: null,
};

const Cell = () => {
  const slideRef = useRef<HTMLDivElement | null>(null);
  holder.current = useTouchEvent(KEY);
  return (
    <div style={{ position: 'relative', width: 1000, height: HEIGHT }}>
      <div
        ref={(el) => {
          slideRef.current = el;
          holder.slide = el;
        }}
        data-testid='slide'
        style={{ height: '100%' }}
      />
      <NotebookPullUp bookKey={KEY} slideRef={slideRef} />
    </div>
  );
};

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const hooks = () => holder.current!;
const panels = () => useSectionNotebookStore.getState().panels;
const hovered = () => useReaderStore.getState().hoveredBookKey;

/** Pulls from (x, y) through each point, and lifts at the last one. */
const pull = async (points: [number, number][], kind: 'iframe' | 'margin' = 'iframe') => {
  const make = kind === 'iframe' ? ev : direct;
  const [first, ...rest] = points;
  act(() => hooks().onTouchStart(make([touch(...first!)])));
  for (const point of rest) {
    act(() => hooks().onTouchMove(make([touch(...point)])));
  }
  await frame();
  const last = points.at(-1)!;
  act(() => hooks().onTouchEnd(make([], [touch(...last)])));
};

describe('pulling the page up', () => {
  it('opens the notebook of the section after a long pull, and leaves the bars alone', async () => {
    render(<Cell />);
    await pull([
      [500, 600],
      [500, 500],
      [500, 400],
    ]);
    expect(panels()[KEY]?.section.key).toBe('toc:ch1.xhtml');
    expect(hovered()).toBeNull();
    expect(holder.slide!.style.transform).toBe('');
  });

  it('shows or hides the bars after a short swipe, without opening', async () => {
    render(<Cell />);
    await pull([
      [500, 600],
      [500, 520],
    ]);
    expect(panels()[KEY]).toBeUndefined();
    expect(hovered()).toBe(KEY);
  });

  it('is a short swipe when the finger goes back before lifting', async () => {
    render(<Cell />);
    await pull([
      [500, 600],
      [500, 380],
      [500, 520],
    ]);
    expect(panels()[KEY]).toBeUndefined();
    expect(hovered()).toBe(KEY);
  });

  it('opens after the finger rests past the threshold before lifting', async () => {
    render(<Cell />);
    act(() => hooks().onTouchStart(ev([touch(500, 600)])));
    act(() => hooks().onTouchMove(ev([touch(500, 380)])));
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect(screen.getByText('Release to open the notebook')).toBeDefined();
    act(() => hooks().onTouchEnd(ev([], [touch(500, 380)])));
    expect(panels()[KEY]).toBeDefined();
    expect(hovered()).toBeNull();
  });

  it('works from the margins, which send their touches another way', async () => {
    render(<Cell />);
    await pull(
      [
        [20, 600],
        [20, 380],
      ],
      'margin',
    );
    expect(panels()[KEY]).toBeDefined();
    expect(hovered()).toBeNull();
  });

  it('leaves a move that started sideways to the other gestures', async () => {
    render(<Cell />);
    await pull([
      [500, 600],
      [540, 595],
      [540, 360],
    ]);
    expect(panels()[KEY]).toBeUndefined();
  });

  it('does nothing with two fingers, and clears its preview', async () => {
    render(<Cell />);
    act(() => hooks().onTouchStart(ev([touch(500, 600)])));
    act(() => hooks().onTouchMove(ev([touch(500, 450)])));
    await frame();
    expect(screen.queryByText('Pull up to open the notebook')).not.toBeNull();
    act(() => hooks().onTouchMove(ev([touch(500, 400), touch(600, 400)])));
    act(() => hooks().onTouchMove(ev([touch(500, 300), touch(600, 300)])));
    act(() => hooks().onTouchEnd(ev([], [touch(500, 300)])));
    await frame();
    expect(panels()[KEY]).toBeUndefined();
    expect(screen.queryByText('Pull up to open the notebook')).toBeNull();
    expect(holder.slide!.style.transform).toBe('');
  });

  it('leaves the bottom band to the system', async () => {
    render(<Cell />);
    await pull([
      [500, HEIGHT - 10],
      [500, 400],
    ]);
    expect(panels()[KEY]).toBeUndefined();
    useThemeStore.setState({ safeAreaInsets: { top: 0, right: 0, bottom: 48, left: 0 } });
    await pull([
      [500, HEIGHT - 40],
      [500, 400],
    ]);
    expect(panels()[KEY]).toBeUndefined();
  });

  it('leaves text being selected alone', async () => {
    render(<Cell />);
    act(() => hooks().onTouchStart(ev([touch(500, 600)])));
    selection = 'word';
    act(() => hooks().onTouchMove(ev([touch(500, 380)])));
    act(() => hooks().onTouchEnd(ev([], [touch(500, 380)])));
    expect(panels()[KEY]).toBeUndefined();
  });

  it('does not open in scrolled mode, vertical text or a page that pans', async () => {
    render(<Cell />);
    for (const patch of [{ scrolled: true }, { vertical: true }]) {
      setSettings(patch);
      await pull([
        [500, 600],
        [500, 380],
      ]);
      expect(panels()[KEY]).toBeUndefined();
    }
    setSettings();
    useBookDataStore.setState((s) => ({
      booksData: { a: { ...s.booksData['a']!, isFixedLayout: true } },
    }));
    setSettings({ zoomLevel: 200 } as Partial<ViewSettings>);
    isOverflowY = true;
    layout = 'pre-paginated';
    await pull([
      [500, 600],
      [500, 380],
    ]);
    expect(panels()[KEY]).toBeUndefined();
  });

  it('does not open where there is no room for a notebook', async () => {
    useSectionNotebookStore.setState({ sizes: { [KEY]: { width: 500, height: HEIGHT } } });
    render(<Cell />);
    await pull([
      [250, 600],
      [250, 380],
    ]);
    expect(panels()[KEY]).toBeUndefined();
  });

  it('yields to a gesture that claimed the touch first', async () => {
    const off = registerTouchInterceptor('test-claim', (_k, d) => d.phase !== 'start', 5);
    try {
      render(<Cell />);
      await pull([
        [500, 600],
        [500, 380],
      ]);
      expect(panels()[KEY]).toBeUndefined();
    } finally {
      off();
    }
  });
});

describe('the preview of a pull', () => {
  it('appears from 96 px, then says to release and that the section has notes', async () => {
    h.records = [{}];
    render(<Cell />);
    act(() => hooks().onTouchStart(ev([touch(500, 600)])));
    act(() => hooks().onTouchMove(ev([touch(500, 505)])));
    await frame();
    expect(screen.queryByText('Pull up to open the notebook')).toBeNull();
    act(() => hooks().onTouchMove(ev([touch(500, 504)])));
    await frame();
    expect(screen.getByText('Pull up to open the notebook')).toBeDefined();
    expect(holder.slide!.style.transform).toContain('translate3d(0px, -');
    act(() => hooks().onTouchMove(ev([touch(500, 400)])));
    await frame();
    expect(screen.getByText('Release to open the notebook')).toBeDefined();
    expect(screen.getByText('This section has notes')).toBeDefined();
    act(() => hooks().onTouchCancel(ev([], [touch(500, 400)])));
    await frame();
    expect(screen.queryByText('Release to open the notebook')).toBeNull();
    expect(holder.slide!.style.transform).toBe('');
  });

  it('shows the notice without moving the page on black and white e-ink', async () => {
    setSettings({ isEink: true });
    render(<Cell />);
    act(() => hooks().onTouchStart(ev([touch(500, 600)])));
    act(() => hooks().onTouchMove(ev([touch(500, 380)])));
    await frame();
    const notice = screen.getByText('Release to open the notebook');
    expect(holder.slide!.style.transform).toBe('');
    expect(getComputedStyle(notice.closest('[data-notebook-pull]')!).transitionDuration).toBe('0s');
    await pull([
      [500, 600],
      [500, 380],
    ]);
    expect(panels()[KEY]).toBeDefined();
  });
});
