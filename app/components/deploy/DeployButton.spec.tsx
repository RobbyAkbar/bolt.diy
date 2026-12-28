import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeployButton } from './DeployButton';
import { sessionStore, type Me } from '~/lib/stores/session';

vi.mock('@radix-ui/react-dropdown-menu', async () => {
  const React = await import('react');
  const pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;

  return { Root: pass, Portal: pass, Content: pass, Trigger: pass, Item: pass };
});
vi.mock('~/components/chat/NetlifyDeploymentLink.client', () => ({ NetlifyDeploymentLink: () => null }));
vi.mock('~/components/chat/VercelDeploymentLink.client', () => ({ VercelDeploymentLink: () => null }));
vi.mock('~/components/deploy/GitHubDeploy.client', () => ({ useGitHubDeploy: () => ({}) }));
vi.mock('~/components/deploy/GitLabDeploy.client', () => ({ useGitLabDeploy: () => ({}) }));
vi.mock('~/components/deploy/NetlifyDeploy.client', () => ({ useNetlifyDeploy: () => ({}) }));
vi.mock('~/components/deploy/VercelDeploy.client', () => ({ useVercelDeploy: () => ({}) }));
vi.mock('./DockerDeployDialog', () => ({ DockerDeployDialog: () => null }));

const setCompanyGit = (companyGit: boolean) =>
  sessionStore.set({ status: 'ready', me: { userId: 'u1', features: { companyGit } } as unknown as Me });

describe('DeployButton git entries', () => {
  afterEach(() => {
    cleanup();
    sessionStore.set({ status: 'loading', me: null });
  });

  it('offers GitHub and GitLab without a company git host', () => {
    render(<DeployButton />);
    expect(screen.getByText('Deploy to GitHub')).toBeTruthy();
    expect(screen.getByText(/GitLab/)).toBeTruthy();
  });

  it('hides GitHub and GitLab with a company git host, keeps the others', () => {
    setCompanyGit(true);
    render(<DeployButton />);
    expect(screen.queryByText('Deploy to GitHub')).toBeNull();
    expect(screen.queryByText(/GitLab/)).toBeNull();
    expect(screen.getByText(/Netlify/)).toBeTruthy();
  });
});
