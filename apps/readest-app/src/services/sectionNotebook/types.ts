import type { InkStroke } from '@/services/handwriting/model';

/**
 * A section notebook is a set of items, each stored and synced as a record of
 * its own. An item never changes once it has been sent: an edit is a new item
 * and the deletion of the old one, so two devices can never overwrite each
 * other's work, whatever their clocks say.
 *
 * Positions and sizes are fractions of the notebook's width: x is in 0..1 and
 * y grows downwards without a limit.
 */
export const NOTEBOOK_ITEM_VERSION = 1;

export const NOTEBOOK_PAPERS = ['dots', 'lines', 'blank'] as const;
export type NotebookPaper = (typeof NOTEBOOK_PAPERS)[number];

/** The part of the book a notebook belongs to (see section.ts). */
export interface NotebookSection {
  key: string;
  /** Its title in the table of contents; empty for one that isn't listed there. */
  title: string;
  /** Where it starts in the book, when known. */
  cfi?: string;
}

export interface NotebookStroke
  extends Pick<InkStroke, 'id' | 'color' | 'width' | 'tool' | 'points'> {
  /** The number of a part of a stroke too long for one item; all have its id. */
  part?: number;
}

interface ItemBase {
  id: string;
  section: NotebookSection;
  /** The device's clock. It orders items, and never decides which ones are kept. */
  createdAt: number;
}

interface Placed {
  x: number;
  y: number;
  width: number;
  /**
   * The id of the first version of an edited or moved item, whatever the
   * number of changes since: two live items with one origin are two versions.
   */
  origin?: string;
}

export interface StrokesItem extends ItemBase {
  kind: 'strokes';
  strokes: NotebookStroke[];
}

export interface TextItem extends ItemBase, Placed {
  kind: 'text';
  text: string;
  color: string;
}

/** A passage of the book; `target` is its CFI. */
export interface QuoteItem extends ItemBase, Placed {
  kind: 'quote';
  text: string;
  target: string;
}

export interface PaperItem extends ItemBase {
  kind: 'paper';
  paper: NotebookPaper;
}

/** Erases single strokes of `strokes` items, by their ids. */
export interface RemovalItem extends ItemBase {
  kind: 'removal';
  strokes: string[];
}

export type NotebookItem = StrokesItem | TextItem | QuoteItem | PaperItem | RemovalItem;

/**
 * An item as it is stored: its JSON untouched, so one this version can't read
 * survives as it is. A deleted record keeps no content and never comes back.
 */
export interface NotebookRecord {
  id: string;
  note: string;
  createdAt: number;
  deletedAt?: number;
}

export type DecodedItem =
  | { status: 'ok'; item: NotebookItem }
  /** Written by a newer version of the app. */
  | { status: 'newer' }
  | { status: 'invalid' };
