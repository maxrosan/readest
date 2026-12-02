import clsx from 'clsx';
import type React from 'react';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  bookHeightAbove,
  useSectionNotebookStore,
  type NotebookPanel,
} from '@/store/sectionNotebookStore';
import type { Insets } from '@/types/misc';

const isBookAbove = (panel: NotebookPanel | undefined) =>
  panel?.mode === 'split' && panel.isSettled;

/**
 * The insets a book lays out against: none at the bottom while a notebook is
 * below it, which has that safe area. Kept the same object while they don't
 * change, as the book lays its pages out again when they do.
 */
export const useBookInsets = (bookKey: string, insets: Insets): Insets => {
  const isAbove = useSectionNotebookStore((s) => isBookAbove(s.panels[bookKey]));
  return useMemo(() => (isAbove ? { ...insets, bottom: 0 } : insets), [isAbove, insets]);
};

/** How long the notebook takes to slide in over the book. */
const SLIDE_MS = 250;

interface NotebookLayoutProps {
  bookKey: string;
  /** The safe area of the book's space. */
  insets: Insets;
  /** False on black-and-white e-ink, where nothing moves. */
  isAnimated: boolean;
  className?: string;
  /** The book, laid out against `useBookInsets`. */
  book: React.ReactNode;
  notebook: React.ReactNode;
}

/**
 * A book's space, shared with its notebook while that is open. The notebook
 * slides in over the book, and the book is made smaller only once it is in
 * place, so it lays out its pages once. The book keeps the passage that
 * starts its page, as a paginator does when its size changes, and its progress.
 * With less than 600 px of height the
 * notebook covers the book instead, which keeps its size.
 */
const NotebookLayout: React.FC<NotebookLayoutProps> = ({
  bookKey,
  insets,
  isAnimated,
  className,
  book,
  notebook,
}) => {
  const cellRef = useRef<HTMLDivElement | null>(null);
  const panel = useSectionNotebookStore((s) => s.panels[bookKey]);
  const size = useSectionNotebookStore((s) => s.sizes[bookKey]);
  const [isIn, setIn] = useState(false);

  useLayoutEffect(() => {
    const cell = cellRef.current;
    if (!cell) return;
    const { setSize, forgetBook } = useSectionNotebookStore.getState();
    const measure = () => {
      const { width, height } = cell.getBoundingClientRect();
      setSize(bookKey, { width: Math.round(width), height: Math.round(height) });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(cell);
    return () => {
      observer.disconnect();
      forgetBook(bookKey);
    };
  }, [bookKey]);

  const isOpen = !!panel;
  useLayoutEffect(() => {
    if (!isOpen) {
      setIn(false);
      return;
    }
    const { settleNotebook } = useSectionNotebookStore.getState();
    if (!isAnimated) {
      setIn(true);
      settleNotebook(bookKey);
      return;
    }
    const start = requestAnimationFrame(() => setIn(true));
    // In case the end of the slide is never told, as in a hidden window.
    const end = setTimeout(() => settleNotebook(bookKey), SLIDE_MS + 200);
    return () => {
      cancelAnimationFrame(start);
      clearTimeout(end);
    };
  }, [bookKey, isOpen, isAnimated]);

  const isSplit = isBookAbove(panel);
  const bookHeight = bookHeightAbove(size?.height ?? 0);

  return (
    <div ref={cellRef} className={clsx('relative h-full w-full overflow-hidden', className)}>
      <div
        id={`gridcell-${bookKey}`}
        // Layered page turns (slide/curl) snapshot this element, so the page
        // header and footer rendered as siblings of the viewer turn with the
        // page in both layers.
        data-view-transition-root=''
        className='relative w-full overflow-hidden'
        style={{ height: isSplit ? bookHeight : '100%' }}
      >
        {book}
      </div>
      {panel && (
        <div
          data-testid='notebook-panel'
          className='bg-base-100 absolute inset-x-0 bottom-0 z-30 flex flex-col'
          style={{
            top: panel.mode === 'split' ? bookHeight : 0,
            paddingTop: panel.mode === 'full' ? insets.top : 0,
            paddingBottom: insets.bottom,
            paddingLeft: insets.left,
            paddingRight: insets.right,
            transform: isIn ? 'none' : 'translateY(100%)',
            transitionProperty: 'transform',
            transitionDuration: isAnimated ? `${SLIDE_MS}ms` : '0s',
          }}
          onTransitionEnd={(e) => {
            if (e.target === e.currentTarget && e.propertyName === 'transform') {
              useSectionNotebookStore.getState().settleNotebook(bookKey);
            }
          }}
        >
          {notebook}
        </div>
      )}
    </div>
  );
};

export default NotebookLayout;
