import { create } from 'zustand';
import type { NotebookSection } from '@/services/sectionNotebook/types';

/** The least room a notebook needs, in CSS px of the book's space. */
export const NOTEBOOK_MIN_WIDTH = 600;
/** With less height than this, a notebook takes all of the book's space. */
export const NOTEBOOK_MIN_HEIGHT = 600;
/** The share of the height the book keeps above an open notebook. */
export const NOTEBOOK_BOOK_SHARE = 0.47;

/**
 * `split`: the book above, the notebook below. `full`: the notebook covers
 * the book's space, which keeps its size.
 */
export type NotebookMode = 'split' | 'full';

/**
 * Something to do in the notebook once it shows: add a passage of the book at
 * its end, or show the latest item of a passage.
 */
export type NotebookRequest =
  | { kind: 'quote'; text: string; target: string }
  | { kind: 'show'; target: string };

export interface NotebookPanel {
  section: NotebookSection;
  /** Waiting for the notebook of `section`; `nonce` tells one request from the next. */
  request?: NotebookRequest & { nonce: number };
  /** Chosen from the room there was when it opened, and kept until it closes. */
  mode: NotebookMode;
  /** Until it is, the notebook slides in over the book, which keeps its size. */
  isSettled: boolean;
}

interface SectionNotebookState {
  /** The size of each book's space. */
  sizes: Record<string, { width: number; height: number }>;
  panels: Record<string, NotebookPanel>;
  setSize: (bookKey: string, size: { width: number; height: number }) => void;
  /** False when there is no room for it. */
  canOpenNotebook: (bookKey: string) => boolean;
  /** Opens the notebook of `section`, or shows that one in the open notebook. */
  openNotebook: (bookKey: string, section: NotebookSection, request?: NotebookRequest) => boolean;
  /** The request `nonce` was done, or can't be. */
  finishRequest: (bookKey: string, nonce: number) => void;
  settleNotebook: (bookKey: string) => void;
  /** Gives the notebook all of the space, or the book back its part. */
  setNotebookMode: (bookKey: string, mode: NotebookMode) => void;
  closeNotebook: (bookKey: string) => void;
  forgetBook: (bookKey: string) => void;
}

const without = <T>(all: Record<string, T>, key: string): Record<string, T> => {
  const { [key]: _gone, ...rest } = all;
  return rest;
};

let lastNonce = 0;

export const useSectionNotebookStore = create<SectionNotebookState>((set, get) => ({
  sizes: {},
  panels: {},
  setSize: (bookKey, size) => {
    const last = get().sizes[bookKey];
    if (last?.width === size.width && last.height === size.height) return;
    set((state) => ({
      sizes: { ...state.sizes, [bookKey]: size },
      // Too narrow for it: it is closed, and what was in it is saved.
      panels: size.width < NOTEBOOK_MIN_WIDTH ? without(state.panels, bookKey) : state.panels,
    }));
  },
  canOpenNotebook: (bookKey) => (get().sizes[bookKey]?.width ?? 0) >= NOTEBOOK_MIN_WIDTH,
  openNotebook: (bookKey, section, request) => {
    const size = get().sizes[bookKey];
    if (!size || size.width < NOTEBOOK_MIN_WIDTH) return false;
    const open = get().panels[bookKey];
    const panel: NotebookPanel = {
      mode: open?.mode ?? (size.height < NOTEBOOK_MIN_HEIGHT ? 'full' : 'split'),
      isSettled: open?.isSettled ?? false,
      section,
      // A request for another notebook is dropped with it.
      ...(request ? { request: { ...request, nonce: ++lastNonce } } : {}),
    };
    set((state) => ({ panels: { ...state.panels, [bookKey]: panel } }));
    return true;
  },
  finishRequest: (bookKey, nonce) => {
    const panel = get().panels[bookKey];
    if (panel?.request?.nonce !== nonce) return;
    const { request: _done, ...rest } = panel;
    set((state) => ({ panels: { ...state.panels, [bookKey]: rest } }));
  },
  settleNotebook: (bookKey) => {
    const panel = get().panels[bookKey];
    if (!panel || panel.isSettled) return;
    set((state) => ({ panels: { ...state.panels, [bookKey]: { ...panel, isSettled: true } } }));
  },
  setNotebookMode: (bookKey, mode) => {
    const panel = get().panels[bookKey];
    if (!panel || panel.mode === mode) return;
    // Over the book, it is in place at once; the book takes its new size then.
    set((state) => ({
      panels: { ...state.panels, [bookKey]: { ...panel, mode, isSettled: true } },
    }));
  },
  closeNotebook: (bookKey) => {
    if (!get().panels[bookKey]) return;
    set((state) => ({ panels: without(state.panels, bookKey) }));
  },
  forgetBook: (bookKey) =>
    set((state) => ({
      sizes: without(state.sizes, bookKey),
      panels: without(state.panels, bookKey),
    })),
}));

/** How tall the book is above an open notebook. */
export const bookHeightAbove = (height: number): number => Math.round(height * NOTEBOOK_BOOK_SHARE);
