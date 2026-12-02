import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import tinycolor from 'tinycolor2';
import NotebookCanvas, {
  type NotebookTheme,
  type NotebookTool,
} from '@/app/reader/components/sectionNotebook/NotebookCanvas';
import { HANDWRITING_COLORS } from '@/services/handwriting/model';
import { createItemId, encodeItem } from '@/services/sectionNotebook/codec';
import { NotebookDocument } from '@/services/sectionNotebook/document';
import { MAX_TEXT_BYTES } from '@/services/sectionNotebook/limits';
import { NotebookStore } from '@/services/sectionNotebook/store';
import type { TextItem } from '@/services/sectionNotebook/types';
import { FakeFs } from '../../../../services/sectionNotebook/helpers';

await import('@/styles/globals.css');

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));

const SECTION = { key: 'toc:a', title: '1.2' };
const LIGHT: NotebookTheme = { bg: '#ffffff', fg: '#171717', isBwEink: false };
const DARK: NotebookTheme = { bg: '#1c1c1e', fg: '#e5e5e5', isBwEink: false };
const EINK: NotebookTheme = { bg: '#ffffff', fg: '#000000', isBwEink: true };
const LONG = 'The quick brown fox jumps over the lazy dog and keeps running far away';

let store: NotebookStore;
let doc: NotebookDocument;

const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

beforeEach(async () => {
  await page.viewport(1200, 800);
  // Synthetic pointers have no real capture to take.
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  store = new NotebookStore(new FakeFs(), 'h1');
  await store.load();
  doc = new NotebookDocument(store, SECTION);
});

afterEach(() => {
  cleanup();
  doc.close();
  document.documentElement.removeAttribute('dir');
});

const show = (
  width: number,
  {
    tool = 'pen' as NotebookTool,
    color = 'ink',
    theme = LIGHT,
    height = 400,
    onTextTooLong = () => {},
  } = {},
) => {
  const ui = (props: { theme: NotebookTheme; tool: NotebookTool }) => (
    <div style={{ width, height }}>
      <NotebookCanvas
        document={doc}
        tool={props.tool}
        color={color}
        width={0.01}
        theme={props.theme}
        onTextTooLong={onTextTooLong}
      />
    </div>
  );
  const view = render(ui({ theme, tool }));
  return {
    ...view,
    rerenderWith: (next: { theme?: NotebookTheme; tool?: NotebookTool }) =>
      view.rerender(ui({ theme: next.theme ?? theme, tool: next.tool ?? tool })),
  };
};

const notebook = () => screen.getByRole('region', { name: 'Notebook' });
const pageEl = () => screen.getByTestId('notebook-page');
const inkCanvas = () => screen.getByTestId('notebook-ink') as HTMLCanvasElement;
const textBox = (text: string) => {
  const box = [...document.querySelectorAll<HTMLElement>('[data-notebook-text]')].find(
    (el) => el.textContent === text,
  );
  expect(box, `the box of "${text}"`).toBeDefined();
  return box!;
};

const addText = (text: string, place = { x: 0.1, y: 0.1, width: 0.5 }, color = 'ink') => {
  doc.startText({ ...place, color });
  doc.setText(text);
  doc.finishText();
};

/** Where the canvas has ink, in units of the notebook's width. */
const inkBounds = (canvas = inkCanvas()) => {
  const ctx = canvas.getContext('2d')!;
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const scale = canvas.width / canvas.getBoundingClientRect().width;
  let found: { left: number; top: number; right: number; bottom: number } | null = null;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3]! < 128) continue;
      found = found
        ? {
            left: Math.min(found.left, x),
            top: Math.min(found.top, y),
            right: Math.max(found.right, x),
            bottom: Math.max(found.bottom, y),
          }
        : { left: x, top: y, right: x, bottom: y };
    }
  }
  if (!found) return null;
  const page = pageEl().getBoundingClientRect();
  const box = canvas.getBoundingClientRect();
  const w = page.width;
  return {
    left: (box.left - page.left + found.left / scale) / w,
    top: (box.top - page.top + found.top / scale) / w,
    right: (box.left - page.left + found.right / scale) / w,
    bottom: (box.top - page.top + found.bottom / scale) / w,
  };
};

/** The color of the most common opaque pixel. */
const inkColor = (canvas = inkCanvas()) => {
  const { data } = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
  const counts = new Map<string, number>();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] !== 255) continue;
    const key = `rgb(${data[i]}, ${data[i + 1]}, ${data[i + 2]})`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

/** The top of each character's line, in units of the notebook's width. */
const lineBreaks = (box: HTMLElement) => {
  const node = box.firstChild!;
  const page = pageEl().getBoundingClientRect();
  const tops: number[] = [];
  for (let i = 0; i < node.textContent!.length; i++) {
    const range = document.createRange();
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    const rect = range.getBoundingClientRect();
    tops.push(Math.round(((rect.top - page.top) / page.width) * 1000) / 1000);
  }
  return tops;
};

const pointer = (
  type: string,
  x: number,
  y: number,
  init: Partial<PointerEventInit> = {},
  el: Element = pageEl(),
) => {
  const page = pageEl().getBoundingClientRect();
  el.dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType: 'mouse',
      buttons: type === 'pointerup' ? 0 : 1,
      clientX: page.left + x * page.width,
      clientY: page.top + y * page.width,
      ...init,
    }),
  );
};

const clickAt = (x: number, y: number) => {
  const page = pageEl().getBoundingClientRect();
  fireEvent.click(pageEl(), {
    clientX: page.left + x * page.width,
    clientY: page.top + y * page.width,
  });
};

const drawLine = async (from: [number, number], to: [number, number], init = {}) => {
  pointer('pointerdown', ...from, init);
  for (let t = 0.25; t <= 1; t += 0.25) {
    pointer('pointermove', from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, init);
  }
  await frame();
  pointer('pointerup', ...to, init);
  await frame();
};

describe('NotebookCanvas', () => {
  it('keeps text and strokes in the same places at 600 and 1,000 px', async () => {
    addText(LONG);
    doc.addStroke({
      color: 'ink',
      width: 0.01,

      points: [
        [0.1, 0.5],
        [0.7, 0.6],
      ],
    });
    const measure = async (width: number) => {
      const view = show(width);
      await frame();
      const box = textBox(LONG);
      const page = pageEl().getBoundingClientRect();
      const rect = box.getBoundingClientRect();
      const found = {
        left: (rect.left - page.left) / page.width,
        top: (rect.top - page.top) / page.width,
        width: rect.width / page.width,
        lines: lineBreaks(box),
        ink: inkBounds(),
      };
      view.unmount();
      return found;
    };
    const small = await measure(600);
    const large = await measure(1000);

    expect(new Set(small.lines).size).toBeGreaterThan(1);
    expect(small.lines).toEqual(large.lines);
    expect(small.left).toBeCloseTo(0.1, 2);
    expect(small.top).toBeCloseTo(0.1, 2);
    expect(small.width).toBeCloseTo(0.5, 2);
    expect(large.left).toBeCloseTo(0.1, 2);
    expect(large.top).toBeCloseTo(0.1, 2);
    expect(small.ink).not.toBeNull();
    for (const side of ['left', 'top', 'right', 'bottom'] as const) {
      expect(Math.abs(small.ink![side] - large.ink![side])).toBeLessThan(0.006);
    }
    expect(small.ink!.left).toBeCloseTo(0.1, 1);
    expect(small.ink!.bottom).toBeCloseTo(0.6, 1);
  });

  it('draws a stroke with the mouse when no pen was used, with the chosen width', async () => {
    show(600);
    await drawLine([0.2, 0.2], [0.6, 0.2]);
    const [stroke, ...rest] = doc.getState().content.strokes;
    expect(rest).toEqual([]);
    expect(stroke).toMatchObject({ color: 'ink', width: 0.01 });
    expect(stroke!.tool).toBeUndefined();
    expect(stroke!.points[0]![0]).toBeCloseTo(0.2, 2);
    expect(stroke!.points.at(-1)![0]).toBeCloseTo(0.6, 2);
    expect(inkBounds()!.top).toBeCloseTo(0.2, 1);
  });

  it('lets a finger scroll once a pen was used, and draws nothing with it', async () => {
    show(600, { height: 300 });
    doc.addStroke({ color: 'ink', width: 0.01, points: [[0.5, 3]] });
    await frame();
    await drawLine([0.2, 0.2], [0.4, 0.2], { pointerType: 'pen', pressure: 0.5 });
    expect(doc.getState().content.strokes).toHaveLength(2);
    const finger = { pointerType: 'touch', pointerId: 2 };
    pointer('pointerdown', 0.5, 0.4, finger);
    pointer('pointermove', 0.5, 0.35, finger);
    pointer('pointermove', 0.5, 0.2, finger);
    pointer('pointerup', 0.5, 0.2, finger);
    await frame();
    expect(notebook().scrollTop).toBeGreaterThan(80);
    expect(doc.getState().content.strokes).toHaveLength(2);
  });

  it('moves what is selected as far as it was dragged', async () => {
    doc.addStroke({
      color: 'ink',
      width: 0.01,
      points: [
        [0.2, 0.2],
        [0.4, 0.2],
      ],
    });
    addText('Moved', { x: 0.2, y: 0.25, width: 0.3 });
    show(600, { tool: 'select' });
    await frame();
    act(() =>
      doc.select({
        strokes: doc.getState().content.strokes.map(({ id }) => id),
        items: doc.getState().content.texts.map(({ id }) => id),
      }),
    );
    // The pointer stops before it is lifted, so the last batch is empty.
    await drawLine([0.3, 0.2], [0.3, 0.5]);
    const { strokes, texts } = doc.getState().content;
    expect(strokes[0]!.points[0]![1]).toBeCloseTo(0.5, 2);
    expect(texts[0]!.y).toBeCloseTo(0.55, 2);
  });

  it('types a text where it was clicked, and keeps no empty one', async () => {
    show(600, { tool: 'text' });
    clickAt(0.3, 0.2);
    const editor = await screen.findByRole('textbox', { name: 'Notebook text' });
    expect(document.activeElement).toBe(editor);
    act(() => editor.blur());
    expect(screen.queryByRole('textbox', { name: 'Notebook text' })).toBeNull();
    expect(doc.getState().content.texts).toEqual([]);

    clickAt(0.3, 0.2);
    const again = await screen.findByRole('textbox', { name: 'Notebook text' });
    fireEvent.change(again, { target: { value: 'Hello' } });
    act(() => again.blur());
    const [text] = doc.getState().content.texts;
    expect(text).toMatchObject({ text: 'Hello', color: 'ink' });
    expect(text!.x).toBeCloseTo(0.3, 2);
    expect(text!.y).toBeCloseTo(0.2, 1);
    expect(textBox('Hello')).toBeDefined();
  });

  it('grows the box while typing, and warns instead of cutting a text too long', async () => {
    const onTextTooLong = vi.fn();
    show(600, { tool: 'text', onTextTooLong });
    clickAt(0.1, 0.1);
    const editor = (await screen.findByRole('textbox', {
      name: 'Notebook text',
    })) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: 'one' } });
    const short = editor.getBoundingClientRect().height;
    fireEvent.change(editor, { target: { value: 'one\ntwo\nthree\nfour' } });
    expect(editor.getBoundingClientRect().height).toBeGreaterThan(short * 3);
    expect(editor.scrollHeight).toBeLessThanOrEqual(editor.clientHeight + 1);

    fireEvent.change(editor, { target: { value: 'x'.repeat(MAX_TEXT_BYTES + 1) } });
    expect(onTextTooLong).toHaveBeenCalled();
    expect(editor.value).toBe('one\ntwo\nthree\nfour');
  });

  it('grows down past what is in it, and draws only near the visible part', async () => {
    show(600, { height: 400 });
    doc.addStroke({ color: 'ink', width: 0.01, points: [[0.5, 0.1]] });
    doc.addStroke({ color: 'ink', width: 0.01, points: [[0.5, 20]] });
    await frame();
    expect(notebook().scrollHeight).toBeGreaterThan(20 * 600 + 300);
    for (const canvas of document.querySelectorAll('canvas')) {
      expect(canvas.getBoundingClientRect().height).toBeLessThanOrEqual(3 * 400);
      expect(canvas.height).toBeLessThanOrEqual(3 * 400 * devicePixelRatio);
    }
    expect(inkBounds()!.top).toBeLessThan(1);

    notebook().scrollTop = 20 * 600 - 200;
    fireEvent.scroll(notebook());
    await frame();
    await frame();
    expect(inkBounds()!.top).toBeCloseTo(20, 1);
  });

  for (const [name, theme] of [
    ['light', LIGHT],
    ['dark', DARK],
  ] as const) {
    it(`shows every color readable on a ${name} page`, async () => {
      for (const color of ['ink', ...HANDWRITING_COLORS]) {
        addText(color, { x: 0.1, y: 0.1, width: 0.5 }, color);
      }
      show(600, { theme });
      await frame();
      const background = getComputedStyle(pageEl()).backgroundColor;
      expect(tinycolor(background).toHexString()).toBe(theme.bg);
      for (const color of ['ink', ...HANDWRITING_COLORS]) {
        const shown = getComputedStyle(textBox(color)).color;
        expect(tinycolor.readability(shown, theme.bg)).toBeGreaterThanOrEqual(4.5);
      }
      expect(tinycolor(getComputedStyle(textBox('ink')).color).toHexString()).toBe(theme.fg);
    });
  }

  it('follows the theme with the default color', async () => {
    addText('ink');
    doc.addStroke({
      color: 'ink',
      width: 0.02,

      points: [
        [0.1, 0.5],
        [0.7, 0.5],
      ],
    });
    const view = show(600, { theme: DARK });
    await frame();
    expect(tinycolor(inkColor()!).toHexString()).toBe(DARK.fg);
    view.rerenderWith({ theme: LIGHT });
    await frame();
    expect(tinycolor(inkColor()!).toHexString()).toBe(LIGHT.fg);
    expect(tinycolor(getComputedStyle(textBox('ink')).color).toHexString()).toBe(LIGHT.fg);
  });

  it('shows everything in black on a black-and-white e-ink screen', async () => {
    addText('blue', undefined, '#1f6feb');
    doc.addStroke({
      color: '#c2410c',
      width: 0.02,

      points: [
        [0.1, 0.5],
        [0.7, 0.5],
      ],
    });
    show(600, { theme: EINK });
    await frame();
    expect(tinycolor(inkColor()!).toHexString()).toBe('#000000');
    expect(tinycolor(getComputedStyle(textBox('blue')).color).toHexString()).toBe('#000000');
  });

  it('keeps the notebook unmirrored when the interface reads right to left', async () => {
    addText(LONG);
    doc.addStroke({
      color: 'ink',
      width: 0.01,

      points: [
        [0.1, 0.5],
        [0.3, 0.5],
      ],
    });
    document.documentElement.setAttribute('dir', 'rtl');
    show(600);
    await frame();
    const page = pageEl().getBoundingClientRect();
    const box = textBox(LONG).getBoundingClientRect();
    expect((box.left - page.left) / page.width).toBeCloseTo(0.1, 2);
    expect(inkBounds()!.left).toBeCloseTo(0.1, 1);
    expect(getComputedStyle(textBox(LONG)).direction).toBe('ltr');
  });
});

describe('two versions of a text', () => {
  const version = (text: string, id = createItemId()): TextItem => ({
    id,
    section: SECTION,
    createdAt: 1000,
    kind: 'text',
    text,
    x: 0.1,
    y: 0.1,
    width: 0.5,
    color: 'ink',
    origin: 'nb-first',
  });
  const strong = version('Corrente forte');
  const weak = version('Corrente fraca');

  /** The versions from top to bottom, with where each is, in units of the width. */
  const shown = () => {
    const page = pageEl().getBoundingClientRect();
    return [strong.text, weak.text]
      .map((text) => {
        const rect = textBox(text).getBoundingClientRect();
        return {
          text,
          top: (rect.top - page.top) / page.width,
          bottom: (rect.bottom - page.top) / page.width,
        };
      })
      .sort((a, b) => a.top - b.top);
  };

  const openDevice = async (order: TextItem[]) => {
    doc.close();
    store = new NotebookStore(new FakeFs(), 'h1');
    await store.load();
    await store.receive(order.map(encodeItem));
    doc = new NotebookDocument(store, SECTION);
  };

  it('shows both, one below the other, in the same order on two devices', async () => {
    await openDevice([strong, weak]);
    const first = show(600);
    await frame();
    const here = shown();
    expect(here[0]!.bottom).toBeLessThanOrEqual(here[1]!.top);
    expect(here[0]!.top).toBeCloseTo(0.1, 2);
    expect(screen.getByRole('note').textContent).toBe(
      "Edited on two devices. Delete the version you don't want.",
    );
    first.unmount();

    await openDevice([weak, strong]);
    show(1000);
    await frame();
    const there = shown();
    expect(there.map(({ text }) => text)).toEqual(here.map(({ text }) => text));
    expect(there[1]!.top).toBeCloseTo(here[1]!.top, 2);
  });

  for (const which of ['first', 'second'] as const) {
    it(`puts the other back where it was saved when the ${which} is deleted`, async () => {
      await openDevice([strong, weak]);
      show(600);
      await frame();
      const [top, below] = shown();
      const gone = which === 'first' ? top! : below!;
      const kept = which === 'first' ? below! : top!;
      const id = gone.text === strong.text ? strong.id : weak.id;
      act(() => {
        doc.select({ strokes: [], items: [id] });
        doc.removeSelection();
      });
      await frame();
      const page = pageEl().getBoundingClientRect();
      const rect = textBox(kept.text).getBoundingClientRect();
      expect((rect.top - page.top) / page.width).toBeCloseTo(0.1, 2);
      expect(screen.queryByRole('note')).toBeNull();
    });
  }

  it('keeps a version where it is while it is typed in', async () => {
    await openDevice([strong, weak]);
    show(600, { tool: 'text' });
    await frame();
    const [, below] = shown();
    act(() => doc.editText(below!.text === strong.text ? strong.id : weak.id));
    const editor = await screen.findByRole('textbox', { name: 'Notebook text' });
    const page = pageEl().getBoundingClientRect();
    const where = () => (editor.getBoundingClientRect().top - page.top) / page.width;
    expect(where()).toBeCloseTo(below!.top, 2);
    fireEvent.change(editor, { target: { value: `${below!.text}!` } });
    await frame();
    expect(where()).toBeCloseTo(below!.top, 2);
    fireEvent.change(editor, { target: { value: `${below!.text}!!` } });
    await frame();
    expect(where()).toBeCloseTo(below!.top, 2);
  });
});
