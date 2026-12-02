import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from '@/hooks/useTranslation';
import {
  getNotebookSession,
  subscribeNotebookSessions,
  type NotebookSession,
} from '@/services/sectionNotebook/session';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import type { FoliateView } from '@/types/view';
import {
  drawNotebookMarks,
  findShownMarks,
  linkedPassages,
  passageOfMark,
  type ShownMark,
} from './notebookMarkDrawing';

interface NotebookMarkLayerProps {
  bookKey: string;
  view: FoliateView;
  session: NotebookSession;
  /** Black-and-white e-ink: marks are drawn at full strength. */
  isBwEink: boolean;
}

/** How much of a passage names its mark. */
const NAME_LENGTH = 60;

const shorten = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > NAME_LENGTH ? `${line.slice(0, NAME_LENGTH - 1)}…` : line;
};

/**
 * The marks of the passages linked from the notebooks, on the pages that are
 * open. They are drawn in the page, and a button over each one, which shows
 * once the keyboard reaches it, opens it like a tap does.
 */
export const NotebookMarkLayer: React.FC<NotebookMarkLayerProps> = ({
  bookKey,
  view,
  session,
  isBwEink,
}) => {
  const _ = useTranslation();
  const { records } = useSyncExternalStore(
    session.store.subscribe,
    session.store.getState,
    session.store.getState,
  );
  const passages = useMemo(() => linkedPassages(records), [records]);
  const passagesRef = useRef(passages);
  passagesRef.current = passages;
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [shown, setShown] = useState<ShownMark[]>([]);
  const [area, setArea] = useState<DOMRect | null>(null);

  const place = useCallback(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const box = layer.getBoundingClientRect();
    setArea(box);
    setShown(findShownMarks(view, passagesRef.current.keys(), box));
  }, [view]);

  const draw = useCallback(() => {
    drawNotebookMarks(view, passagesRef.current.keys(), {
      // The theme's own text color, which follows a theme change by itself.
      color: 'var(--color-base-content, currentColor)',
      opacity: isBwEink ? 1 : 0.75,
    });
    place();
  }, [view, isBwEink, place]);

  useEffect(draw, [draw, passages]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    // A page's overlays are there only once its document is set up.
    const later = (then: () => void) => () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(then, 0);
    };
    const onCreated = later(draw);
    const onMoved = later(place);
    const onShow = (event: Event) => {
      const target = passageOfMark((event as CustomEvent<{ value?: string }>).detail?.value);
      const passage = target ? passagesRef.current.get(target) : undefined;
      if (!target || !passage) return;
      useSectionNotebookStore
        .getState()
        .openNotebook(bookKey, passage.section, { kind: 'show', target });
    };
    view.addEventListener('create-overlay', onCreated);
    view.addEventListener('relocate', onMoved);
    view.addEventListener('show-annotation', onShow);
    window.addEventListener('resize', onMoved);
    return () => {
      if (timer) clearTimeout(timer);
      view.removeEventListener('create-overlay', onCreated);
      view.removeEventListener('relocate', onMoved);
      view.removeEventListener('show-annotation', onShow);
      window.removeEventListener('resize', onMoved);
    };
  }, [bookKey, view, draw, place]);

  const open = (target: string) => {
    const passage = passages.get(target);
    if (!passage) return;
    useSectionNotebookStore.getState().openNotebook(bookKey, passage.section, {
      kind: 'show',
      target,
    });
  };

  return (
    <div ref={layerRef} className='pointer-events-none absolute inset-0 z-[5]'>
      {area &&
        shown.map(({ target, rect }) => {
          const passage = passages.get(target);
          if (!passage) return null;
          return (
            <button
              key={target}
              type='button'
              data-notebook-mark-button=''
              aria-label={_('Open in the notebook: {{text}}', { text: shorten(passage.text) })}
              className='focus-visible:outline-base-content absolute rounded opacity-0 focus-visible:opacity-100 focus-visible:outline focus-visible:outline-2'
              style={{
                left: rect.left - area.left,
                top: rect.top - area.top,
                width: Math.max(rect.width, 24),
                height: Math.max(rect.height, 24),
              }}
              onFocus={place}
              onClick={() => open(target)}
            />
          );
        })}
    </div>
  );
};

/** The marks of a book's linked passages, once its view and notebooks are open. */
const NotebookMarks: React.FC<{ bookKey: string }> = ({ bookKey }) => {
  const view = useReaderStore((s) => s.viewStates[bookKey]?.view ?? null);
  const viewSettings = useReaderStore((s) => s.viewStates[bookKey]?.viewSettings);
  const bookHash = useBookDataStore((s) => s.getBookData(bookKey)?.book?.hash);
  const getSession = () => (bookHash ? getNotebookSession(bookHash) : undefined);
  const session = useSyncExternalStore(subscribeNotebookSessions, getSession, getSession);
  if (!view || !session) return null;
  return (
    <NotebookMarkLayer
      bookKey={bookKey}
      view={view}
      session={session}
      isBwEink={!!viewSettings?.isEink && !viewSettings.isColorEink}
    />
  );
};

export default NotebookMarks;
