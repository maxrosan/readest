import type React from 'react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { IconType } from 'react-icons';
import {
  RiArrowGoBackLine,
  RiArrowGoForwardLine,
  RiClipboardLine,
  RiCloseLine,
  RiCursorLine,
  RiDeleteBinLine,
  RiEraserLine,
  RiFileCopyLine,
  RiFullscreenExitLine,
  RiFullscreenLine,
  RiMarkPenLine,
  RiPaletteLine,
  RiPencilLine,
  RiText,
} from 'react-icons/ri';
import { useResponsiveSize } from '@/hooks/useResponsiveSize';
import { useTranslation } from '@/hooks/useTranslation';
import {
  DEFAULT_HANDWRITING_COLOR,
  DEFAULT_HANDWRITING_WIDTH,
  DEFAULT_MARKER_COLOR,
  DEFAULT_MARKER_WIDTH,
} from '@/services/handwriting/model';
import { NotebookDocument, type NotebookDocumentState } from '@/services/sectionNotebook/document';
import type { NotebookSession } from '@/services/sectionNotebook/session';
import type { NotebookStoreState } from '@/services/sectionNotebook/store';
import type { NotebookSyncStatus } from '@/services/sectionNotebook/sync';
import {
  NOTEBOOK_PAPERS,
  type NotebookPaper,
  type NotebookSection,
} from '@/services/sectionNotebook/types';
import { NOTEBOOK_MIN_HEIGHT, useSectionNotebookStore } from '@/store/sectionNotebookStore';
import HandwritingOptions from '../handwriting/HandwritingOptions';
import NotebookCanvas, { type NotebookTool } from './NotebookCanvas';
import { NOTEBOOK_INK, type NotebookTheme } from './notebookView';
import { notebookButtonSelector } from './SectionNotebookButton';

interface NotebookPanelProps {
  bookKey: string;
  session: NotebookSession;
  /** The section being read, which may not be the one whose notebook is open. */
  currentSection: NotebookSection | null;
  theme: NotebookTheme;
  /** Shows a passage of the book; false if its place can't be found. */
  goToPassage?: (cfi: string) => Promise<boolean>;
}

const TOOLS: { tool: NotebookTool; label: string; Icon: IconType }[] = [
  { tool: 'pen', label: 'Pen', Icon: RiPencilLine },
  { tool: 'marker', label: 'Marker', Icon: RiMarkPenLine },
  { tool: 'eraser', label: 'Eraser', Icon: RiEraserLine },
  { tool: 'select', label: 'Select', Icon: RiCursorLine },
  { tool: 'text', label: 'Text', Icon: RiText },
];

/** Where a paste lands below the top of what is visible, in units of the width. */
const PASTE_BELOW_TOP = 0.05;

const noSubscription = () => () => {};
const nothing = () => null;

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && ['TEXTAREA', 'INPUT', 'SELECT'].includes(target.tagName);

/**
 * The notebook of a section, with its tools. It saves what is written as it
 * goes, and once more and sends it when it closes.
 */
const NotebookPanel: React.FC<NotebookPanelProps> = ({
  bookKey,
  session,
  currentSection,
  theme,
  goToPassage,
}) => {
  const _ = useTranslation();
  const iconSize = useResponsiveSize(18);
  const panel = useSectionNotebookStore((s) => s.panels[bookKey]);
  const size = useSectionNotebookStore((s) => s.sizes[bookKey]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [doc, setDoc] = useState<NotebookDocument | null>(null);
  const [tool, setTool] = useState<NotebookTool>('pen');
  const [pen, setPen] = useState({ color: NOTEBOOK_INK, width: DEFAULT_HANDWRITING_WIDTH });
  const [marker, setMarker] = useState({
    color: DEFAULT_MARKER_COLOR,
    width: DEFAULT_MARKER_WIDTH,
  });
  const [isOptionsOpen, setOptionsOpen] = useState(false);
  const [isTooLong, setTooLong] = useState(false);
  const [passageNotice, setPassageNotice] = useState<'too-long' | 'lost' | null>(null);

  const { store, sync } = session;
  const storeState: NotebookStoreState = useSyncExternalStore(
    store.subscribe,
    store.getState,
    store.getState,
  );
  const syncStatus: NotebookSyncStatus = useSyncExternalStore(
    sync.subscribe,
    sync.getStatus,
    sync.getStatus,
  );
  const docState: NotebookDocumentState | null = useSyncExternalStore(
    doc?.subscribe ?? noSubscription,
    doc?.getState ?? nothing,
    doc?.getState ?? nothing,
  );

  const section = panel?.section;
  const sectionKey = section?.key;
  useEffect(() => {
    if (!section) return;
    const opened = new NotebookDocument(store, section);
    setDoc(opened);
    return () => opened.close();
    // A section is known by its key; its title may be told again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, sectionKey]);

  // What is left is saved and sent once the notebook is closed.
  useEffect(
    () => () => {
      void store.flush();
      void sync.sync();
    },
    [store, sync],
  );

  const region = useCallback(
    () => rootRef.current?.querySelector<HTMLElement>('[role="region"]') ?? null,
    [],
  );

  useEffect(() => {
    if (doc) region()?.focus({ preventScroll: true });
  }, [doc, region]);

  const editing = docState?.editing ?? null;
  useEffect(() => {
    if (!editing) setTooLong(false);
  }, [editing]);

  const request = panel?.request;
  const access = storeState.access;
  // Nothing can be added where nothing can be changed.
  useEffect(() => {
    if (request && access !== 'loading' && access !== 'ready') {
      useSectionNotebookStore.getState().finishRequest(bookKey, request.nonce);
    }
  }, [bookKey, request, access]);

  if (!panel || !section) return null;

  const isReady = storeState.access === 'ready';
  const hasSelection =
    !!docState && docState.selection.strokes.length + docState.selection.items.length > 0;

  const close = () => {
    useSectionNotebookStore.getState().closeNotebook(bookKey);
    document.querySelector<HTMLElement>(notebookButtonSelector(bookKey))?.focus();
  };

  const showBook = () => {
    if ((size?.height ?? 0) < NOTEBOOK_MIN_HEIGHT) close();
    else useSectionNotebookStore.getState().setNotebookMode(bookKey, 'split');
  };

  const openQuote = async (target: string) => {
    if (!goToPassage) return;
    setPassageNotice(null);
    if (!(await goToPassage(target))) {
      setPassageNotice('lost');
      return;
    }
    if (panel.mode === 'full') showBook();
  };

  const paste = () => {
    const scroller = region();
    if (!doc || !scroller) return;
    doc.paste(scroller.scrollTop / Math.max(1, scroller.clientWidth) + PASTE_BELOW_TOP);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (event.target instanceof HTMLTextAreaElement) {
        // Ends what is being typed; the next Escape closes the notebook.
        event.target.blur();
        region()?.focus({ preventScroll: true });
        return;
      }
      close();
      return;
    }
    if (!doc || isTyping(event.target)) return;
    const isMod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (isMod && key === 'z') {
      event.preventDefault();
      if (event.shiftKey) doc.redo();
      else doc.undo();
    } else if (isMod && key === 'y') {
      event.preventDefault();
      doc.redo();
    } else if ((event.key === 'Delete' || event.key === 'Backspace') && hasSelection) {
      event.preventDefault();
      doc.removeSelection();
    }
  };

  const ink = tool === 'marker' ? marker : pen;
  const button = 'btn btn-ghost h-9 min-h-9 w-9 shrink-0 p-0 disabled:bg-transparent';
  const chosenStyle = (isChosen: boolean): React.CSSProperties => ({
    borderStyle: isChosen ? 'solid' : 'none',
    borderWidth: isChosen ? 2 : 0,
    borderColor: 'currentColor',
  });
  const title = section.title || _('Untitled Section');
  const otherSection = currentSection && currentSection.key !== section.key ? currentSection : null;

  const saveText =
    storeState.save === 'failed'
      ? _("Couldn't save")
      : storeState.save === 'unsaved'
        ? _('Saving…')
        : _('Saved');
  const syncText = {
    off: _('On this device only'),
    waiting: _('Waiting to sync'),
    syncing: _('Syncing'),
    synced: _('Synced'),
    failed: _('Not synced'),
  }[syncStatus];
  const paperNames: Record<NotebookPaper, string> = {
    dots: _('Dots'),
    lines: _('Lines'),
    blank: _('Blank'),
  };

  return (
    <div
      ref={rootRef}
      className='text-base-content flex h-full w-full flex-col'
      onKeyDown={onKeyDown}
    >
      <div
        role='toolbar'
        aria-label={_('Notebook Tools')}
        className='border-base-300 relative flex flex-wrap items-center gap-1 border-b px-2 py-1'
      >
        <h2 className='mr-2 min-w-0 max-w-[30%] truncate text-sm font-semibold'>{title}</h2>
        {TOOLS.map(({ tool: value, label, Icon }) => (
          <button
            key={value}
            type='button'
            aria-label={_(label)}
            title={_(label)}
            aria-pressed={tool === value}
            disabled={!isReady}
            className={button}
            style={chosenStyle(tool === value)}
            onClick={() => {
              setTool(value);
              if (value !== 'pen' && value !== 'marker') setOptionsOpen(false);
            }}
          >
            <Icon size={iconSize} />
          </button>
        ))}
        {(tool === 'pen' || tool === 'marker') && (
          <button
            type='button'
            aria-label={_('Pen Options')}
            title={_('Pen Options')}
            aria-expanded={isOptionsOpen}
            disabled={!isReady}
            className={button}
            onClick={() => setOptionsOpen((open) => !open)}
          >
            <RiPaletteLine size={iconSize} />
          </button>
        )}
        <span className='bg-base-300 mx-1 h-6 w-px' aria-hidden='true' />
        <button
          type='button'
          aria-label={_('Undo')}
          title={_('Undo')}
          disabled={!docState?.canUndo}
          className={button}
          onClick={() => doc?.undo()}
        >
          <RiArrowGoBackLine size={iconSize} />
        </button>
        <button
          type='button'
          aria-label={_('Redo')}
          title={_('Redo')}
          disabled={!docState?.canRedo}
          className={button}
          onClick={() => doc?.redo()}
        >
          <RiArrowGoForwardLine size={iconSize} />
        </button>
        <button
          type='button'
          aria-label={_('Copy')}
          title={_('Copy')}
          disabled={!hasSelection}
          className={button}
          onClick={() => doc?.copySelection()}
        >
          <RiFileCopyLine size={iconSize} />
        </button>
        <button
          type='button'
          aria-label={_('Paste')}
          title={_('Paste')}
          disabled={!docState?.canPaste || !isReady}
          className={button}
          onClick={paste}
        >
          <RiClipboardLine size={iconSize} />
        </button>
        <button
          type='button'
          aria-label={_('Delete')}
          title={_('Delete')}
          disabled={!hasSelection || !isReady}
          className={button}
          onClick={() => doc?.removeSelection()}
        >
          <RiDeleteBinLine size={iconSize} />
        </button>
        <select
          aria-label={_('Paper')}
          title={_('Paper')}
          disabled={!isReady || !docState}
          className='select select-bordered select-sm eink-bordered h-9 min-h-9 shrink-0'
          value={docState?.content.paper ?? 'dots'}
          onChange={(event) => doc?.setPaper(event.target.value as NotebookPaper)}
        >
          {NOTEBOOK_PAPERS.map((paper) => (
            <option key={paper} value={paper}>
              {paperNames[paper]}
            </option>
          ))}
        </select>
        <div className='ml-auto flex items-center gap-1'>
          {otherSection && (
            <button
              type='button'
              className='btn btn-ghost btn-sm eink-bordered h-9 min-h-9 normal-case'
              onClick={() => useSectionNotebookStore.getState().openNotebook(bookKey, otherSection)}
            >
              {_('Open the notebook of {{name}}', {
                name: otherSection.title || _('Untitled Section'),
              })}
            </button>
          )}
          {panel.mode === 'split' ? (
            <button
              type='button'
              aria-label={_('Full Screen')}
              title={_('Full Screen')}
              className={button}
              onClick={() => useSectionNotebookStore.getState().setNotebookMode(bookKey, 'full')}
            >
              <RiFullscreenLine size={iconSize} />
            </button>
          ) : (
            <button
              type='button'
              aria-label={_('Show the Book')}
              title={_('Show the Book')}
              className={button}
              onClick={showBook}
            >
              <RiFullscreenExitLine size={iconSize} />
            </button>
          )}
          <button
            type='button'
            aria-label={_('Close Notebook')}
            title={_('Close Notebook')}
            className={button}
            onClick={close}
          >
            <RiCloseLine size={iconSize} />
          </button>
        </div>
        {isOptionsOpen && (tool === 'pen' || tool === 'marker') && (
          <div className='eink-bordered bg-base-100 border-base-300 absolute left-2 top-full z-10 rounded-lg border p-3 shadow-md'>
            <HandwritingOptions
              tool={tool}
              color={
                tool === 'pen' && pen.color === NOTEBOOK_INK ? DEFAULT_HANDWRITING_COLOR : ink.color
              }
              width={ink.width}
              onSelectColor={(color) => {
                if (tool === 'marker') setMarker((m) => ({ ...m, color }));
                // The default ink is the theme's text color, kept readable on any page.
                else
                  setPen((p) => ({
                    ...p,
                    color: color === DEFAULT_HANDWRITING_COLOR ? NOTEBOOK_INK : color,
                  }));
              }}
              onSelectWidth={(width) => {
                if (tool === 'marker') setMarker((m) => ({ ...m, width }));
                else setPen((p) => ({ ...p, width }));
              }}
            />
          </div>
        )}
      </div>
      <div className='flex flex-wrap items-center gap-2 px-3 py-1 text-xs'>
        <span role='status' className='flex gap-2'>
          <span>{saveText}</span>
          <span aria-hidden='true'>·</span>
          <span>{syncText}</span>
        </span>
        {storeState.save === 'failed' && (
          <button
            type='button'
            className='btn btn-ghost btn-xs eink-bordered h-8 min-h-8 normal-case'
            onClick={() => void store.flush()}
          >
            {_('Save Again')}
          </button>
        )}
        {syncStatus === 'failed' && (
          <button
            type='button'
            className='btn btn-ghost btn-xs eink-bordered h-8 min-h-8 normal-case'
            onClick={() => void sync.sync()}
          >
            {_('Sync Again')}
          </button>
        )}
      </div>
      {storeState.access === 'readonly' && (
        <p className='px-3 py-1 text-sm'>
          {_('Another window is editing these notebooks. Here they can only be read.')}
        </p>
      )}
      {storeState.access === 'unreadable' && (
        <p className='px-3 py-1 text-sm'>
          {_("These notebooks can't be read. Nothing in them was changed.")}
        </p>
      )}
      {passageNotice === 'lost' && (
        <p role='alert' className='px-3 py-1 text-sm'>
          {_("This passage wasn't found in the book. Its text is kept in the notebook.")}
        </p>
      )}
      {passageNotice === 'too-long' && (
        <p role='alert' className='px-3 py-1 text-sm'>
          {_('This passage is too long to be added. Select a shorter one.')}
        </p>
      )}
      {isTooLong && (
        <p role='alert' className='px-3 py-1 text-sm'>
          {_('This text is too long to be saved. Split it into smaller ones.')}
        </p>
      )}
      <div className='min-h-0 flex-1'>
        {doc && (
          <NotebookCanvas
            key={section.key}
            document={doc}
            tool={isReady ? tool : 'select'}
            color={tool === 'marker' ? marker.color : pen.color}
            width={ink.width}
            theme={theme}
            onTextTooLong={() => setTooLong(true)}
            request={access === 'ready' && doc.sectionKey === section.key ? request : null}
            onRequestDone={(nonce, isDone) => {
              setPassageNotice(request?.kind === 'quote' && !isDone ? 'too-long' : null);
              useSectionNotebookStore.getState().finishRequest(bookKey, nonce);
            }}
            onOpenQuote={(quote) => void openQuote(quote.target)}
          />
        )}
      </div>
    </div>
  );
};

export default NotebookPanel;
