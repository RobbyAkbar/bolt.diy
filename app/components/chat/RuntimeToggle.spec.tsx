import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RuntimeToggle } from './RuntimeToggle';
import { remoteRuntimeAvailable, runtimeKind } from '~/lib/runtime-adapter/choice';
import { currentProject } from '~/lib/stores/project';

vi.mock('~/lib/stores/session', () => ({ useSession: () => ({ me: { runtimeMode: 'hybrid' } }) }));

afterEach(() => {
  cleanup();
  currentProject.set(undefined);
  vi.unstubAllGlobals();
});

describe('RuntimeToggle', () => {
  const show = (kind: 'remote' | 'webcontainer', repoPath: string | null) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('ok')),
    );
    remoteRuntimeAvailable.set(true);
    runtimeKind.set(kind);
    currentProject.set({ id: 'p1', repoPath } as never);
    render(<RuntimeToggle />);
  };

  it('offers no switch to WebContainer in a repository project: its code exists only in the sandbox', () => {
    show('remote', 'corp/shop');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('still offers the way back to Remote there, and both ways in any other project', () => {
    show('webcontainer', 'corp/shop');
    expect(screen.getByRole('button').textContent).toContain('WebContainer');
    cleanup();

    show('remote', null);
    expect(screen.getByRole('button').textContent).toContain('Remote');
  });
});
