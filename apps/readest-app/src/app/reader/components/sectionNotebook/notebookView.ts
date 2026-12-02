import tinycolor from 'tinycolor2';

/** The color saved for the default ink: it is the theme's text color wherever it is shown. */
export const NOTEBOOK_INK = 'ink';

/**
 * Text is laid out this wide and then scaled to the notebook, so its lines
 * break at the same words on every screen.
 */
export const TEXT_LAYER_WIDTH = 800;

/** The contrast recommended for text. */
const READABLE = 4.5;

export interface NotebookTheme {
  bg: string;
  fg: string;
  /** A black-and-white e-ink screen, which shows every color as black. */
  isBwEink: boolean;
}

/**
 * The color to show for a saved one: the default ink follows the theme, and
 * another color too dark or light for the page is mixed with the theme's
 * text color until it can be read, keeping its hue.
 */
export const shownColor = (color: string, { bg, fg, isBwEink }: NotebookTheme): string => {
  const saved = tinycolor(color);
  if (color === NOTEBOOK_INK || isBwEink || !saved.isValid()) return fg;
  if (tinycolor.readability(saved, bg) >= READABLE) return saved.toHexString();
  for (let keep = 90; keep > 0; keep -= 10) {
    const mixed = tinycolor.mix(fg, saved, keep);
    if (tinycolor.readability(mixed, bg) >= READABLE) return mixed.toHexString();
  }
  return fg;
};

/** A marker is see-through: only its own color is kept, except where nothing but black shows. */
export const shownMarkerColor = (color: string, theme: NotebookTheme): string =>
  theme.isBwEink || color === NOTEBOOK_INK ? theme.fg : color;

/** Space between two versions of a text shown one below the other. */
export const VERSION_GAP = 0.02;

export interface PlacedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Where to show the versions of each text edited on two devices: in the
 * order of their ids, which every device has, each moved below the ones it
 * would cover. A version being typed in (`held`) stays where it is. What
 * isn't in the result is shown where it was saved.
 */
export const placeVersions = (
  versions: readonly string[][],
  boxes: ReadonlyMap<string, PlacedBox>,
  held?: { id: string; y: number },
): Map<string, number> => {
  const shown = new Map<string, number>();
  for (const group of versions) {
    const order =
      held && group.includes(held.id) ? [held.id, ...group.filter((id) => id !== held.id)] : group;
    const taken: { left: number; right: number; top: number; bottom: number }[] = [];
    for (const id of order) {
      const box = boxes.get(id);
      if (!box) continue;
      let y = id === held?.id ? held.y : box.y;
      for (let isMoved = id !== held?.id; isMoved; ) {
        isMoved = false;
        for (const other of taken) {
          const isBeside = other.right <= box.x || box.x + box.width <= other.left;
          const isApart = y >= other.bottom + VERSION_GAP || y + box.height <= other.top;
          if (!isBeside && !isApart) {
            y = other.bottom + VERSION_GAP;
            isMoved = true;
          }
        }
      }
      taken.push({ left: box.x, right: box.x + box.width, top: y, bottom: y + box.height });
      shown.set(id, y);
    }
  }
  return shown;
};
