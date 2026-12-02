import { v4 as uuidv4 } from 'uuid';
import { roundPoints, type InkPoint } from '@/services/handwriting/model';
import { createItemId, decodeRecord } from './codec';
import { boundsOfPoints, joinBounds, strokesAlong, type Bounds } from './geometry';
import { fitsInText } from './limits';
import { readNotebooks, type NotebookContent } from './merge';
import type { NotebookStore } from './store';
import type {
  DecodedItem,
  NotebookItem,
  NotebookPaper,
  NotebookRecord,
  NotebookSection,
  NotebookStroke,
  PaperItem,
  QuoteItem,
  TextItem,
} from './types';

/** A drawing is saved again whole with each stroke, so it can't get too large. */
const MAX_OPEN_LENGTH = 64 * 1024;

/** A stroke, whatever its id: that of one that was erased is never used again. */
export type StrokeShape = Omit<NotebookStroke, 'id' | 'part'>;

/** Ids of what is selected. */
export interface NotebookSelection {
  strokes: string[];
  items: string[];
}

export interface NotebookDocumentState {
  content: NotebookContent;
  selection: NotebookSelection;
  /** The text being typed, and the id of its item unless there is nothing in it. */
  editing: { id: string | null; item: TextItem } | null;
  canUndo: boolean;
  canRedo: boolean;
  canPaste: boolean;
}

type WholeItem = TextItem | QuoteItem | PaperItem;

/**
 * What an action did is remembered by these, which know what it is now: an
 * item goes on under another id once it was sent or deleted.
 */
interface ItemHandle {
  /** Null while it is deleted. */
  record: NotebookRecord | null;
  origin?: string;
}
interface StrokeHandle {
  /** One, unless a part of it still has to arrive. */
  shapes: StrokeShape[];
  ids: string[];
}

type Step =
  | { type: 'strokes'; before: StrokeHandle | null; after: StrokeHandle | null }
  | { type: 'item'; handle: ItemHandle; before: WholeItem | null; after: WholeItem | null };

/** What one action did. */
type Entry = Step[];

interface Editing {
  handle: ItemHandle;
  /** With what was typed so far. */
  item: TextItem;
  saved: TextItem | null;
  entry: Entry | null;
}

/** What was copied last, for all the notebooks of a book. */
const clipboards = new WeakMap<
  NotebookStore,
  { shapes: StrokeShape[]; items: (TextItem | QuoteItem)[] }
>();

const toShape = ({ id: _id, part: _part, ...shape }: NotebookStroke): StrokeShape => shape;

const boundsOfAll = (
  shapes: StrokeShape[],
  items: (TextItem | QuoteItem)[],
  shownY?: ReadonlyMap<string, number>,
): Bounds | null =>
  joinBounds([
    ...shapes.map(({ points }) => boundsOfPoints(points)),
    ...items.map(({ id, x, y, width }) => {
      const top = shownY?.get(id) ?? y;
      return { left: x, top, right: x + width, bottom: top };
    }),
  ]);

const moveShape = (shape: StrokeShape, dx: number, dy: number): StrokeShape => ({
  ...shape,
  points: roundPoints(
    shape.points.map(([x, y, pressure]): InkPoint => {
      const at: InkPoint = [x + dx, Math.max(0, y + dy)];
      return pressure === undefined ? at : [at[0], at[1], pressure];
    }),
  ),
});

/** Decodes each record once: the store makes new ones each time it saves. */
const createDecoder = () => {
  const known = new Map<string, { record: NotebookRecord; decoded: DecodedItem }>();
  return (record: NotebookRecord): DecodedItem => {
    const last = known.get(record.id);
    if (last?.record.note === record.note && last.record.createdAt === record.createdAt) {
      return last.decoded;
    }
    const decoded = decodeRecord(record);
    known.set(record.id, { record, decoded });
    return decoded;
  };
};

/**
 * The notebook of one section while it is open: what can be done in it, and
 * the history of what was done here. What comes from elsewhere isn't in the
 * history, and undoing leaves what was changed or deleted elsewhere since.
 */
export class NotebookDocument {
  private state: NotebookDocumentState | null = null;
  private listeners = new Set<() => void>();
  private decode = createDecoder();
  private isActing = false;

  private undoable: Entry[] = [];
  private redoable: Entry[] = [];
  private strokeHandles = new Map<string, StrokeHandle>();
  private itemHandles = new Set<ItemHandle>();
  private selectedStrokes = new Set<string>();
  private selectedItems: ItemHandle[] = [];
  private editing: Editing | null = null;
  /** What an eraser that is still down did so far. */
  private erasing: Entry | null = null;
  /** The items that new strokes and erasures are added to. */
  private open: Partial<Record<'strokes' | 'removal', NotebookRecord | null>> = {};
  private openStrokes: NotebookStroke[] = [];
  private openRemovals: string[] = [];
  private readonly unsubscribe: () => void;

  constructor(
    private readonly store: NotebookStore,
    private readonly section: NotebookSection,
  ) {
    this.unsubscribe = store.subscribe(this.changed);
  }

  /** The key of the section this is the notebook of. */
  get sectionKey(): string {
    return this.section.key;
  }

  getState = (): NotebookDocumentState => {
    this.state ??= this.readState();
    return this.state;
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Ends what is being typed, and tells nothing more. */
  close(): void {
    this.finishText();
    this.unsubscribe();
    this.listeners.clear();
  }

  addStroke(shape: StrokeShape): void {
    if (!shape.points.length) return;
    this.act(() => {
      this.perform([{ type: 'strokes', before: null, after: { shapes: [shape], ids: [] } }]);
    });
  }

  /** Erases every stroke along the path. All until `endErase` is one action. */
  erase(path: InkPoint[], radius: number): void {
    const { strokes } = this.getState().content;
    const ids = new Set(strokesAlong(strokes, path, radius).map(({ id }) => id));
    if (!ids.size) return;
    this.act(() => {
      const steps = this.strokeHandlesOf(ids).map(
        (before): Step => ({ type: 'strokes', before, after: null }),
      );
      const isGoingOn = this.erasing && this.erasing === this.undoable.at(-1);
      this.erasing = this.perform(steps, isGoingOn ? this.erasing : null);
    });
  }

  endErase(): void {
    this.erasing = null;
  }

  /** False if it is too long: it is never cut. */
  addQuote(quote: Pick<QuoteItem, 'text' | 'target' | 'x' | 'y' | 'width'>): boolean {
    if (!fitsInText(quote.text)) return false;
    this.act(() => this.perform([this.addition({ ...quote, ...this.newItem(), kind: 'quote' })]));
    return true;
  }

  /** Starts typing a new text. It is only kept if there is something to see in it. */
  startText(place: Pick<TextItem, 'x' | 'y' | 'width' | 'color'>): void {
    this.finishText();
    this.act(() => {
      const item: TextItem = { ...place, ...this.newItem(), kind: 'text', text: '' };
      this.editing = { handle: { record: null }, item, saved: null, entry: null };
    });
  }

  editText(id: string): void {
    if (this.editing && this.editing.handle.record?.id === id) return;
    this.finishText();
    const item = this.getState().content.texts.find((text) => text.id === id);
    if (!item) return;
    this.act(() => {
      const handle = this.itemHandleOf(item);
      if (!handle) return;
      this.editing = { handle, item, saved: item, entry: null };
      this.store.setEditing(handle.record);
    });
  }

  /** Sets and saves the text being typed. False if it is too long: it is never cut. */
  setText(text: string): boolean {
    if (!fitsInText(text)) return false;
    this.act(() => {
      const { editing } = this;
      if (!editing) return;
      const { handle, saved } = editing;
      editing.item = { ...editing.item, text };
      const item = text.trim() ? editing.item : null;
      if (!item && !saved) return;
      this.write(handle, item);
      this.store.setEditing(handle.record);
      editing.saved = item;

      const step = editing.entry === this.undoable.at(-1) ? editing.entry?.[0] : undefined;
      if (step?.type === 'item') step.after = item;
      else editing.entry = this.record([{ type: 'item', handle, before: saved, after: item }]);
      this.redoable = [];
      // Typed and deleted again.
      const [last] = editing.entry ?? [];
      if (last?.type === 'item' && !last.before && !last.after) {
        this.undoable.pop();
        editing.entry = null;
      }
    });
    return true;
  }

  finishText(): void {
    const { editing } = this;
    if (!editing) return;
    this.isActing = true;
    this.editing = null;
    this.store.setEditing(null);
    const [step] = editing.entry ?? [];
    if (
      editing.entry === this.undoable.at(-1) &&
      step?.type === 'item' &&
      step.before?.kind === 'text' &&
      step.after?.kind === 'text' &&
      step.before.text === step.after.text
    ) {
      this.undoable.pop();
    }
    this.isActing = false;
    this.changed();
  }

  setPaper(paper: NotebookPaper): void {
    if (paper === this.getState().content.paper) return;
    this.act(() => {
      const item: PaperItem = { ...this.newItem(), kind: 'paper', paper };
      // In place of all there are: otherwise one from a device whose clock is
      // ahead would go on being the latest.
      const [before, ...others] = this.store.getState().records.flatMap((record) => {
        if (record.deletedAt !== undefined) return [];
        const decoded = this.decode(record);
        return decoded.status === 'ok' &&
          decoded.item.kind === 'paper' &&
          decoded.item.section.key === this.section.key
          ? [decoded.item]
          : [];
      });
      const handle = before && this.itemHandleOf(before);
      this.perform([
        handle ? { type: 'item', handle, before, after: item } : this.addition(item),
        ...others.flatMap((other) => this.change(other, null)),
      ]);
    });
  }

  select({ strokes, items }: NotebookSelection): void {
    const { content } = this.getState();
    this.selectedStrokes = new Set(strokes);
    const ids = new Set(items);
    this.selectedItems = [...content.texts, ...content.quotes]
      .filter(({ id }) => ids.has(id))
      .flatMap((item) => this.itemHandleOf(item) ?? []);
    this.changed();
  }

  /**
   * As much of a move of the selection as keeps all of it in the notebook.
   * `shownY` has the place of items that aren't shown where they are stored.
   */
  limitMove(dx: number, dy: number, shownY?: ReadonlyMap<string, number>): [number, number] {
    const { strokes, items } = this.selected();
    const bounds = boundsOfAll(strokes, items, shownY);
    if (!bounds) return [0, 0];
    return [Math.max(-bounds.left, Math.min(1 - bounds.right, dx)), Math.max(-bounds.top, dy)];
  }

  moveSelection(x: number, y: number, shownY?: ReadonlyMap<string, number>): void {
    const [dx, dy] = this.limitMove(x, y, shownY);
    if (!dx && !dy) return;
    this.changeSelection(
      (shape) => moveShape(shape, dx, dy),
      (item) => ({
        ...item,
        x: Math.max(0, item.x + dx),
        y: Math.max(0, (shownY?.get(item.id) ?? item.y) + dy),
      }),
    );
  }

  recolorSelection(color: string): void {
    this.changeSelection(
      (shape) => (shape.color === color ? shape : { ...shape, color }),
      (item) => (item.kind === 'text' && item.color !== color ? { ...item, color } : item),
    );
  }

  removeSelection(): void {
    const { items } = this.selected();
    this.act(() => {
      this.perform([
        ...this.strokeHandlesOf(this.selectedStrokes).map(
          (before): Step => ({ type: 'strokes', before, after: null }),
        ),
        ...items.flatMap((item) => this.change(item, null)),
      ]);
      this.clearSelection();
    });
  }

  copySelection(): void {
    const { strokes, items } = this.selected();
    if (!strokes.length && !items.length) return;
    clipboards.set(this.store, { shapes: strokes.map(toShape), items });
    this.changed();
  }

  /** Adds what was copied, the highest of it at `y`, and selects it. */
  paste(y: number): void {
    const copied = clipboards.get(this.store);
    const bounds = copied && boundsOfAll(copied.shapes, copied.items);
    if (!bounds) return;
    this.finishText();
    this.act(() => {
      const dy = y - bounds.top;
      const strokes = copied.shapes.map(
        (shape): StrokeHandle => ({ shapes: [moveShape(shape, 0, dy)], ids: [] }),
      );
      const items = copied.items.map((item) => {
        // A copy isn't another version of what was copied.
        const { origin: _origin, ...content } = item;
        return this.addition({
          ...content,
          ...this.newItem(),
          y: Math.max(0, item.y + dy),
        });
      });
      this.perform([
        ...strokes.map((after): Step => ({ type: 'strokes', before: null, after })),
        ...items,
      ]);
      this.selectedStrokes = new Set(strokes.flatMap(({ ids }) => ids));
      this.selectedItems = items.map(({ handle }) => handle);
    });
  }

  undo(): void {
    this.travel(this.undoable, this.redoable, true);
  }

  redo(): void {
    this.travel(this.redoable, this.undoable, false);
  }

  private travel(from: Entry[], to: Entry[], isBack: boolean) {
    this.finishText();
    this.act(() => {
      this.erasing = null;
      this.clearSelection();
      // One that nothing can be done about any more is skipped, for good.
      for (let entry = from.pop(); entry; entry = from.pop()) {
        const done = this.apply(entry, isBack);
        if (!done.length) continue;
        to.push(done);
        return;
      }
    });
  }

  /** Makes changes that are told once, if any can be made. */
  private act(action: () => void) {
    if (this.store.getState().access !== 'ready') return;
    this.isActing = true;
    try {
      action();
    } finally {
      this.isActing = false;
      this.changed();
    }
  }

  private changed = () => {
    this.state = null;
    if (this.isActing) return;
    for (const listener of this.listeners) listener();
  };

  private readState(): NotebookDocumentState {
    const { records } = this.store.getState();
    const content = readNotebooks(records, this.decode).notebooks.get(this.section.key) ?? {
      section: this.section,
      paper: 'dots',
      strokes: [],
      texts: [],
      quotes: [],
      versions: [],
    };
    const shown = new Set(content.strokes.map(({ id }) => id));
    const isPossible = (entries: Entry[], isBack: boolean) =>
      entries.some((entry) => entry.some((step) => this.isPossible(step, isBack, shown)));
    const { editing } = this;
    return {
      content,
      selection: {
        strokes: [...this.selectedStrokes].filter((id) => shown.has(id)),
        items: this.selectedItems.flatMap(({ record }) => {
          const current = record && this.store.getCurrent(record);
          return current ? [current.id] : [];
        }),
      },
      editing: editing && { id: editing.handle.record?.id ?? null, item: editing.item },
      canUndo: isPossible(this.undoable, true),
      canRedo: isPossible(this.redoable, false),
      canPaste: clipboards.has(this.store),
    };
  }

  private newItem = () => ({
    id: createItemId(),
    section: this.section,
    createdAt: Date.now(),
  });

  private addition = (after: WholeItem) => ({
    type: 'item' as const,
    handle: { record: null } as ItemHandle,
    before: null,
    after,
  });

  private change(before: WholeItem, after: WholeItem | null): Step[] {
    const handle = this.itemHandleOf(before);
    return handle && before !== after ? [{ type: 'item', handle, before, after }] : [];
  }

  /** The one an item already has, or a new one; null if the item is gone. */
  private itemHandleOf(item: WholeItem): ItemHandle | null {
    for (const handle of this.itemHandles) {
      const current = handle.record && this.store.getCurrent(handle.record);
      if (current?.id === item.id) return handle;
    }
    const record = this.store.getState().records.find(({ id }) => id === item.id);
    if (!record || record.deletedAt !== undefined) return null;
    const origin = item.kind === 'paper' ? undefined : (item.origin ?? item.id);
    const handle: ItemHandle = { record, origin };
    this.itemHandles.add(handle);
    return handle;
  }

  private strokeHandlesOf(ids: ReadonlySet<string>): StrokeHandle[] {
    const handles = new Set<StrokeHandle>();
    for (const stroke of this.getState().content.strokes) {
      if (!ids.has(stroke.id)) continue;
      let handle = this.strokeHandles.get(stroke.id);
      if (!handle) {
        handle = { shapes: [], ids: [stroke.id] };
        this.strokeHandles.set(stroke.id, handle);
      }
      if (!handles.has(handle)) handle.shapes = [];
      handle.shapes.push(toShape(stroke));
      handles.add(handle);
    }
    return [...handles];
  }

  private selected() {
    const { content, selection } = this.getState();
    const strokes = new Set(selection.strokes);
    const items = new Set(selection.items);
    return {
      strokes: content.strokes.filter(({ id }) => strokes.has(id)),
      items: [...content.texts, ...content.quotes].filter(({ id }) => items.has(id)),
    };
  }

  private clearSelection() {
    this.selectedStrokes = new Set();
    this.selectedItems = [];
  }

  private changeSelection(
    changeShape: (shape: StrokeShape) => StrokeShape,
    changeItem: (item: TextItem | QuoteItem) => TextItem | QuoteItem,
  ) {
    this.act(() => {
      const steps: Step[] = [];
      const kept: string[] = [];
      const changed: StrokeHandle[] = [];
      for (const before of this.strokeHandlesOf(this.selectedStrokes)) {
        const shapes = before.shapes.map(changeShape);
        if (shapes.every((shape, i) => shape === before.shapes[i])) {
          kept.push(...before.ids);
          continue;
        }
        const after = { shapes, ids: [] };
        changed.push(after);
        steps.push({ type: 'strokes', before, after });
      }
      for (const item of this.selected().items) steps.push(...this.change(item, changeItem(item)));
      this.perform(steps);
      this.selectedStrokes = new Set([...kept, ...changed.flatMap(({ ids }) => ids)]);
    });
  }

  /** Takes the steps as one action, or as more of the one in `entry`. */
  private perform(steps: Step[], entry: Entry | null = null): Entry | null {
    const done = this.apply(steps, false);
    if (!done.length) return entry;
    this.redoable = [];
    if (!entry) return this.record(done);
    entry.push(...done);
    return entry;
  }

  private record(entry: Entry): Entry {
    this.undoable.push(entry);
    this.redoable = [];
    return entry;
  }

  /** Whether what a step starts from is still there, as this tab left it. */
  private isPossible(step: Step, isBack: boolean, shownStrokes: ReadonlySet<string>): boolean {
    if (step.type === 'strokes') {
      const from = isBack ? step.after : step.before;
      return !from || from.ids.some((id) => shownStrokes.has(id));
    }
    const { record } = step.handle;
    const from = isBack ? step.after : step.before;
    return from ? !!record && !!this.store.getCurrent(record) : !record;
  }

  /** Takes steps, or takes them back, and returns those that still could be. */
  private apply(steps: Entry, isBack: boolean): Entry {
    const shown = new Set(this.getState().content.strokes.map(({ id }) => id));
    const added: NotebookStroke[] = [];
    const erased: string[] = [];
    const done = (isBack ? [...steps].reverse() : steps).filter((step) => {
      if (!this.isPossible(step, isBack, shown)) return false;
      if (step.type === 'item') {
        this.write(step.handle, isBack ? step.before : step.after);
        return true;
      }
      const [from, to] = isBack ? [step.after, step.before] : [step.before, step.after];
      if (from) erased.push(...from.ids);
      if (to) {
        const strokes = to.shapes.map((shape) => ({ ...shape, id: uuidv4() }));
        to.ids = strokes.map(({ id }) => id);
        for (const id of to.ids) this.strokeHandles.set(id, to);
        added.push(...strokes);
      }
      return true;
    });
    this.addStrokes(added);
    this.addRemovals(erased);
    return isBack ? done.reverse() : done;
  }

  private write(handle: ItemHandle, item: WholeItem | null) {
    if (!item) {
      if (handle.record) this.store.remove(handle.record);
      handle.record = null;
      return;
    }
    // Back after it was deleted, it still is a version of the same item. An
    // item that is changed keeps its origin in any case.
    const id = handle.record?.id ?? createItemId();
    const origin = handle.record ? undefined : handle.origin;
    const next: NotebookItem = item.kind === 'paper' ? { ...item, id } : { ...item, id, origin };
    handle.record = this.store.put(next, handle.record);
    if (item.kind !== 'paper') handle.origin ??= handle.record?.id;
    this.itemHandles.add(handle);
  }

  /** The item to add to: a drawing that was sent can't be added to any more. */
  private openItem(kind: 'strokes' | 'removal'): NotebookRecord | null {
    const record = this.open[kind];
    return record && record.note.length < MAX_OPEN_LENGTH && this.store.isDraft(record)
      ? record
      : null;
  }

  private addStrokes(strokes: NotebookStroke[]) {
    if (!strokes.length) return;
    const from = this.openItem('strokes');
    this.openStrokes = from ? [...this.openStrokes, ...strokes] : strokes;
    this.open.strokes = this.store.put(
      { ...this.newItem(), kind: 'strokes', strokes: this.openStrokes },
      from,
    );
  }

  private addRemovals(ids: string[]) {
    if (!ids.length) return;
    const from = this.openItem('removal');
    this.openRemovals = from ? [...this.openRemovals, ...ids] : ids;
    this.open.removal = this.store.put(
      { ...this.newItem(), kind: 'removal', strokes: this.openRemovals },
      from,
    );
  }
}
