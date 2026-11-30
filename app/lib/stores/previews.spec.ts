import { describe, expect, it } from 'vitest';
import { PreviewsStore, applyPreferredPort, pickPreviewIndex } from './previews';
import type { Runtime } from '~/lib/runtime-adapter';

describe('PreviewsStore', () => {
  it('does not wrap localStorage.setItem (the wrapper broadcast every key and clobbered other tabs)', () => {
    const setItemBefore = localStorage.setItem;

    new PreviewsStore(new Promise<Runtime>(() => undefined));

    expect(localStorage.setItem).toBe(setItemBefore);
  });

  it('lists Remote preview URLs like WebContainer ones', async () => {
    const listeners: Record<string, (...args: any[]) => void> = {};

    const runtime = {
      on: (event: string, cb: (...args: any[]) => void) => (listeners[event] = cb),
    } as unknown as Runtime;

    const store = new PreviewsStore(Promise.resolve(runtime));
    await new Promise((r) => setTimeout(r, 0));

    const url = 'https://p-0123456789abcdef-5173.bolt.microo.dev/__bolt_auth/t';
    listeners.port(5173, 'open', url);
    listeners['server-ready'](5173, url);

    expect(store.previews.get()).toEqual([{ port: 5173, ready: true, baseUrl: url }]);
  });

  it('exposes preferredPort', () => {
    const store = new PreviewsStore(new Promise<Runtime>(() => undefined));

    expect(store.preferredPort.get()).toBeUndefined();
  });
});

describe('pickPreviewIndex', () => {
  const list = [{ port: 5173 }, { port: 3000 }, { port: 8080 }];

  it('prefers the preferred port, else undefined', () => {
    expect(pickPreviewIndex(list, 8080)).toBe(2);
    expect(pickPreviewIndex(list, 9999)).toBeUndefined();
    expect(pickPreviewIndex(list, undefined)).toBeUndefined();
  });
});

describe('applyPreferredPort', () => {
  const a = [{ port: 3000 }];
  const ab = [{ port: 3000 }, { port: 5173 }];

  it('selects the preferred port when it appears, then leaves manual picks alone', () => {
    const first = applyPreferredPort(ab, 5173, undefined);
    expect(first).toEqual({ index: 1, applied: 5173 });

    expect(applyPreferredPort([...ab, { port: 8080 }], 5173, first.applied)).toEqual({ applied: 5173 });
  });

  it('re-applies after the preferred port disappeared and came back', () => {
    const gone = applyPreferredPort(a, 5173, 5173);
    expect(gone).toEqual({ applied: undefined });
    expect(applyPreferredPort(ab, 5173, gone.applied)).toEqual({ index: 1, applied: 5173 });
  });
});
