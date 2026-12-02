import { toSegments, touchesPath } from '@/services/handwriting/geometry';
import type { InkPoint } from '@/services/handwriting/model';

export interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Drawn {
  width: number;
  points: InkPoint[];
}

export const boundsOfPoints = (points: readonly InkPoint[]): Bounds => {
  const bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  // Not spread into Math.min: a long stroke has too many points for that.
  for (const [x, y] of points) {
    bounds.left = Math.min(bounds.left, x);
    bounds.top = Math.min(bounds.top, y);
    bounds.right = Math.max(bounds.right, x);
    bounds.bottom = Math.max(bounds.bottom, y);
  }
  return bounds;
};

export const joinBounds = (all: readonly Bounds[]): Bounds | null =>
  all.length
    ? boundsOfPoints(
        all.flatMap(({ left, top, right, bottom }): InkPoint[] => [
          [left, top],
          [right, bottom],
        ]),
      )
    : null;

export const overlaps = (a: Bounds, b: Bounds): boolean =>
  a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

const cache = new WeakMap<Drawn, Bounds>();

/** Where a stroke is, its width included: firm pressure draws it half again wider. */
export const strokeBounds = (stroke: Drawn): Bounds => {
  let bounds = cache.get(stroke);
  if (!bounds) {
    const reach = stroke.width * 0.75;
    const { left, top, right, bottom } = boundsOfPoints(stroke.points);
    bounds = {
      left: left - reach,
      top: top - reach,
      right: right + reach,
      bottom: bottom + reach,
    };
    cache.set(stroke, bounds);
  }
  return bounds;
};

/** The strokes that a path, or a tap of one point, comes within `radius` of. */
export const strokesAlong = <T extends Drawn>(
  strokes: readonly T[],
  path: InkPoint[],
  radius: number,
): T[] => {
  const segments = toSegments(path);
  if (!segments.length) return [];
  const { left, top, right, bottom } = boundsOfPoints(path);
  const near = {
    left: left - radius,
    top: top - radius,
    right: right + radius,
    bottom: bottom + radius,
  };
  return strokes.filter(
    (stroke) =>
      overlaps(strokeBounds(stroke), near) &&
      touchesPath([stroke.points], stroke.width, segments, radius),
  );
};

const isInside = ([x, y]: InkPoint, polygon: readonly InkPoint[]): boolean => {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [ax, ay] = polygon[i]!;
    const [bx, by] = polygon[j]!;
    if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
};

/** The strokes with at least half of their points inside a closed line around them. */
export const strokesInside = <T extends Drawn>(
  strokes: readonly T[],
  polygon: readonly InkPoint[],
): T[] =>
  strokes.filter(
    ({ points }) =>
      points.filter((point) => isInside(point, polygon)).length >= Math.max(1, points.length / 2),
  );

/** Whether a closed line goes around the middle of a box. */
export const isBoxInside = (
  { left, top, right, bottom }: Bounds,
  polygon: readonly InkPoint[],
): boolean => isInside([(left + right) / 2, (top + bottom) / 2], polygon);
