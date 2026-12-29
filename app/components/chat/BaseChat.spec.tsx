import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseChat } from './BaseChat';
import { llmPolicyStore, type ClientLlmPolicy } from '~/lib/stores/llmPolicy';
import { currentProject, type OpenProject } from '~/lib/stores/project';
import { sessionStore, type Me } from '~/lib/stores/session';

vi.mock('./GitCloneButton', () => ({ default: () => <button>Clone a repo</button> }));
vi.mock('./StarterTemplates', () => ({ default: () => <div>Starter templates</div> }));
vi.mock('~/components/chat/ImportFolderButton', () => ({ ImportFolderButton: () => <button>Import Folder</button> }));
vi.mock('~/components/chat/ImportZipButton', () => ({ ImportZipButton: () => <button>Import ZIP</button> }));
vi.mock('~/components/sidebar/Menu.client', () => ({ Menu: () => null }));
vi.mock('~/components/workbench/history/RepoSection', () => ({ RepoSection: () => <div>Git state</div> }));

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

  it('shows the Git state of a repository project before its first message', () => {
    currentProject.set(project);
    render(<BaseChat />);
    expect(screen.queryByText('Git state')).toBeNull();
    cleanup();

    currentProject.set({ ...project, repoPath: 'corp/shop' } as OpenProject);
    render(<BaseChat />);
    expect(screen.getByText('Git state')).toBeTruthy();
  });

  it('offers clone, import and starter templates on a page without a project', () => {
    render(<BaseChat />);

    for (const name of NEW_PROJECT_CONTROLS) {
      expect(screen.getByText(name)).toBeTruthy();
    }
  });

  it('company git hides clone and folder/zip import, keeps starter templates', () => {
    sessionStore.set({
      status: 'ready',
      me: { userId: 'u1', features: { projects: true, orgModels: false, companyGit: true } } as Me,
    });
    render(<BaseChat />);

    for (const name of ['Clone a repo', 'Import Folder', 'Import ZIP']) {
      expect(screen.queryByText(name)).toBeNull();
    }

    expect(screen.getByText('Starter templates')).toBeTruthy();
    sessionStore.set({ status: 'loading', me: null });
  });
  it('shows the public example prompts only while public starters are allowed', () => {
    render(<BaseChat />);
    expect(screen.getByText('Build a personal portfolio')).toBeTruthy();
    cleanup();

    llmPolicyStore.set({ mode: 'org', noEgress: false, starters: false } as ClientLlmPolicy);
    render(<BaseChat />);
    expect(screen.queryByText('Build a personal portfolio')).toBeNull();
    llmPolicyStore.set(null);
  });
});
