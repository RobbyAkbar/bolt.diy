import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseChat } from './BaseChat';
import { currentProject, type OpenProject } from '~/lib/stores/project';

vi.mock('./GitCloneButton', () => ({ default: () => <button>Clone a repo</button> }));
vi.mock('./StarterTemplates', () => ({ default: () => <div>Starter templates</div> }));
vi.mock('~/components/chat/ImportFolderButton', () => ({ ImportFolderButton: () => <button>Import Folder</button> }));
vi.mock('~/components/chat/ImportZipButton', () => ({ ImportZipButton: () => <button>Import ZIP</button> }));
vi.mock('~/components/sidebar/Menu.client', () => ({ Menu: () => null }));

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  },
);

const project = { id: 'p1', name: 'Gudang', role: 'editor', held: true } as unknown as OpenProject;

const NEW_PROJECT_CONTROLS = ['Clone a repo', 'Import Folder', 'Import ZIP', 'Starter templates'];

describe('BaseChat new-project controls', () => {
  afterEach(() => {
    cleanup();
    currentProject.set(undefined);
  });

  it('does not offer clone, import or starter templates inside an existing project', () => {
    currentProject.set(project);
    render(<BaseChat />);

    for (const name of NEW_PROJECT_CONTROLS) {
      expect(screen.queryByText(name)).toBeNull();
    }
  });

  it('offers clone, import and starter templates on a page without a project', () => {
    render(<BaseChat />);

    for (const name of NEW_PROJECT_CONTROLS) {
      expect(screen.getByText(name)).toBeTruthy();
    }
  });
});
