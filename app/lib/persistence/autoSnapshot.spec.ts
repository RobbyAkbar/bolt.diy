// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAutoSnapshot } from './autoSnapshot';

describe('startAutoSnapshot', () => {
  let fire: () => void;
  let hash: string | null;
  let stop: () => void;

  const save = vi.fn<() => Promise<void>>();

  const start = () => {
    stop = startAutoSnapshot({
      save,
      subscribeFiles: (cb) => {
        fire = cb;
        return () => undefined;
      },
      gitHash: async () => hash,
    });
  };

  const setVisibility = (state: 'hidden' | 'visible') => {
    Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    save.mockReset().mockResolvedValue(undefined);
    hash = 'a';
  });

  afterEach(() => {
    stop?.();
    setVisibility('visible');
    vi.useRealTimers();
  });

  it('saves once 30 s after a burst of file changes', async () => {
    start();
    fire();
    await vi.advanceTimersByTimeAsync(20_000);
    fire();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('saves when the git hash changes without file changes', async () => {
    start();
    await vi.advanceTimersByTimeAsync(30_000); // baseline
    expect(save).not.toHaveBeenCalled();
    hash = 'b';
    await vi.advanceTimersByTimeAsync(30_000); // poll sees change
    await vi.advanceTimersByTimeAsync(30_000); // debounce
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('saves on visibility hidden only when dirty', async () => {
    start();
    setVisibility('hidden');
    expect(save).not.toHaveBeenCalled();
    setVisibility('visible');
    fire();
    setVisibility('hidden');
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('never runs two saves concurrently', async () => {
    let release!: () => void;
    let active = 0;
    let maxActive = 0;
    save.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => (release = resolve));
      active--;
    });
    start();
    fire();
    setVisibility('hidden');
    fire();
    setVisibility('visible');
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(save).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(30_000);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(maxActive).toBe(1);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('retries after a failed save', async () => {
    save.mockRejectedValueOnce(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    start();
    fire();
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('stop() cancels a pending save', async () => {
    start();
    fire();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(save).not.toHaveBeenCalled();
  });
});
