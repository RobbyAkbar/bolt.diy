import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useRunLogTarget } from './useRunLogTarget';
import type { RunStatus } from '~/lib/run/types';
import { workbenchStore } from '~/lib/stores/workbench';

vi.mock('~/lib/stores/workbench', async () => ({
  workbenchStore: { run: { logTarget: (await import('nanostores')).atom<string | undefined>(undefined) } },
}));

const logTarget = workbenchStore.run.logTarget;

const status = (...states: Array<[string, 'running' | 'failed']>): RunStatus => ({
  runner: 'r',
  config: 'ok',
  processes: states.map(([name, state]) => ({ name, state })),
});

describe('useRunLogTarget', () => {
  beforeEach(() => logTarget.set(undefined));

  it('a repeated dot click switches back to the Run tab', () => {
    const onRequest = vi.fn();
    const s = status(['web', 'running'], ['db', 'running']);
    renderHook(() => useRunLogTarget(true, s, onRequest));
    act(() => logTarget.set('web'));
    act(() => logTarget.set('web'));
    expect(onRequest).toHaveBeenCalledTimes(2);
  });

  it('logTarget is consumed (reset to undefined) after switching', () => {
    const s = status(['web', 'running'], ['db', 'running']);
    const { result } = renderHook(() => useRunLogTarget(true, s, vi.fn()));
    act(() => logTarget.set('db'));
    expect(logTarget.get()).toBeUndefined();
    expect(result.current.target).toBe('db');
  });

  it('leaves the request pending while Run is unavailable', () => {
    const onRequest = vi.fn();
    const s = status(['web', 'running']);

    const { rerender } = renderHook(({ show }) => useRunLogTarget(show, s, onRequest), {
      initialProps: { show: false },
    });
    act(() => logTarget.set('web'));
    expect(logTarget.get()).toBe('web');
    rerender({ show: true });
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(logTarget.get()).toBeUndefined();
  });

  it('the default target does not change on later status updates until the user picks', () => {
    let s = status(['web', 'running'], ['db', 'running']);

    const { result, rerender } = renderHook(() => useRunLogTarget(true, s, vi.fn()));
    expect(result.current.target).toBe('web');
    s = status(['web', 'running'], ['db', 'failed']);
    rerender();
    expect(result.current.target).toBe('web');
    act(() => result.current.pick('db'));
    expect(result.current.target).toBe('db');
  });
});
