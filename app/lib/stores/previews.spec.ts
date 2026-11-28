import { describe, expect, it } from 'vitest';
import { PreviewsStore } from './previews';
import type { Runtime } from '~/lib/runtime-adapter';

describe('PreviewsStore', () => {
  it('does not wrap localStorage.setItem (the wrapper broadcast every key and clobbered other tabs)', () => {
    const setItemBefore = localStorage.setItem;

    new PreviewsStore(new Promise<Runtime>(() => undefined));

    expect(localStorage.setItem).toBe(setItemBefore);
  });
});
