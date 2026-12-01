import { afterEach, describe, expect, test, vi } from 'vitest';
import { WebAppService } from '@/services/webAppService';

/** An IndexedDB whose next transaction ends with `event`. */
const stubIndexedDB = (event: 'oncomplete' | 'onabort') => {
  const error = new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  const transaction: Record<string, unknown> = {
    error,
    objectStore: () => ({
      put: () => queueMicrotask(() => (transaction[event] as (() => void) | undefined)?.()),
    }),
  };
  const request: Record<string, unknown> = { result: { transaction: () => transaction } };
  vi.stubGlobal('indexedDB', {
    open: () => {
      queueMicrotask(() => (request['onsuccess'] as () => void)());
      return request;
    },
  });
};

/** A write that never ends would keep its caller, and any lock it holds, waiting. */
const write = () =>
  Promise.race([
    new WebAppService().writeFile('h1/notebooks.json', 'Books', '{}').then(
      () => 'written',
      (error: Error) => error.name,
    ),
    new Promise((resolve) => setTimeout(() => resolve('never ends'), 50)),
  ]);

describe('a write to the browser storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  test('ends when it is done', async () => {
    stubIndexedDB('oncomplete');
    expect(await write()).toBe('written');
  });

  test('fails when the browser aborts it, as it does when its storage is full', async () => {
    stubIndexedDB('onabort');
    expect(await write()).toBe('QuotaExceededError');
  });
});
