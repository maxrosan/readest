import { toSegments, touchesPath } from './geometry';
import type { InkPage, InkPoint, InkStroke } from './model';

interface PageState {
  strokes: InkStroke[];
  undo: InkStroke[][];
  redo: InkStroke[][];
  updatedAt: number;
}

/** Where a stroke is drawn now, as polylines; null when it isn't shown. */
export type PlaceStroke = (stroke: InkStroke) => InkPoint[][] | null;

const asStored: PlaceStroke = (stroke) => [stroke.points];

/**
 * Pure in-memory ink store with per-page undo/redo. Every mutation snapshots
 * the page's stroke list, so add, erase and clear all undo the same way.
 * Strokes are treated as immutable.
 */
export class HandwritingEditor {
  private pages = new Map<string, PageState>();
  private listeners = new Set<() => void>();

  constructor(pages?: Record<string, InkPage>) {
    for (const [key, page] of Object.entries(pages ?? {})) {
      this.pages.set(key, { strokes: page.strokes, undo: [], redo: [], updatedAt: page.updatedAt });
    }
  }

  strokes(page: string): readonly InkStroke[] {
    return this.pages.get(page)?.strokes ?? [];
  }

  /** Keys of the pages that currently hold ink. */
  pageKeys(): string[] {
    return [...this.pages].filter(([, state]) => state.strokes.length).map(([key]) => key);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  addStroke(page: string, stroke: InkStroke) {
    if (stroke.points.length === 0) return;
    this.commit(page, [...this.strokes(page), stroke]);
  }

  /** Removes every stroke touched by the eraser path; returns how many. */
  erase(
    page: string,
    path: ArrayLike<InkPoint> | [number, number][],
    radius: number,
    place: PlaceStroke = asStored,
  ): number {
    const eraserSegs = toSegments(path as InkPoint[]);
    if (eraserSegs.length === 0) return 0;
    const current = this.strokes(page);
    const kept = current.filter((stroke) => {
      const placed = place(stroke);
      return !placed || !touchesPath(placed, stroke.width, eraserSegs, radius);
    });
    const removed = current.length - kept.length;
    if (removed > 0) this.commit(page, kept);
    return removed;
  }

  /** Whether any stroke on the page lies within `radius` of the point. */
  hits(page: string, point: InkPoint, radius: number, place: PlaceStroke = asStored): boolean {
    const tap = toSegments([point]);
    return this.strokes(page).some((stroke) => {
      const placed = place(stroke);
      return !!placed && touchesPath(placed, stroke.width, tap, radius);
    });
  }

  clear(page: string) {
    if (this.strokes(page).length > 0) this.commit(page, []);
  }

  undo(page: string) {
    const state = this.pages.get(page);
    const prev = state?.undo.pop();
    if (!state || !prev) return;
    state.redo.push(state.strokes);
    state.strokes = prev;
    state.updatedAt = Date.now();
    this.notify();
  }

  redo(page: string) {
    const state = this.pages.get(page);
    const next = state?.redo.pop();
    if (!state || !next) return;
    state.undo.push(state.strokes);
    state.strokes = next;
    state.updatedAt = Date.now();
    this.notify();
  }

  private commit(page: string, strokes: InkStroke[]) {
    const state = this.pages.get(page) ?? { strokes: [], undo: [], redo: [], updatedAt: 0 };
    state.undo.push(state.strokes);
    state.redo = [];
    state.strokes = strokes;
    state.updatedAt = Date.now();
    this.pages.set(page, state);
    this.notify();
  }

  private notify() {
    for (const fn of this.listeners) fn();
  }
}
