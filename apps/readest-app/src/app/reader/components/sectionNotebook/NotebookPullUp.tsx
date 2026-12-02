import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { RiArrowUpLine } from 'react-icons/ri';
import { useTranslation } from '@/hooks/useTranslation';
import { hasVerticalPanning } from '@/app/reader/hooks/usePagination';
import {
  onTouchAbandoned,
  useTouchInterceptor,
  type TouchDetail,
} from '@/app/reader/hooks/useTouchInterceptor';
import {
  canPullNotebook,
  isCrosswise,
  isInSystemArea,
  NOTEBOOK_PULL_PREVIEW_PX,
  notebookPullThreshold,
  opensNotebook,
  pullTravel,
  showsPullPreview,
} from '@/app/reader/utils/notebookPullGesture';
import { readNotebooks } from '@/services/sectionNotebook/merge';
import { getNotebookSession } from '@/services/sectionNotebook/session';
import type { NotebookSection } from '@/services/sectionNotebook/types';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import { useThemeStore } from '@/store/themeStore';
import { useCurrentNotebookSection } from './useCurrentNotebookSection';

interface NotebookPullUpProps {
  bookKey: string;
  /** The page content, which the pull slides up. */
  slideRef: React.RefObject<HTMLDivElement | null>;
}

/** Below every other touch gesture: it never claims a move, only a release. */
const PRIORITY = -10;
/** The band that shows at the preview's start, in px. */
const PREVIEW_BAND_PX = 48;
/**
 * A preview no touch event came for this long is dropped: another gesture
 * claimed the touch, and its end never came here. A finger resting at the
 * threshold before it lifts takes far less.
 */
const STALE_MS = 10_000;

interface Preview {
  isPast: boolean;
  hasNotes: boolean;
}

const hasSelection = (bookKey: string): boolean => {
  const renderer = useReaderStore.getState().getView(bookKey)?.renderer;
  if (!renderer) return false;
  if (renderer.scrollLocked) return true;
  return renderer.getContents().some(({ doc }) => doc?.getSelection?.()?.isCollapsed === false);
};

const sectionHasNotes = (bookKey: string, section: NotebookSection | null): boolean => {
  const hash = useBookDataStore.getState().getBookData(bookKey)?.book?.hash;
  const session = hash ? getNotebookSession(hash) : undefined;
  if (!session || !section) return false;
  const content = readNotebooks(session.store.getState().records).notebooks.get(section.key);
  return !!content && content.strokes.length + content.texts.length + content.quotes.length > 0;
};

/**
 * Pulling the page up opens the notebook of the section being read. It
 * watches the reader's touches (iframe and margins alike) without claiming
 * them: a short swipe still shows or hides the bars, and only a release past
 * the threshold opens the notebook, in place of that.
 */
const NotebookPullUp: React.FC<NotebookPullUpProps> = ({ bookKey, slideRef }) => {
  const _ = useTranslation();
  const currentSection = useCurrentNotebookSection(bookKey);
  const sectionRef = useRef(currentSection);
  sectionRef.current = currentSection;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [isEink, setEink] = useState(false);
  const bandRef = useRef<HTMLDivElement | null>(null);
  const armed = useRef(false);
  const eink = useRef(false);
  const shown = useRef<Preview | null>(null);
  const offset = useRef(0);
  const frame = useRef<number | null>(null);
  const stale = useRef<ReturnType<typeof setTimeout> | null>(null);

  const draw = useCallback(() => {
    frame.current = null;
    const slide = slideRef.current;
    if (slide)
      slide.style.transform = offset.current ? `translate3d(0, ${-offset.current}px, 0)` : '';
    const band = bandRef.current;
    if (band && !eink.current) band.style.height = `${offset.current}px`;
  }, [slideRef]);

  const moveTo = useCallback(
    (px: number) => {
      offset.current = px;
      frame.current ??= requestAnimationFrame(draw);
    },
    [draw],
  );

  const reset = useCallback(() => {
    armed.current = false;
    if (stale.current) clearTimeout(stale.current);
    stale.current = null;
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    offset.current = 0;
    draw();
    if (shown.current) {
      shown.current = null;
      setPreview(null);
    }
  }, [draw]);

  useEffect(
    () =>
      onTouchAbandoned((key) => {
        if (key === bookKey) reset();
      }),
    [bookKey, reset],
  );
  useEffect(() => reset, [reset]);

  const start = (detail: TouchDetail): boolean => {
    reset();
    const notebooks = useSectionNotebookStore.getState();
    if (!notebooks.canOpenNotebook(bookKey) || notebooks.panels[bookKey]) return false;
    const reader = useReaderStore.getState();
    const viewSettings = reader.getViewSettings(bookKey);
    if (!viewSettings) return false;
    const isPaged = canPullNotebook({
      scrolled: !!viewSettings.scrolled,
      vertical: !!viewSettings.vertical,
      verticalPanning: hasVerticalPanning(reader.getView(bookKey), viewSettings),
    });
    if (!isPaged) return false;
    const viewportY = detail.touch.screenY - (window.screenY || 0);
    const bottomInset = useThemeStore.getState().safeAreaInsets?.bottom ?? 0;
    if (isInSystemArea(viewportY, window.innerHeight, bottomInset)) return false;
    if (hasSelection(bookKey)) return false;
    eink.current = !!viewSettings.isEink && !viewSettings.isColorEink;
    setEink(eink.current);
    armed.current = true;
    return false;
  };

  const move = ({ deltaX, deltaY }: TouchDetail): boolean => {
    if (isCrosswise(deltaX, deltaY) || hasSelection(bookKey)) {
      reset();
      return false;
    }
    const travel = pullTravel(deltaX, deltaY);
    const bookHeight = useSectionNotebookStore.getState().sizes[bookKey]?.height ?? 0;
    if (stale.current) clearTimeout(stale.current);
    stale.current = setTimeout(reset, STALE_MS);
    if (!showsPullPreview(travel)) {
      if (shown.current) {
        shown.current = null;
        setPreview(null);
      }
      if (offset.current) moveTo(0);
      return false;
    }
    const isPast = travel >= notebookPullThreshold(bookHeight);
    if (!shown.current || shown.current.isPast !== isPast) {
      shown.current = {
        isPast,
        hasNotes: shown.current?.hasNotes ?? sectionHasNotes(bookKey, sectionRef.current),
      };
      setPreview(shown.current);
    }
    // On black-and-white e-ink nothing moves (ghosting, slow refresh).
    if (!eink.current) {
      moveTo(Math.min(travel - NOTEBOOK_PULL_PREVIEW_PX + PREVIEW_BAND_PX, bookHeight / 3));
    }
    return false;
  };

  const end = ({ deltaX, deltaY }: TouchDetail): boolean => {
    const bookHeight = useSectionNotebookStore.getState().sizes[bookKey]?.height ?? 0;
    const section = sectionRef.current;
    const opens = opensNotebook(deltaX, deltaY, bookHeight) && !hasSelection(bookKey) && !!section;
    reset();
    if (!opens) return false;
    // Claiming the release keeps the bars as they are.
    return useSectionNotebookStore.getState().openNotebook(bookKey, section);
  };

  useTouchInterceptor(
    `notebook-pull-${bookKey}`,
    (key, detail) => {
      if (key !== bookKey) return false;
      if (detail.phase === 'start') return start(detail);
      if (!armed.current) return false;
      if (detail.phase === 'move') return move(detail);
      if (detail.phase === 'end') return end(detail);
      reset();
      return false;
    },
    PRIORITY,
  );

  if (!preview) return null;
  return (
    <div
      ref={bandRef}
      data-notebook-pull=''
      className='bg-base-200 text-base-content eink-bordered pointer-events-none absolute inset-x-0 bottom-0 z-20 flex flex-col items-center justify-center gap-0.5 overflow-hidden text-sm'
      style={{
        height: isEink ? PREVIEW_BAND_PX : offset.current,
        minHeight: isEink ? PREVIEW_BAND_PX : undefined,
        transitionProperty: 'height',
        transitionDuration: '0s',
      }}
    >
      <span className='flex items-center gap-1.5'>
        <RiArrowUpLine aria-hidden />
        <span>
          {preview.isPast ? _('Release to open the notebook') : _('Pull up to open the notebook')}
        </span>
      </span>
      {preview.hasNotes && <span className='text-xs'>{_('This section has notes')}</span>}
    </div>
  );
};

export default NotebookPullUp;
