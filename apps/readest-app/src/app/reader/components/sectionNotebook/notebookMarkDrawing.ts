import { readNotebooks } from '@/services/sectionNotebook/merge';
import type { NotebookRecord, NotebookSection } from '@/services/sectionNotebook/types';
import type { FoliateView } from '@/types/view';

/**
 * The value of a notebook mark in a page's overlays. It is never a booknote:
 * a click on it doesn't open a highlight or a note, and highlights and notes
 * at the same place keep their own overlays.
 */
export const NOTEBOOK_MARK_PREFIX = 'foliate-notebook:';

export const notebookMarkValue = (cfi: string): string => `${NOTEBOOK_MARK_PREFIX}${cfi}`;

/** The passage a mark is for, or null for any other overlay. */
export const passageOfMark = (value: string | undefined): string | null =>
  value?.startsWith(NOTEBOOK_MARK_PREFIX) ? value.slice(NOTEBOOK_MARK_PREFIX.length) : null;

/** A place of the book with notebook items linked to it: the latest one opens. */
export interface LinkedPassage {
  target: string;
  section: NotebookSection;
  text: string;
  count: number;
}

/** Every place linked from a notebook, with its latest item. */
export const linkedPassages = (records: NotebookRecord[]): Map<string, LinkedPassage> => {
  const latest = new Map<string, LinkedPassage & { createdAt: number }>();
  for (const content of readNotebooks(records).notebooks.values()) {
    for (const quote of content.quotes) {
      const last = latest.get(quote.target);
      const count = (last?.count ?? 0) + 1;
      // A notebook's quotes come in the order they were added: a later one wins a tie.
      if (!last || quote.createdAt >= last.createdAt) {
        latest.set(quote.target, {
          target: quote.target,
          section: content.section,
          text: quote.text,
          createdAt: quote.createdAt,
          count,
        });
      } else {
        last.count = count;
      }
    }
  }
  return new Map([...latest].map(([target, { createdAt: _c, ...passage }]) => [target, passage]));
};

const SVG = 'http://www.w3.org/2000/svg';
/** The side of a mark, in CSS px of the page. */
export const NOTEBOOK_MARK_SIZE = 18;

interface MarkRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Where the mark of a passage goes: over the start of its first line. */
export const markBox = (first: MarkRect, size = NOTEBOOK_MARK_SIZE): MarkRect => {
  const left = first.left - size * 0.6;
  const top = first.top - size * 0.75;
  return { left, top, right: left + size, bottom: top + size };
};

/**
 * Draws the mark of a passage: a small notebook. Its only hit area is itself,
 * so the passage's text stays free for highlights and notes.
 */
export const drawNotebookMark = (
  rects: MarkRect[],
  { color = 'currentColor', opacity = 0.75 }: { color?: string; opacity?: number } = {},
): SVGGElement => {
  const g = document.createElementNS(SVG, 'g');
  g.setAttribute('data-notebook-mark', '');
  g.style.opacity = String(opacity);
  if (!rects.length) return g;
  rects.splice(1);
  const box = markBox(rects[0]!);
  Object.assign(rects[0]!, box);
  const s = NOTEBOOK_MARK_SIZE;
  const { left: x, top: y } = box;
  const cover = document.createElementNS(SVG, 'rect');
  for (const [name, value] of Object.entries({
    x: x + s * 0.15,
    y: y + s * 0.05,
    width: s * 0.7,
    height: s * 0.9,
    rx: s * 0.1,
    fill: 'none',
    stroke: color,
    'stroke-width': 1.5,
  })) {
    cover.setAttribute(name, String(value));
  }
  g.append(cover);
  for (const line of [0.35, 0.55, 0.75]) {
    const rule = document.createElementNS(SVG, 'line');
    for (const [name, value] of Object.entries({
      x1: x + s * 0.32,
      x2: x + s * 0.72,
      y1: y + s * line,
      y2: y + s * line,
      stroke: color,
      'stroke-width': 1.5,
    })) {
      rule.setAttribute(name, String(value));
    }
    g.append(rule);
  }
  return g;
};

interface OverlayerLike {
  add: (value: string, range: Range, draw: unknown, opts?: unknown) => void;
  remove: (value: string) => void;
}

interface Content {
  index?: number;
  doc?: Document;
  overlayer?: OverlayerLike;
}

/** A mark on a page that shows, with where it is in the window. */
export interface ShownMark {
  target: string;
  /** In CSS px of the window. */
  rect: { left: number; top: number; width: number; height: number };
}

/** The marks drawn in each page document, so the ones no longer linked are taken away. */
const drawnByDoc = new WeakMap<Document, Set<string>>();

const rangeOf = (view: Pick<FoliateView, 'resolveCFI'>, cfi: string, content: Content) => {
  try {
    const { index, anchor } = view.resolveCFI(cfi);
    if (index !== content.index || !content.doc) return null;
    const range: unknown = anchor(content.doc);
    // A page's range comes from its own frame: not an instance of this window's Range.
    return range && typeof (range as Range).getClientRects === 'function' ? (range as Range) : null;
  } catch {
    return null;
  }
};

/**
 * Draws the mark of each linked passage on the pages that are open, and
 * takes away those of passages no longer linked. Drawn on the page's own
 * overlays, it moves with the text when the page turns or the font changes.
 */
export const drawNotebookMarks = (
  view: Pick<FoliateView, 'resolveCFI' | 'renderer'>,
  targets: Iterable<string>,
  options: { color: string; opacity: number },
): void => {
  const wanted = [...targets];
  for (const content of view.renderer.getContents() as Content[]) {
    const { doc, overlayer } = content;
    if (!doc || !overlayer) continue;
    const drawn = drawnByDoc.get(doc) ?? new Set<string>();
    drawnByDoc.set(doc, drawn);
    const now = new Set<string>();
    for (const target of wanted) {
      const range = rangeOf(view, target, content);
      if (!range) continue;
      const value = notebookMarkValue(target);
      overlayer.add(value, range, drawNotebookMark, options);
      now.add(value);
    }
    for (const value of drawn) if (!now.has(value)) overlayer.remove(value);
    drawnByDoc.set(doc, now);
  }
};

/** Where the marks of the open pages are in the window, for those inside `area`. */
export const findShownMarks = (
  view: Pick<FoliateView, 'resolveCFI' | 'renderer'>,
  targets: Iterable<string>,
  area: DOMRect,
): ShownMark[] => {
  const shown: ShownMark[] = [];
  const contents = view.renderer.getContents() as Content[];
  for (const target of targets) {
    for (const content of contents) {
      const range = rangeOf(view, target, content);
      const first = range?.getClientRects()[0];
      const frame = content.doc?.defaultView?.frameElement;
      if (!first || !frame) continue;
      const frameRect = frame.getBoundingClientRect();
      const scale = frameRect.width / ((frame as HTMLElement).offsetWidth || frameRect.width || 1);
      const box = markBox(first);
      const rect = {
        left: frameRect.left + box.left * scale,
        top: frameRect.top + box.top * scale,
        width: (box.right - box.left) * scale,
        height: (box.bottom - box.top) * scale,
      };
      const centerX = rect.left + rect.width / 2;
      const centerY = rect.top + rect.height / 2;
      if (
        centerX >= area.left &&
        centerX <= area.right &&
        centerY >= area.top &&
        centerY <= area.bottom
      ) {
        shown.push({ target, rect });
        break;
      }
    }
  }
  return shown;
};
