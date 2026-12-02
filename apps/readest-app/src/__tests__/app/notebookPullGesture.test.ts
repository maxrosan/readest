// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  canPullNotebook,
  isCrosswise,
  isInSystemArea,
  notebookPullThreshold,
  opensNotebook,
  pullTravel,
  showsPullPreview,
} from '@/app/reader/utils/notebookPullGesture';

describe('pulling the page up to open the notebook', () => {
  it('needs 25% of the book height, and at least 160 px', () => {
    expect(notebookPullThreshold(800)).toBe(200);
    expect(notebookPullThreshold(500)).toBe(160);
    expect(notebookPullThreshold(600)).toBe(160);
  });

  it('opens from 160 px, not at 159, in a short book', () => {
    expect(opensNotebook(0, -159, 600)).toBe(false);
    expect(opensNotebook(0, -160, 600)).toBe(true);
  });

  it('opens a 800 px book with a pull of 200 px, and leaves a swipe of 80 px to the bars', () => {
    expect(opensNotebook(0, -200, 800)).toBe(true);
    expect(opensNotebook(0, -199, 800)).toBe(false);
    expect(opensNotebook(0, -80, 800)).toBe(false);
  });

  it('decides where the finger lifts: back to 80 px is a short swipe', () => {
    const height = 800;
    expect(opensNotebook(0, -260, height)).toBe(true);
    expect(opensNotebook(0, -80, height)).toBe(false);
  });

  it('never opens on a pull down, or one that is not mostly upward', () => {
    expect(opensNotebook(0, 300, 800)).toBe(false);
    expect(pullTravel(150, -250)).toBe(0);
    expect(opensNotebook(150, -250, 800)).toBe(false);
    expect(pullTravel(40, -250)).toBe(250);
  });

  it('gives sideways moves to other gestures', () => {
    expect(isCrosswise(18, 5)).toBe(true);
    expect(isCrosswise(17, 0)).toBe(false);
    expect(isCrosswise(20, -30)).toBe(false);
  });

  it('shows what a release does from 96 px on', () => {
    expect(showsPullPreview(95)).toBe(false);
    expect(showsPullPreview(96)).toBe(true);
  });

  it('leaves at least 24 px at the bottom, or the safe area, to the system', () => {
    expect(isInSystemArea(776, 800, 0)).toBe(true);
    expect(isInSystemArea(775, 800, 0)).toBe(false);
    expect(isInSystemArea(760, 800, 48)).toBe(true);
    expect(isInSystemArea(751, 800, 48)).toBe(false);
  });

  it('exists only where a vertical drag has no other meaning', () => {
    const paged = { scrolled: false, vertical: false, verticalPanning: false };
    expect(canPullNotebook(paged)).toBe(true);
    expect(canPullNotebook({ ...paged, scrolled: true })).toBe(false);
    expect(canPullNotebook({ ...paged, vertical: true })).toBe(false);
    expect(canPullNotebook({ ...paged, verticalPanning: true })).toBe(false);
  });
});
