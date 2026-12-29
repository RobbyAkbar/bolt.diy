import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FileTree } from './FileTree';
import { currentProject } from '~/lib/stores/project';
import { sessionStore, type Me } from '~/lib/stores/session';
import { templateState } from '~/lib/templates/client';

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock('react-toastify', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));

vi.mock('~/lib/stores/workbench', async () => {
  const { atom } = await import('nanostores');
  const { assertNotProtected } = await import('~/lib/templates/protected');

  return {
    workbenchStore: {
      files: atom({ '/home/project/eng': { type: 'folder' } }),
      isFolderLocked: () => ({ isLocked: false }),
      createFile: async (filePath: string) => assertNotProtected(filePath),
    },
  };
});

describe('FileTree on a protected path', () => {
  it('shows the refusal for a new file and closes the input', async () => {
    sessionStore.set({ status: 'ready', me: { userId: 'u', role: 'business' } as Me });
    currentProject.set({ id: 'p1', held: true } as never);
    templateState.set({ projectId: 'p1', view: { template: null, state: 'applied', protectedPaths: ['eng/**'] } });

    render(<FileTree files={{ '/home/project/eng': { type: 'folder' } }} rootFolder="/home/project" hideRoot />);

    fireEvent.contextMenu(screen.getByText('eng'));
    fireEvent.click(await screen.findByText('New File'));

    const input = screen.getByPlaceholderText('Enter file name...');
    fireEvent.change(input, { target: { value: 'new.sh' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('managed by the IT team')),
    );
    expect(mocks.toastError).toHaveBeenCalledWith(expect.stringContaining('eng/new.sh'));
    expect(screen.queryByPlaceholderText('Enter file name...')).toBeNull();
  });
});
