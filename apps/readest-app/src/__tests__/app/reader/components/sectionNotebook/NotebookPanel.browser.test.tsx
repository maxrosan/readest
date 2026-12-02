import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import NotebookPanel from '@/app/reader/components/sectionNotebook/NotebookPanel';
import SectionNotebookButton from '@/app/reader/components/sectionNotebook/SectionNotebookButton';
import type { NotebookTheme } from '@/app/reader/components/sectionNotebook/notebookView';
import type { NotebookSession } from '@/services/sectionNotebook/session';
import { NotebookStore } from '@/services/sectionNotebook/store';
import type { NotebookSync, NotebookSyncStatus } from '@/services/sectionNotebook/sync';
import type { NotebookSection } from '@/services/sectionNotebook/types';
import { useSectionNotebookStore } from '@/store/sectionNotebookStore';
import { FakeFs } from '../../../../services/sectionNotebook/helpers';

await import('@/styles/globals.css');

const h = vi.hoisted(() => ({ isEink: false }));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (key: string, options?: Record<string, string>) =>
    key.replace(/\{\{(\w+)\}\}/g, (_, name: string) => options?.[name] ?? ''),
}));
vi.mock('@/hooks/useResponsiveSize', () => ({ useResponsiveSize: (size: number) => size }));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ appService: null }) }));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: { globalViewSettings: { isEink: h.isEink, isColorEink: false } },
  }),
}));

const S12: NotebookSection = { key: 'toc:a', title: '1.2' };
const S13: NotebookSection = { key: 'toc:b', title: '1.3' };
const LIGHT: NotebookTheme = { bg: '#ffffff', fg: '#171717', isBwEink: false };

/** A sync whose state the test sets. */
class FakeSync {
  status: NotebookSyncStatus = 'synced';
  private listeners = new Set<() => void>();
  sync = vi.fn(async () => true);
  getStatus = () => this.status;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  set(status: NotebookSyncStatus) {
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}

let fs: FakeFs;
let store: NotebookStore;
let sync: FakeSync;
let session: NotebookSession;

beforeEach(async () => {
  await page.viewport(1200, 900);
  h.isEink = false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  fs = new FakeFs();
  store = new NotebookStore(fs, 'h1');
  await store.load();
  sync = new FakeSync();
  session = { store, sync: sync as unknown as NotebookSync };
  useSectionNotebookStore.setState({
    sizes: { a: { width: 1000, height: 800 } },
    panels: {},
  });
});

afterEach(async () => {
  cleanup();
  await store.close();
});

const panels = () => useSectionNotebookStore.getState().panels;

const Reader = ({ current = S12 }: { current?: NotebookSection | null }) => {
  const panel = useSectionNotebookStore((s) => s.panels['a']);
  return (
    <div style={{ width: 1000, height: 800, display: 'flex', flexDirection: 'column' }}>
      <SectionNotebookButton bookKey='a' currentSection={current} />
      {panel && (
        <div style={{ height: 424 }}>
          <NotebookPanel bookKey='a' session={session} currentSection={current} theme={LIGHT} />
        </div>
      )}
    </div>
  );
};

const openButton = () => screen.getByRole('button', { name: 'Section Notebook' });
const notebook = () => screen.getByRole('region', { name: 'Notebook' });
const pageEl = () => screen.getByTestId('notebook-page');

const typeText = async (text: string) => {
  fireEvent.click(screen.getByRole('button', { name: 'Text' }));
  const area = pageEl().getBoundingClientRect();
  fireEvent.click(pageEl(), { clientX: area.left + 50, clientY: area.top + 50 });
  const editor = await screen.findByRole('textbox', { name: 'Notebook text' });
  fireEvent.change(editor, { target: { value: text } });
  act(() => editor.blur());
};

describe('the section notebook button', () => {
  it('opens the notebook of the current section from the keyboard, and moves focus into it', async () => {
    render(<Reader />);
    const button = openButton();
    button.focus();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(button);
    expect(panels()['a']?.section).toEqual(S12);
    await expect.poll(() => notebook().contains(document.activeElement)).toBe(true);
    expect(openButton().getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('heading', { name: '1.2' })).toBeDefined();
  });

  it('is not there in less than 600 px of width', () => {
    useSectionNotebookStore.setState({ sizes: { a: { width: 400, height: 800 } } });
    render(<Reader />);
    expect(screen.queryByRole('button', { name: 'Section Notebook' })).toBeNull();
  });

  it('closes the notebook it opened, saving and sending what is in it', async () => {
    render(<Reader />);
    fireEvent.click(openButton());
    await typeText('Kept');
    // Saved at once, not only after the pause of the automatic save.
    const flush = vi.spyOn(store, 'flush');
    fireEvent.click(openButton());
    expect(panels()['a']).toBeUndefined();
    expect(flush).toHaveBeenCalled();
    await expect.poll(() => store.getState().save).toBe('saved');
    expect(sync.sync).toHaveBeenCalled();
    expect(fs.writes.length).toBeGreaterThan(0);
  });
});

describe('the notebook panel', () => {
  const show = async (current: NotebookSection | null = S12) => {
    const view = render(<Reader current={current} />);
    fireEvent.click(openButton());
    await screen.findByRole('region', { name: 'Notebook' });
    return view;
  };

  it('picks a tool, showing which one is chosen without relying on color', async () => {
    await show();
    const pen = screen.getByRole('button', { name: 'Pen' });
    const text = screen.getByRole('button', { name: 'Text' });
    expect(pen.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(text);
    expect(text.getAttribute('aria-pressed')).toBe('true');
    expect(pen.getAttribute('aria-pressed')).toBe('false');
    // The chosen tool has a border of its own, which e-ink shows.
    expect(getComputedStyle(text).borderStyle).not.toBe(getComputedStyle(pen).borderStyle);
    for (const name of ['Marker', 'Eraser', 'Select']) {
      expect(screen.getByRole('button', { name })).toBeDefined();
    }
  });

  it('undoes and redoes with the buttons and the keyboard', async () => {
    await show();
    const undo = screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement;
    const redo = screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement;
    expect(undo.disabled).toBe(true);
    await typeText('First');
    expect(undo.disabled).toBe(false);
    fireEvent.click(undo);
    expect(screen.queryByText('First')).toBeNull();
    expect(redo.disabled).toBe(false);
    fireEvent.keyDown(notebook(), { key: 'z', ctrlKey: true, shiftKey: true });
    expect(screen.getByText('First')).toBeDefined();
    fireEvent.keyDown(notebook(), { key: 'z', ctrlKey: true });
    expect(screen.queryByText('First')).toBeNull();
  });

  it('closes with Escape, and with the close button', async () => {
    await show();
    fireEvent.keyDown(notebook(), { key: 'Escape' });
    expect(panels()['a']).toBeUndefined();
    fireEvent.click(openButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Close Notebook' }));
    expect(panels()['a']).toBeUndefined();
    expect(document.activeElement).toBe(openButton());
  });

  it('tells when it is saved, and saves again when that failed', async () => {
    await show();
    let isFailing = true;
    fs.beforeWrite = () => {
      if (isFailing) throw new Error('disk full');
    };
    await typeText('Saved soon');
    expect(screen.getByRole('status').textContent).toContain('Saving');
    await expect
      .poll(() => screen.getByRole('status').textContent, { timeout: 3000 })
      .toContain("Couldn't save");
    isFailing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Save Again' }));
    await expect
      .poll(() => screen.getByRole('status').textContent, { timeout: 3000 })
      .toContain('Saved');
  });

  it('tells how it syncs, and tries again when that failed', async () => {
    await show();
    const status = () => screen.getByRole('status').textContent;
    expect(status()).toContain('Synced');
    act(() => sync.set('off'));
    expect(status()).toContain('On this device only');
    act(() => sync.set('syncing'));
    expect(status()).toContain('Syncing');
    act(() => sync.set('failed'));
    expect(status()).toContain('Not synced');
    fireEvent.click(screen.getByRole('button', { name: 'Sync Again' }));
    expect(sync.sync).toHaveBeenCalled();
  });

  it('takes all of the space, and gives the book back', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Full Screen' }));
    expect(panels()['a']?.mode).toBe('full');
    fireEvent.click(screen.getByRole('button', { name: 'Show the Book' }));
    expect(panels()['a']?.mode).toBe('split');
  });

  it('closes to show the book when it opened in all of the space', async () => {
    useSectionNotebookStore.setState({ sizes: { a: { width: 1000, height: 500 } } });
    await show();
    expect(panels()['a']?.mode).toBe('full');
    expect(screen.queryByRole('button', { name: 'Full Screen' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show the Book' }));
    expect(panels()['a']).toBeUndefined();
  });

  it('changes the paper of this section only', async () => {
    await show();
    const paper = screen.getByRole('combobox', { name: 'Paper' }) as HTMLSelectElement;
    expect(paper.value).toBe('dots');
    fireEvent.change(paper, { target: { value: 'lines' } });
    expect(paper.value).toBe('lines');
    act(() => {
      useSectionNotebookStore.getState().openNotebook('a', S13);
    });
    expect((screen.getByRole('combobox', { name: 'Paper' }) as HTMLSelectElement).value).toBe(
      'dots',
    );
  });

  it('offers the notebook of the section being read, keeping this one open until asked', async () => {
    const view = await show(S12);
    expect(screen.queryByRole('button', { name: 'Open the notebook of 1.3' })).toBeNull();
    view.rerender(<Reader current={S13} />);
    expect(panels()['a']?.section).toEqual(S12);
    fireEvent.click(screen.getByRole('button', { name: 'Open the notebook of 1.3' }));
    expect(panels()['a']?.section).toEqual(S13);
    expect(screen.getByRole('heading', { name: '1.3' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Open the notebook of 1.3' })).toBeNull();
  });

  it('says when this window can only read the notebooks', async () => {
    vi.spyOn(store, 'getState').mockReturnValue({ access: 'readonly', save: 'saved', records: [] });
    await show();
    expect(
      screen.getByText('Another window is editing these notebooks. Here they can only be read.'),
    ).toBeDefined();
    expect((screen.getByRole('button', { name: 'Text' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('warns that a text is too long, without cutting it', async () => {
    await show();
    await typeText('short');
    fireEvent.click(screen.getByText('short'));
    const editor = await screen.findByRole('textbox', { name: 'Notebook text' });
    fireEvent.change(editor, { target: { value: 'x'.repeat(70_000) } });
    expect(screen.getByRole('alert').textContent).toBe(
      'This text is too long to be saved. Split it into smaller ones.',
    );
    expect((editor as HTMLTextAreaElement).value).toBe('short');
  });

  it('keeps its controls on screen and labelled in black and white e-ink', async () => {
    h.isEink = true;
    await show();
    for (const button of screen.getAllByRole('button')) {
      const box = button.getBoundingClientRect();
      expect(button.getAttribute('aria-label') ?? button.textContent).toBeTruthy();
      expect(box.right).toBeLessThanOrEqual(1000);
      expect(Math.max(box.width, box.height)).toBeGreaterThanOrEqual(32);
    }
    expect(screen.queryAllByRole('button', { name: 'Ink Color' })).toHaveLength(0);
  });
});
