import { canPullBookmark } from './bookmarkPullGesture';

/**
 * Pulling the page up opens the section's notebook (see NotebookPullUp). What
 * decides is where the finger is when it lifts: below the threshold the
 * swipe does what it always did (it shows or hides the bars), from it on the
 * notebook opens instead.
 */

/** The least travel that opens a notebook, in CSS px. */
export const NOTEBOOK_PULL_MIN_PX = 160;
/** ...and the least share of the book's height. */
export const NOTEBOOK_PULL_SHARE = 0.25;
/** From this travel on, the pull shows what a release would do. */
export const NOTEBOOK_PULL_PREVIEW_PX = 96;
/** Touches starting this close to the bottom belong to the system's gestures. */
export const NOTEBOOK_PULL_SYSTEM_EDGE_PX = 24;
/** A move this far, mostly sideways, is another gesture's for good. */
export const NOTEBOOK_PULL_CROSSWISE_PX = 18;

export const notebookPullThreshold = (bookHeight: number): number =>
  Math.max(NOTEBOOK_PULL_MIN_PX, bookHeight * NOTEBOOK_PULL_SHARE);

/** Where a vertical drag means nothing else, as for the pull-down bookmark. */
export const canPullNotebook = canPullBookmark;

/** Whether a touch starts in the bottom band left to the system. */
export const isInSystemArea = (
  viewportY: number,
  viewportHeight: number,
  bottomInset: number,
): boolean => viewportY >= viewportHeight - Math.max(NOTEBOOK_PULL_SYSTEM_EDGE_PX, bottomInset);

/** Whether a move belongs to a sideways gesture, such as a page turn. */
export const isCrosswise = (deltaX: number, deltaY: number): boolean =>
  Math.abs(deltaX) >= NOTEBOOK_PULL_CROSSWISE_PX && Math.abs(deltaX) > Math.abs(deltaY);

/**
 * How far the page is pulled up: as for the swipe that shows the bars, the
 * move must be mostly upward, or it is no pull at all.
 */
export const pullTravel = (deltaX: number, deltaY: number): number =>
  deltaY < 0 && -deltaY > Math.abs(deltaX) * 2 ? -deltaY : 0;

export const showsPullPreview = (travel: number): boolean => travel >= NOTEBOOK_PULL_PREVIEW_PX;

/** Whether lifting the finger here opens the notebook. */
export const opensNotebook = (deltaX: number, deltaY: number, bookHeight: number): boolean =>
  pullTravel(deltaX, deltaY) >= notebookPullThreshold(bookHeight);
