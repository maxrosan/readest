import type React from 'react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from '@/hooks/useTranslation';
import { renderStrokes } from '@/services/handwriting/renderer';
import { readNotebooks, type NotebookContent } from '@/services/sectionNotebook/merge';
import { orderNotebookSections, type NotebookBook } from '@/services/sectionNotebook/section';
import {
  getNotebookSession,
  subscribeNotebookSessions,
  type NotebookSession,
} from '@/services/sectionNotebook/session';
import type { NotebookSection } from '@/services/sectionNotebook/types';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import { useThemeStore } from '@/store/themeStore';
import { shownColor, shownMarkerColor, type NotebookTheme } from './notebookView';

export type NotebookFilter = 'all' | 'text' | 'pen' | 'passages';

interface ListedNotebook {
  section: NotebookSection;
  missing: boolean;
  content: NotebookContent;
}

const hasContent = ({ strokes, texts, quotes }: NotebookContent) =>
  strokes.length + texts.length + quotes.length > 0;

const passesFilter = ({ strokes, texts, quotes }: NotebookContent, filter: NotebookFilter) =>
  filter === 'all' ||
  (filter === 'text' && texts.length > 0) ||
  (filter === 'pen' && strokes.length > 0) ||
  (filter === 'passages' && quotes.length > 0);

/** Typed text and passages only: what is written by hand isn't text to search. */
const matchesSearch = ({ texts, quotes }: NotebookContent, query: string) => {
  const words = query.trim().toLocaleLowerCase();
  if (!words) return true;
  return [...texts, ...quotes].some(({ text }) => text.toLocaleLowerCase().includes(words));
};

/** The thumbnail's width, and its height in units of it. */
const THUMB_WIDTH = 96;
const THUMB_RATIO = 1.3;

/**
 * The top of a notebook, small. It is drawn only once it shows, so a long
 * list costs nothing for the notebooks no one scrolls to.
 */
const Thumbnail: React.FC<{ content: NotebookContent; theme: NotebookTheme }> = ({
  content,
  theme,
}) => {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const [isShown, setShown] = useState(false);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || isShown) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setShown(true);
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [isShown]);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!isShown || !canvas || !ctx) return;
    const width = THUMB_WIDTH;
    const height = Math.round(THUMB_WIDTH * THUMB_RATIO);
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = theme.bg;
    ctx.fillRect(0, 0, width, height);
    // Typed text and passages as lines, which a thumbnail can't make out anyway.
    ctx.fillStyle = shownColor('ink', theme);
    ctx.globalAlpha = theme.isBwEink ? 1 : 0.45;
    for (const item of [...content.texts, ...content.quotes]) {
      const lines = Math.min(4, Math.max(1, Math.ceil(item.text.length / 40)));
      for (let line = 0; line < lines; line++) {
        const y = (item.y + line * 0.035) * width;
        if (y > height) break;
        ctx.fillRect(item.x * width, y, item.width * width * (line === lines - 1 ? 0.6 : 1), 1.5);
      }
    }
    ctx.globalAlpha = 1;
    const strokes = content.strokes.map((stroke) => ({
      ...stroke,
      color:
        stroke.tool === 'marker'
          ? shownMarkerColor(stroke.color, theme)
          : shownColor(stroke.color, theme),
    }));
    renderStrokes(ctx, strokes, { left: 0, top: 0, width, height: width }, false);
  }, [isShown, content, theme]);

  return (
    <canvas
      ref={ref}
      aria-hidden='true'
      data-notebook-thumbnail={isShown ? 'drawn' : 'waiting'}
      className='border-base-300 eink-bordered shrink-0 rounded border'
      style={{ width: THUMB_WIDTH, height: Math.round(THUMB_WIDTH * THUMB_RATIO) }}
    />
  );
};

interface SectionNotebookListProps {
  bookKey: string;
  book: NotebookBook;
  session: NotebookSession;
  theme: NotebookTheme;
  /** Shows the start of a section in the book. */
  goTo: (cfi: string) => void;
}

/**
 * The notebooks of a book that have something in them, in the order of the
 * book, with a search of their typed text and a filter by what they hold.
 */
export const SectionNotebookList: React.FC<SectionNotebookListProps> = ({
  bookKey,
  book,
  session,
  theme,
  goTo,
}) => {
  const _ = useTranslation();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<NotebookFilter>('all');
  const [isNoRoom, setNoRoom] = useState(false);
  const { records } = useSyncExternalStore(
    session.store.subscribe,
    session.store.getState,
    session.store.getState,
  );

  const listed: ListedNotebook[] = useMemo(() => {
    const contents = new Map(
      [...readNotebooks(records).notebooks].filter(([, content]) => hasContent(content)),
    );
    return orderNotebookSections(
      book,
      [...contents.values()].map(({ section }) => section),
    ).flatMap(({ missing, ...section }) => {
      const content = contents.get(section.key);
      return content ? [{ section, missing, content }] : [];
    });
  }, [records, book]);

  const shown = listed.filter(
    ({ content }) => passesFilter(content, filter) && matchesSearch(content, query),
  );

  const open = ({ section, missing }: ListedNotebook) => {
    if (!missing && section.cfi) goTo(section.cfi);
    const isOpen = useSectionNotebookStore.getState().openNotebook(bookKey, section);
    setNoRoom(!isOpen);
  };

  const filters: { value: NotebookFilter; label: string }[] = [
    { value: 'all', label: _('All') },
    { value: 'text', label: _('Text') },
    { value: 'pen', label: _('Pen') },
    { value: 'passages', label: _('Passages') },
  ];

  const kinds = ({ strokes, texts, quotes }: NotebookContent) =>
    [
      texts.length ? _('Text') : null,
      strokes.length ? _('Pen') : null,
      quotes.length ? _('Passages') : null,
    ]
      .filter(Boolean)
      .join(' · ');

  return (
    <section aria-label={_('Section Notebooks')} className='flex flex-col gap-2 p-2'>
      <div className='flex flex-col gap-2'>
        <input
          type='search'
          className='input input-sm input-bordered eink-bordered w-full'
          placeholder={_('Search the notebooks')}
          aria-label={_('Search the notebooks')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <p className='text-base-content/70 text-xs'>
          {_("The search doesn't include what was written by hand.")}
        </p>
        <div role='group' aria-label={_('Show')} className='flex flex-wrap gap-1'>
          {filters.map(({ value, label }) => (
            <button
              key={value}
              type='button'
              aria-pressed={filter === value}
              className='btn btn-ghost btn-xs eink-bordered normal-case'
              style={{
                borderStyle: filter === value ? 'solid' : 'none',
                borderWidth: filter === value ? 2 : 0,
                borderColor: 'currentColor',
              }}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {isNoRoom && (
        <p role='alert' className='text-xs'>
          {_('There is no room to open a notebook here. Make the window wider.')}
        </p>
      )}
      {!listed.length ? (
        <p className='text-base-content/70 p-2 text-sm'>
          {_('No notebook of this book has anything in it yet.')}
        </p>
      ) : !shown.length ? (
        <p className='text-base-content/70 p-2 text-sm'>{_('No notebook matches.')}</p>
      ) : (
        <ul className='flex flex-col gap-1'>
          {shown.map((notebook) => (
            <li key={notebook.section.key}>
              <button
                type='button'
                data-notebook-entry={notebook.section.key}
                className='hover:bg-base-300/60 flex w-full items-start gap-3 rounded p-2 text-start'
                onClick={() => open(notebook)}
              >
                <Thumbnail content={notebook.content} theme={theme} />
                <span className='flex min-w-0 flex-col gap-1'>
                  <span className='line-clamp-2 font-medium'>
                    {notebook.section.title || _('Untitled Section')}
                  </span>
                  <span className='text-base-content/70 text-xs'>{kinds(notebook.content)}</span>
                  {notebook.missing && (
                    <span className='text-xs italic'>
                      {_('This section is no longer in the book')}
                    </span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className='text-base-content/70 text-xs'>
        {_('Section notebooks sync only with Readest Cloud.')}
      </p>
    </section>
  );
};

/** The notebooks of the book in the sidebar. */
const SectionNotebooksView: React.FC<{ bookKey: string }> = ({ bookKey }) => {
  const bookHash = useBookDataStore((s) => s.getBookData(bookKey)?.book?.hash);
  const bookDoc = useBookDataStore((s) => s.getBookData(bookKey)?.bookDoc);
  const isFixedLayout = useBookDataStore((s) => !!s.getBookData(bookKey)?.isFixedLayout);
  const viewSettings = useReaderStore((s) => s.viewStates[bookKey]?.viewSettings);
  const themeCode = useThemeStore((s) => s.themeCode);
  const getSession = () => (bookHash ? getNotebookSession(bookHash) : undefined);
  const session = useSyncExternalStore(subscribeNotebookSessions, getSession, getSession);
  const isBwEink = !!viewSettings?.isEink && !viewSettings.isColorEink;
  const theme = useMemo(
    () => ({ bg: themeCode.bg, fg: themeCode.fg, isBwEink }),
    [themeCode.bg, themeCode.fg, isBwEink],
  );
  const book = useMemo(
    () => ({ toc: bookDoc?.toc ?? [], sections: bookDoc?.sections ?? [], isFixedLayout }),
    [bookDoc, isFixedLayout],
  );
  if (!session || !bookDoc) return null;
  return (
    <SectionNotebookList
      bookKey={bookKey}
      book={book}
      session={session}
      theme={theme}
      goTo={(cfi) => useReaderStore.getState().getView(bookKey)?.goTo(cfi)}
    />
  );
};

export default SectionNotebooksView;
