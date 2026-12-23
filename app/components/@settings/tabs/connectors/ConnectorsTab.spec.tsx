import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ConnectorsTab from './ConnectorsTab';
import { sessionStore, type Me } from '~/lib/stores/session';

vi.mock('~/components/@settings/tabs/github/GitHubTab', () => ({ default: () => null }));
vi.mock('~/components/@settings/tabs/gitlab/GitLabTab', () => ({ default: () => null }));

const setCompanyGit = (companyGit: boolean) =>
  sessionStore.set({ status: 'ready', me: { userId: 'u1', features: { companyGit } } as unknown as Me });

describe('ConnectorsTab git connectors', () => {
  afterEach(() => {
    cleanup();
    sessionStore.set({ status: 'loading', me: null });
  });

  it('lists GitHub and GitLab without a company git host', () => {
    render(<ConnectorsTab />);
    expect(screen.getByText('GitHub')).toBeTruthy();
    expect(screen.getByText('GitLab')).toBeTruthy();
  });

  it('hides them with a company git host, keeps Vercel', () => {
    setCompanyGit(true);
    render(<ConnectorsTab />);
    expect(screen.queryByText('GitHub')).toBeNull();
    expect(screen.queryByText('GitLab')).toBeNull();
    expect(screen.getByText('Vercel')).toBeTruthy();
  });
});
