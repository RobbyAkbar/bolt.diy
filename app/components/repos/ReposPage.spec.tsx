import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReposPage } from './ReposPage';
import { t } from '~/lib/i18n';

const host = (over: Record<string, unknown> = {}) => ({
  id: 'h1',
  name: 'Corp GitLab',
  kind: 'gitlab',
  baseUrl: 'https://git.corp.example',
  allowUserTokens: true,
  hasUserToken: false,
  userTokenLast4: null,
  userTokenRefused: false,
  ...over,
});

const repo = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  name: 'Gudang API',
  description: null,
  gitHostId: 'h1',
  repoPath: 'team/gudang',
  baseBranch: 'main',
  audience: 'developer',
  status: 'draft',
  onboardedBy: 'u1',
  updatedAt: 1,
  ...over,
});

const pick = (label: string, option: string) => {
  fireEvent.keyDown(screen.getByLabelText(label), { key: 'ArrowDown' });
  fireEvent.click(screen.getByRole('menuitemradio', { name: option }));
};

type Call = { url: string; method: string; body: any };

let calls: Call[];

function stub(
  data: { hosts?: unknown[]; repos?: unknown[]; found?: unknown[]; reposFail?: boolean },
  answer: (c: Call) => Response = () => new Response(null, { status: 204 }),
) {
  calls = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';

    if (method === 'GET') {
      if (url === '/api/git/hosts') {
        return Response.json(data.hosts ?? []);
      }

      if (url === '/api/registered-repos') {
        if (data.reposFail) {
          return Response.json({ error: 'D1 down' }, { status: 500 });
        }

        return Response.json(data.repos ?? []);
      }

      calls.push({ url, method, body: undefined });

      return Response.json(data.found ?? []);
    }

    const call = { url, method, body: init?.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);

    return answer(call);
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ReposPage', () => {
  it('says there is no host when none is configured', async () => {
    stub({});
    render(<ReposPage />);
    expect(await screen.findByText(t('repos.noHost'))).toBeTruthy();
  });

  it('shows the error, not the empty state, when the repository list fails to load', async () => {
    stub({ hosts: [host()], reposFail: true });
    render(<ReposPage />);
    expect(await screen.findByText(t('admin.error', { error: 'D1 down' }))).toBeTruthy();
    expect(screen.queryByText(t('repos.list.empty'))).toBeNull();
  });

  it('never pre-fills the token field, even when a token is saved', async () => {
    stub({ hosts: [host({ hasUserToken: true, userTokenLast4: '9876' })] });
    render(<ReposPage />);
    await screen.findByText(t('repos.tokens.saved', { last4: '9876' }));
    expect(((await screen.findByLabelText('Corp GitLab')) as HTMLInputElement).value).toBe('');
  });

  it('PUTs the token, clears the field and never shows the typed value', async () => {
    stub({ hosts: [host()] }, () => new Response(null, { status: 204 }));
    render(<ReposPage />);

    const field = (await screen.findByLabelText('Corp GitLab')) as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'glpat-secret' } });
    fireEvent.click(screen.getByRole('button', { name: t('repos.tokens.save') }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({ url: '/api/git/hosts/h1/token', method: 'PUT', body: { token: 'glpat-secret' } });
    await waitFor(() => expect(field.value).toBe(''));
    expect(document.body.innerHTML).not.toContain('glpat-secret');
  });

  it('shows the last four of a saved token and can remove it', async () => {
    stub({ hosts: [host({ hasUserToken: true, userTokenLast4: '9876' })] });
    render(<ReposPage />);
    expect(await screen.findByText(t('repos.tokens.saved', { last4: '9876' }))).toBeTruthy();
    expect(screen.queryByText(t('repos.tokens.refused'))).toBeNull();

    // Asked first: cancelling removes nothing.
    fireEvent.click(screen.getByRole('button', { name: t('repos.tokens.remove') }));
    expect(await screen.findByText(t('repos.tokens.removeConfirm', { host: 'Corp GitLab' }))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: t('admin.git.cancel') }));
    await waitFor(() => expect(screen.queryByText(t('repos.tokens.removeConfirmTitle'))).toBeNull());
    expect(calls).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: t('repos.tokens.remove') }));
    await screen.findByText(t('repos.tokens.removeConfirmTitle'));
    fireEvent.click(screen.getAllByRole('button', { name: t('repos.tokens.remove') }).at(-1)!);
    await waitFor(() => expect(calls).toEqual([{ url: '/api/git/hosts/h1/token', method: 'DELETE', body: undefined }]));
  });

  it('says so when the host refused the saved token', async () => {
    stub({ hosts: [host({ hasUserToken: true, userTokenLast4: '9876', userTokenRefused: true })] });
    render(<ReposPage />);
    expect((await screen.findByText(t('repos.tokens.refused'))).getAttribute('role')).toBe('alert');
  });

  it('disables the token field of a host that does not allow user tokens', async () => {
    stub({ hosts: [host({ allowUserTokens: false })] });
    render(<ReposPage />);
    expect(((await screen.findByLabelText('Corp GitLab')) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(t('repos.tokens.disabled'))).toBeTruthy();
  });

  it('registers a repository found by search, base branch pre-filled', async () => {
    stub(
      {
        hosts: [host()],
        found: [{ path: 'team/gudang', name: 'Gudang API', defaultBranch: 'develop', empty: false, webUrl: 'x' }],
      },
      () => Response.json(repo(), { status: 201 }),
    );
    render(<ReposPage />);
    await screen.findByLabelText('Corp GitLab');
    pick(t('repos.add.host'), 'Corp GitLab');
    fireEvent.change(screen.getByLabelText(t('repos.add.search')), { target: { value: 'gud' } });

    fireEvent.click(await screen.findByRole('button', { name: /team\/gudang/ }, { timeout: 2000 }));
    expect(calls[0].url).toBe('/api/git/hosts/h1/repos?q=gud');
    expect((screen.getByLabelText(t('repos.add.base')) as HTMLInputElement).value).toBe('develop');
    pick(t('repos.add.audience'), t('repos.audience.all'));
    fireEvent.click(screen.getByRole('button', { name: t('repos.add') }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')).toEqual({
      url: '/api/registered-repos',
      method: 'POST',
      body: { gitHostId: 'h1', repoPath: 'team/gudang', baseBranch: 'develop', audience: 'all' },
    });
  });

  it('says in the page language that the base branch is not on the host', async () => {
    stub(
      {
        hosts: [host()],
        found: [{ path: 'team/gudang', name: 'Gudang API', defaultBranch: 'develop', empty: false, webUrl: 'x' }],
      },
      () => Response.json({ error: 'Base branch not found on the host', code: 'no-branch' }, { status: 400 }),
    );
    render(<ReposPage />);
    await screen.findByLabelText('Corp GitLab');
    pick(t('repos.add.host'), 'Corp GitLab');
    fireEvent.change(screen.getByLabelText(t('repos.add.search')), { target: { value: 'gud' } });
    fireEvent.click(await screen.findByRole('button', { name: /team\/gudang/ }, { timeout: 2000 }));
    fireEvent.change(screen.getByLabelText(t('repos.add.base')), { target: { value: 'rilis' } });
    fireEvent.click(screen.getByRole('button', { name: t('repos.add') }));

    expect(await screen.findByText(t('repos.add.error.no-branch', { branch: 'rilis' }))).toBeTruthy();
  });

  it('explains a 409 not-onboarded answer to Aktifkan', async () => {
    stub({ hosts: [host()], repos: [repo()] }, () =>
      Response.json({ error: 'x', code: 'not-onboarded' }, { status: 409 }),
    );
    render(<ReposPage />);
    fireEvent.click(await screen.findByRole('button', { name: t('repos.activate') }));
    expect(await screen.findByText(t('repos.activate.notOnboarded'))).toBeTruthy();
    expect(calls[0]).toEqual({ url: '/api/registered-repos/r1', method: 'PUT', body: { status: 'active' } });
  });

  it('hides a repository', async () => {
    stub({ hosts: [host()], repos: [repo({ status: 'active' })] });
    render(<ReposPage />);
    fireEvent.click(await screen.findByRole('button', { name: t('repos.hide') }));
    await waitFor(() =>
      expect(calls[0]).toEqual({ url: '/api/registered-repos/r1', method: 'PUT', body: { status: 'hidden' } }),
    );
  });

  describe('create a project from a repository', () => {
    const assign = vi.fn();

    const open = async () => {
      vi.stubGlobal('location', { assign });
      localStorage.setItem('bolt_next_runtime', 'webcontainer');
      render(<ReposPage />);
      fireEvent.click(await screen.findByRole('button', { name: t('repos.createProject') }));
    };

    it('POSTs the pre-filled name with registeredRepoId and opens the project', async () => {
      stub({ hosts: [host()], repos: [repo({ status: 'active' })] }, () =>
        Response.json({ id: 'p 1', name: 'Gudang API' }, { status: 201 }),
      );
      await open();
      expect((screen.getByLabelText(t('repos.createProject.name')) as HTMLInputElement).value).toBe('Gudang API');
      fireEvent.click(screen.getByRole('button', { name: t('repos.createProject.confirm') }));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/?project=p%201'));
      expect(localStorage.getItem('bolt_next_runtime')).toBe('remote');
      expect(calls[0]).toEqual({
        url: '/api/projects',
        method: 'POST',
        body: { name: 'Gudang API', registeredRepoId: 'r1' },
      });
    });

    it('creates only one project on a double click', async () => {
      stub({ hosts: [host()], repos: [repo({ status: 'active' })] }, () =>
        Response.json({ id: 'p1', name: 'Gudang API' }, { status: 201 }),
      );
      await open();

      const confirm = screen.getByRole('button', { name: t('repos.createProject.confirm') });
      fireEvent.click(confirm);
      fireEvent.click(confirm);
      await waitFor(() => expect(assign).toHaveBeenCalled());
      expect(calls.filter((c) => c.url === '/api/projects')).toHaveLength(1);
    });

    it('shows the failure and does not navigate on a 400', async () => {
      assign.mockClear();
      stub({ hosts: [host()], repos: [repo({ status: 'draft' })] }, () =>
        Response.json({ error: 'Repository not available' }, { status: 400 }),
      );
      await open();
      fireEvent.click(screen.getByRole('button', { name: t('repos.createProject.confirm') }));
      expect(
        await screen.findByText(t('repos.createProject.failed', { error: 'Repository not available' })),
      ).toBeTruthy();
      expect(assign).not.toHaveBeenCalled();
    });

    it('offers no such button for a hidden repository', async () => {
      stub({ hosts: [host()], repos: [repo({ status: 'hidden' })] });
      render(<ReposPage />);
      await screen.findByText('Gudang API');
      expect(screen.queryByRole('button', { name: t('repos.createProject') })).toBeNull();
    });
  });
});
