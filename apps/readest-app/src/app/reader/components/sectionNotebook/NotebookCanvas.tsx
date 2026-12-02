import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { RiLink } from 'react-icons/ri';
import tinycolor from 'tinycolor2';
import { useTranslation } from '@/hooks/useTranslation';
import { roundPoints, simplifyPoints, type InkPoint } from '@/services/handwriting/model';
import { PointerHandwritingBackend } from '@/services/handwriting/pointerBackend';
import { renderStrokes } from '@/services/handwriting/renderer';
import type { NotebookDocument } from '@/services/sectionNotebook/document';
import {
  boundsOfPoints,
  isBoxInside,
  joinBounds,
  overlaps,
  strokeBounds,
  strokesAlong,
  strokesInside,
  type Bounds,
} from '@/services/sectionNotebook/geometry';
import type { NotebookStroke, QuoteItem, TextItem } from '@/services/sectionNotebook/types';
import type { NotebookRequest } from '@/store/sectionNotebookStore';
import {
  TEXT_LAYER_WIDTH,
  VERSION_GAP,
  placeVersions,
  shownColor,
  shownMarkerColor,
  type NotebookTheme,
} from './notebookView';

export type { NotebookTheme };
export type NotebookTool = 'pen' | 'marker' | 'eraser' | 'select' | 'text';

interface NotebookCanvasProps {
  document: NotebookDocument;
  tool: NotebookTool;
  /** The color of new ink and text, or `ink` for the theme's text color. */
  color: string;
  /** The width of new strokes, in units of the notebook's width. */
  width: number;
  theme: NotebookTheme;
  /** Text that can't be saved whole is refused, never cut: this tells the person. */
  onTextTooLong?: () => void;
  /** Done once what is in the notebook has been laid out, then told with `onRequestDone`. */
  request?: (NotebookRequest & { nonce: number }) | null;
  /** `isDone` is false for a passage too long to add, or one the notebook doesn't have. */
  onRequestDone?: (nonce: number, isDone: boolean) => void;
  /** The link of a passage was followed. */
  onOpenQuote?: (quote: QuoteItem) => void;
}

// Sizes below are in units of the notebook's width.
const ERASER_RADIUS = 0.012;
/** A selection line shorter than this is a tap on one thing. */
const TAP = 0.01;
const NEW_TEXT_WIDTH = 0.5;
/** Room left to write below everything, as a share of the visible height. */
const ROOM_BELOW = 1;
/** Spacing of the dots and lines of the paper. */
const RULE = 0.04;
/** Where a passage is added: its side margins, and the room above it. */
const QUOTE_X = 0.05;
const QUOTE_GAP = 0.05;
/** Room left above an item that is scrolled to, as a share of the visible height. */
const ABOVE_SHOWN = 0.2;
/** Room for the notice under two versions of a text. */
const NOTICE_HEIGHT = 0.05;

type Gesture =
  | { kind: 'ink'; points: InkPoint[] }
  | { kind: 'erase'; last: InkPoint | null }
  | { kind: 'lasso'; points: InkPoint[] }
  | { kind: 'drag'; from: InkPoint; dx: number; dy: number };

type Placed = TextItem | QuoteItem;

const TEXT_STYLE: React.CSSProperties = {
  position: 'absolute',
  margin: 0,
  padding: 0,
  border: 0,
  fontFamily: "'Inter', ui-sans-serif, system-ui, sans-serif",
  fontSize: 20,
  lineHeight: 1.5,
  whiteSpace: 'pre-wrap',
  overflowWrap: 'break-word',
  background: 'transparent',
};

/**
 * A section's notebook: text, pen and marker anywhere on paper that grows
 * downwards. Everything is placed in units of its width, and text is laid
 * out at TEXT_LAYER_WIDTH and scaled, so a notebook looks the same at any
 * width. Only the part near what is visible is drawn.
 */
const NotebookCanvas: React.FC<NotebookCanvasProps> = ({
  document: doc,
  tool,
  color,
  width,
  theme,
  onTextTooLong,
  request,
  onRequestDone,
  onOpenQuote,
}) => {
  const _ = useTranslation();
  const { content, selection, editing } = useSyncExternalStore(
    doc.subscribe,
    doc.getState,
    doc.getState,
  );
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const inkRef = useRef<HTMLCanvasElement | null>(null);
  const liveRef = useRef<HTMLCanvasElement | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const [view, setView] = useState({ width: 0, height: 0 });
  /** The part of the notebook the canvases cover, in px from its top. */
  const [drawn, setDrawn] = useState({ top: 0, height: 0 });
  /** The height of each text and quote, in units of the notebook's width. */
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map());
  const [drag, setDrag] = useState<{ dx: number; dy: number } | null>(null);
  const gesture = useRef<Gesture | null>(null);
  /** Where the text being typed in is shown, while it is one of two versions. */
  const held = useRef<number | null>(null);
  const lastShownY = useRef<ReadonlyMap<string, number>>(new Map());
  const backend = useMemo(() => new PointerHandwritingBackend(), []);

  const W = view.width;
  const scale = W / TEXT_LAYER_WIDTH;

  const colors = useMemo(() => {
    const known = new Map<string, string>();
    return (stored: string, isMarker = false) => {
      const key = `${isMarker}:${stored}`;
      let shown = known.get(key);
      if (shown === undefined) {
        shown = isMarker ? shownMarkerColor(stored, theme) : shownColor(stored, theme);
        known.set(key, shown);
      }
      return shown;
    };
  }, [theme]);

  const placed: Placed[] = useMemo(
    () => [...content.texts, ...content.quotes],
    [content.texts, content.quotes],
  );

  if (!editing) held.current = null;
  else held.current ??= lastShownY.current.get(editing.id ?? '') ?? editing.item.y;
  const heldY = held.current;
  const editingId = editing?.id;
  /** Where versions of a text are shown, when that isn't where they were saved. */
  const shownY = useMemo(() => {
    const boxes = new Map(
      placed.map((item) => [
        item.id,
        { x: item.x, y: item.y, width: item.width, height: heights.get(item.id) ?? 0 },
      ]),
    );
    return placeVersions(
      content.versions,
      boxes,
      editingId && heldY !== null ? { id: editingId, y: heldY } : undefined,
    );
  }, [placed, heights, content.versions, editingId, heldY]);
  lastShownY.current = shownY;
  const topOf = (item: Placed) => shownY.get(item.id) ?? item.y;

  /** Under each set of versions, a notice that there are two. */
  const notices = content.versions.flatMap((group) => {
    const items = placed.filter(({ id }) => group.includes(id));
    if (items.length < 2) return [];
    return [
      {
        key: group.join(),
        x: Math.min(...items.map(({ x }) => x)),
        y:
          Math.max(...items.map((item) => topOf(item) + (heights.get(item.id) ?? 0))) +
          VERSION_GAP / 2,
      },
    ];
  });

  const bottom = useMemo(() => {
    let lowest = 0;
    for (const stroke of content.strokes) lowest = Math.max(lowest, strokeBounds(stroke).bottom);
    for (const item of placed) {
      lowest = Math.max(lowest, (shownY.get(item.id) ?? item.y) + (heights.get(item.id) ?? 0));
    }
    if (editing) {
      const { y, id } = editing.item;
      lowest = Math.max(lowest, (heldY ?? y) + (heights.get(id) ?? 0));
    }
    return content.versions.length ? lowest + NOTICE_HEIGHT : lowest;
  }, [content.strokes, content.versions, placed, heights, editing, shownY, heldY]);

  const selectedStrokes = useMemo(() => new Set(selection.strokes), [selection.strokes]);
  const selectedItems = useMemo(() => new Set(selection.items), [selection.items]);
  const selectionBounds = useMemo(
    () =>
      joinBounds([
        ...content.strokes.filter(({ id }) => selectedStrokes.has(id)).map(strokeBounds),
        ...placed
          .filter(({ id }) => selectedItems.has(id))
          .map((item) => {
            const top = shownY.get(item.id) ?? item.y;
            return {
              left: item.x,
              top,
              right: item.x + item.width,
              bottom: top + (heights.get(item.id) ?? 0),
            };
          }),
      ]),
    [content.strokes, placed, selectedStrokes, selectedItems, heights, shownY],
  );

  // What the pointer handlers need, as of the last render.
  const latest = useRef({
    tool,
    color,
    width,
    W,
    drawn,
    content,
    placed,
    heights,
    selectionBounds,
    selectedStrokes,
    colors,
    shownY,
  });
  latest.current = {
    tool,
    color,
    width,
    W,
    drawn,
    content,
    placed,
    heights,
    selectionBounds,
    selectedStrokes,
    colors,
    shownY,
  };

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const measure = () =>
      setView((last) =>
        last.width === scroller.clientWidth && last.height === scroller.clientHeight
          ? last
          : { width: scroller.clientWidth, height: scroller.clientHeight },
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  /** Covers what is visible and half of it again above and below. */
  const coverVisible = (force = false) => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const { scrollTop, clientHeight } = scroller;
    setDrawn((last) => {
      const isCovered =
        last.height === clientHeight * 2 &&
        scrollTop >= last.top &&
        scrollTop + clientHeight <= last.top + last.height;
      if (isCovered && !force) return last;
      return {
        top: Math.max(0, Math.round(scrollTop - clientHeight / 2)),
        height: clientHeight * 2,
      };
    });
  };
  useLayoutEffect(() => coverVisible(true), [view]);

  // Text and quotes are measured where they are laid out, before scaling.
  useLayoutEffect(() => {
    const layer = layerRef.current;
    if (!layer) return;
    const found = new Map<string, number>();
    for (const box of layer.querySelectorAll<HTMLElement>('[data-notebook-id]')) {
      found.set(box.dataset['notebookId']!, box.offsetHeight / TEXT_LAYER_WIDTH);
    }
    setHeights((last) =>
      last.size === found.size && [...found].every(([id, h]) => last.get(id) === h) ? last : found,
    );
  });

  const toShown = (stroke: NotebookStroke): NotebookStroke => ({
    ...stroke,
    color: colors(stroke.color, stroke.tool === 'marker'),
  });

  useLayoutEffect(() => {
    const canvas = inkRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !W || !drawn.height) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(drawn.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const visible = {
      left: 0,
      right: 1,
      top: drawn.top / W,
      bottom: (drawn.top + drawn.height) / W,
    };
    const strokes = content.strokes
      .filter(
        (stroke) =>
          !(drag && selectedStrokes.has(stroke.id)) && overlaps(strokeBounds(stroke), visible),
      )
      .map(toShown);
    renderStrokes(ctx, strokes, { left: 0, top: -drawn.top, width: W, height: W });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [content.strokes, drawn, W, colors, drag, selectedStrokes]);

  /** Draws what is being drawn or moved, over the rest. */
  const drawLive = (moved?: { dx: number; dy: number }) => {
    const canvas = liveRef.current;
    const ctx = canvas?.getContext('2d');
    const { W, drawn, content, selectedStrokes, colors, color, width, tool } = latest.current;
    if (!canvas || !ctx || !W) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(drawn.height * dpr)) {
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(drawn.height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, drawn.height);
    const rect = { left: 0, top: -drawn.top, width: W, height: W };
    const now = gesture.current;
    if (now?.kind === 'ink' && now.points.length) {
      const isMarker = tool === 'marker';
      renderStrokes(
        ctx,
        [
          {
            id: '',
            color: colors(color, isMarker),
            width,
            ...(isMarker ? { tool: 'marker' as const } : {}),
            points: now.points,
          },
        ],
        rect,
        false,
      );
    } else if (now?.kind === 'lasso' && now.points.length > 1) {
      ctx.save();
      ctx.setLineDash([6, 4]);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = colors('ink');
      ctx.beginPath();
      for (const [x, y] of now.points) ctx.lineTo(x * W, y * W - drawn.top);
      ctx.stroke();
      ctx.restore();
    } else if (moved) {
      const strokes = content.strokes
        .filter(({ id }) => selectedStrokes.has(id))
        .map((stroke) => ({
          ...stroke,
          color: colors(stroke.color, stroke.tool === 'marker'),
          points: stroke.points.map(
            ([x, y, pressure]): InkPoint =>
              pressure === undefined
                ? [x + moved.dx, y + moved.dy]
                : [x + moved.dx, y + moved.dy, pressure],
          ),
        }));
      renderStrokes(ctx, strokes, rect, false);
    }
  };

  const selectAround = (path: InkPoint[]) => {
    const { content, placed, heights, shownY } = latest.current;
    const box = (item: Placed): Bounds => {
      const top = shownY.get(item.id) ?? item.y;
      return {
        left: item.x,
        top,
        right: item.x + item.width,
        bottom: top + (heights.get(item.id) ?? 0),
      };
    };
    const { left, top, right, bottom } = boundsOfPoints(path);
    if (right - left < TAP && bottom - top < TAP) {
      const [x, y] = path[0]!;
      const item = placed.findLast((one) => {
        const b = box(one);
        return x >= b.left && x <= b.right && y >= b.top && y <= b.bottom;
      });
      const stroke = item ? undefined : strokesAlong(content.strokes, [[x, y]], TAP).at(-1);
      doc.select({ strokes: stroke ? [stroke.id] : [], items: item ? [item.id] : [] });
      return;
    }
    doc.select({
      strokes: strokesInside(content.strokes, path).map(({ id }) => id),
      items: placed.filter((item) => isBoxInside(box(item), path)).map(({ id }) => id),
    });
  };

  const isInsideSelection = ([x, y]: InkPoint) => {
    const bounds = latest.current.selectionBounds;
    return (
      !!bounds &&
      x >= bounds.left - TAP &&
      x <= bounds.right + TAP &&
      y >= bounds.top - TAP &&
      y <= bounds.bottom + TAP
    );
  };

  useEffect(() => {
    const scroller = scrollerRef.current;
    backend.onPan((_dx, dy) => {
      if (scroller) scroller.scrollTop -= dy;
    });
    backend.onBatch((points, kind, erase) => {
      const { tool, color, width } = latest.current;
      let now = gesture.current;
      if (!now && kind !== 'cancel') {
        const first = points[0];
        if (erase || tool === 'eraser') now = { kind: 'erase', last: null };
        else if (tool === 'pen' || tool === 'marker') now = { kind: 'ink', points: [] };
        else if (tool === 'select' && first) {
          now = isInsideSelection(first)
            ? { kind: 'drag', from: first, dx: 0, dy: 0 }
            : { kind: 'lasso', points: [] };
        }
        gesture.current = now;
      }
      if (!now) return;
      const isOver = kind !== 'move';
      if (now.kind === 'erase') {
        const path = now.last ? [now.last, ...points] : points;
        if (path.length && kind !== 'cancel') doc.erase(path, ERASER_RADIUS);
        now.last = points.at(-1) ?? now.last;
        if (isOver) doc.endErase();
      } else if (now.kind === 'ink') {
        now.points.push(...points);
        if (kind === 'end' && now.points.length) {
          doc.addStroke({
            color,
            width,
            ...(tool === 'marker' ? { tool: 'marker' as const } : {}),
            points: roundPoints(simplifyPoints(now.points)),
          });
        }
      } else if (now.kind === 'lasso') {
        now.points.push(...points);
        if (kind === 'end' && now.points.length) selectAround(now.points);
      } else {
        // The last batch may have no points: the move is where the pointer was last.
        const to = points.at(-1);
        const { shownY } = latest.current;
        if (to) [now.dx, now.dy] = doc.limitMove(to[0] - now.from[0], to[1] - now.from[1], shownY);
        if (kind === 'end') doc.moveSelection(now.dx, now.dy, shownY);
        else if (kind === 'move') {
          setDrag({ dx: now.dx, dy: now.dy });
          drawLive({ dx: now.dx, dy: now.dy });
        }
      }
      if (isOver) {
        gesture.current = null;
        setDrag(null);
        drawLive();
      } else if (now.kind !== 'drag') {
        drawLive();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [backend, doc]);

  useEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    backend.attach(
      el,
      (x, y) => {
        const rect = el.getBoundingClientRect();
        const w = rect.width || 1;
        return [(x - rect.left) / w, Math.max(0, (y - rect.top) / w)];
      },
      { eraserOnly: tool === 'text' },
    );
    return () => backend.detach();
  }, [backend, tool]);

  useEffect(() => {
    if (tool !== 'text') doc.finishText();
  }, [doc, tool]);

  /** Where to scroll to once the page has grown to hold it, in units of the width. */
  const scrollTarget = useRef<number | null>(null);
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const y = scrollTarget.current;
    if (!scroller || y === null) return;
    scrollTarget.current = null;
    scroller.scrollTop = Math.max(0, y * W - scroller.clientHeight * ABOVE_SHOWN);
  });

  const isLaidOut = W > 0 && placed.every(({ id }) => heights.has(id));
  useEffect(() => {
    if (!request || !isLaidOut) return;
    const scrollTo = (y: number) => {
      scrollTarget.current = y;
    };
    const focusLink = (id: string) =>
      layerRef.current
        ?.querySelector<HTMLElement>(`[data-notebook-id="${id}"] [data-notebook-quote-link]`)
        ?.focus({ preventScroll: true });
    if (request.kind === 'quote') {
      const isEmpty = !placed.length && !content.strokes.length;
      const y = isEmpty ? QUOTE_GAP : bottom + QUOTE_GAP;
      const isAdded = doc.addQuote({
        text: request.text,
        target: request.target,
        x: QUOTE_X,
        y,
        width: 1 - 2 * QUOTE_X,
      });
      if (isAdded) scrollTo(y);
      onRequestDone?.(request.nonce, isAdded);
    } else {
      const quote = content.quotes.findLast(({ target }) => target === request.target);
      if (quote) {
        doc.select({ strokes: [], items: [quote.id] });
        scrollTo(topOf(quote));
        focusLink(quote.id);
      }
      onRequestDone?.(request.nonce, !!quote);
    }
    // Done once for each request, with what is laid out then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.nonce, isLaidOut]);

  // A box being typed in grows with its text.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.style.height = 'auto';
    editor.style.height = `${editor.scrollHeight}px`;
  }, [editing?.item.text, editing?.item.width]);

  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const page = pageRef.current;
    if (tool !== 'text' || !page || !W) return;
    const target = e.target as HTMLElement;
    if (target.closest('textarea, [data-notebook-quote]')) return;
    const text = target.closest<HTMLElement>('[data-notebook-text]');
    if (text) {
      doc.editText(text.dataset['notebookId']!);
      return;
    }
    const rect = page.getBoundingClientRect();
    const x = Math.min(0.9, Math.max(0, (e.clientX - rect.left) / W));
    const y = Math.max(0, (e.clientY - rect.top) / W);
    doc.startText({ x, y, width: Math.min(NEW_TEXT_WIDTH, 1 - x), color });
  };

  const onType = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    if (!doc.setText(e.target.value)) onTextTooLong?.();
  };

  const rule = Math.max(4, RULE * W);
  const mark = theme.isBwEink ? theme.fg : tinycolor(theme.fg).setAlpha(0.28).toRgbString();
  const paper: React.CSSProperties =
    content.paper === 'dots'
      ? {
          backgroundImage: `radial-gradient(circle, ${mark} 1px, transparent 1.5px)`,
          backgroundSize: `${rule}px ${rule}px`,
        }
      : content.paper === 'lines'
        ? {
            backgroundImage: `linear-gradient(to bottom, transparent ${rule - 1}px, ${mark} ${rule - 1}px)`,
            backgroundSize: `100% ${rule}px`,
          }
        : {};

  const moved = (id: string) =>
    drag && selectedItems.has(id)
      ? `translate(${drag.dx * TEXT_LAYER_WIDTH}px, ${drag.dy * TEXT_LAYER_WIDTH}px)`
      : undefined;
  const outline = (id: string) => (selectedItems.has(id) ? `2px dashed ${theme.fg}` : undefined);
  const at = (item: Placed): React.CSSProperties => ({
    ...TEXT_STYLE,
    left: item.x * TEXT_LAYER_WIDTH,
    top: topOf(item) * TEXT_LAYER_WIDTH,
    width: item.width * TEXT_LAYER_WIDTH,
    transform: moved(item.id),
    outline: outline(item.id),
    outlineOffset: 4,
  });

  const frame = selectionBounds && {
    left: (selectionBounds.left + (drag?.dx ?? 0)) * W - 6,
    top: (selectionBounds.top + (drag?.dy ?? 0)) * W - 6,
    width: (selectionBounds.right - selectionBounds.left) * W + 12,
    height: (selectionBounds.bottom - selectionBounds.top) * W + 12,
  };

  return (
    <div
      ref={scrollerRef}
      role='region'
      aria-label={_('Notebook')}
      // Focusable, so the keyboard reaches its scrolling and shortcuts.
      tabIndex={0}
      // What is written is never mirrored, whatever the interface direction.
      dir='ltr'
      className='relative h-full w-full overflow-y-auto overflow-x-hidden'
      style={{ overscrollBehavior: 'contain' }}
      onScroll={() => coverVisible()}
    >
      <div
        ref={pageRef}
        data-testid='notebook-page'
        className='relative w-full overflow-hidden'
        style={{
          height: Math.max(view.height, bottom * W + view.height * ROOM_BELOW),
          backgroundColor: theme.bg,
          touchAction: tool === 'text' ? 'pan-y' : 'none',
          cursor: tool === 'text' ? 'text' : 'crosshair',
          userSelect: tool === 'text' ? undefined : 'none',
          ...paper,
        }}
        onClick={onClick}
      >
        <canvas
          ref={inkRef}
          data-testid='notebook-ink'
          className='pointer-events-none absolute left-0'
          style={{ top: drawn.top, width: W, height: drawn.height }}
        />
        <div
          ref={layerRef}
          className='absolute left-0 top-0'
          style={{
            width: TEXT_LAYER_WIDTH,
            transform: `scale(${scale})`,
            transformOrigin: '0 0',
          }}
        >
          {content.quotes.map((quote) => (
            <blockquote
              key={quote.id}
              dir='auto'
              data-notebook-id={quote.id}
              data-notebook-quote=''
              style={{
                ...at(quote),
                color: colors('ink'),
                fontStyle: 'italic',
                borderInlineStart: `4px solid ${colors('ink')}`,
                paddingInlineStart: 12,
              }}
            >
              {quote.text}
              <QuoteLink
                label={_('Go to the passage in the book')}
                onOpen={() => onOpenQuote?.(quote)}
              />
            </blockquote>
          ))}
          {content.texts
            .filter(({ id }) => id !== editing?.id)
            .map((text) => (
              <div
                key={text.id}
                dir='auto'
                data-notebook-id={text.id}
                data-notebook-text=''
                style={{ ...at(text), color: colors(text.color) }}
              >
                {text.text}
              </div>
            ))}
          {notices.map(({ key, x, y }) => (
            <div
              key={key}
              role='note'
              style={{
                ...TEXT_STYLE,
                left: x * TEXT_LAYER_WIDTH,
                top: y * TEXT_LAYER_WIDTH,
                fontSize: 15,
                fontStyle: 'italic',
                color: colors('ink'),
              }}
            >
              {_("Edited on two devices. Delete the version you don't want.")}
            </div>
          ))}
          {editing && (
            <textarea
              ref={editorRef}
              // eslint-disable-next-line jsx-a11y/no-autofocus
              autoFocus
              rows={1}
              dir='auto'
              aria-label={_('Notebook text')}
              data-notebook-id={editing.item.id}
              value={editing.item.text}
              onChange={onType}
              onBlur={() => doc.finishText()}
              style={{
                ...TEXT_STYLE,
                left: editing.item.x * TEXT_LAYER_WIDTH,
                top: (heldY ?? editing.item.y) * TEXT_LAYER_WIDTH,
                width: editing.item.width * TEXT_LAYER_WIDTH,
                color: colors(editing.item.color),
                resize: 'none',
                overflow: 'hidden',
                outline: `1px solid ${theme.fg}`,
                outlineOffset: 4,
              }}
            />
          )}
        </div>
        <canvas
          ref={liveRef}
          className='pointer-events-none absolute left-0'
          style={{ top: drawn.top, width: W, height: drawn.height }}
        />
        {frame && (
          <div
            aria-hidden
            className='pointer-events-none absolute'
            style={{ ...frame, border: `2px dashed ${theme.fg}` }}
          />
        )}
      </div>
    </div>
  );
};

export default NotebookCanvas;

/**
 * The link of a passage. It works with every tool: a touch on it is never
 * taken as writing.
 */
const QuoteLink: React.FC<{ label: string; onOpen: () => void }> = ({ label, onOpen }) => {
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const button = ref.current;
    if (!button) return;
    // Before the page's own listener, which would start a stroke.
    const keep = (e: Event) => e.stopPropagation();
    button.addEventListener('pointerdown', keep);
    return () => button.removeEventListener('pointerdown', keep);
  }, []);
  return (
    <button
      ref={ref}
      type='button'
      data-notebook-quote-link=''
      aria-label={label}
      title={label}
      className='ms-2 inline-flex items-center rounded align-middle'
      style={{ color: 'inherit', fontStyle: 'normal', padding: 4, minWidth: 32, minHeight: 32 }}
      onClick={(e) => {
        e.stopPropagation();
        onOpen();
      }}
    >
      <RiLink aria-hidden size={20} />
    </button>
  );
};
