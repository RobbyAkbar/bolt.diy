import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitHostsPage } from './GitHostsPage';
import { t } from '~/lib/i18n';

const host = {
  id: 'h1',
  kind: 'gitlab',
  name: 'Corp GitLab',
  baseUrl: 'https://git.corp.example',
  allowUserTokens: false,
  defaultNamespace: null,
  tokenLast4: '1234',
  tokenUnreadable: false,
  updatedAt: 1,
};

type Call = { url: string; method: string; body: any };

let calls: Call[];

function stub(hosts: unknown[], answer: (c: Call) => Response = () => new Response(null, { status: 204 })) {
  calls = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';

    if (method === 'GET') {
      return Response.json({ hosts });
    }

    const call = { url, method, body: init?.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);

    return answer(call);
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('GitHostsPage', () => {
  it('shows the empty state and the egress note under the form', async () => {
    stub([]);
    render(<GitHostsPage />);
    expect(await screen.findByText(t('admin.git.empty'))).toBeTruthy();
    expect(screen.getByText(t('admin.git.egress'))).toBeTruthy();
  });

  it('lists a host with its masked token and no token text', async () => {
    stub([host]);
    render(<GitHostsPage />);
    expect(await screen.findByText('Corp GitLab')).toBeTruthy();
    expect(screen.getByText('https://git.corp.example')).toBeTruthy();
    expect(screen.getByText('••••1234')).toBeTruthy();
    expect(document.querySelectorAll('input[type=password]')).toHaveLength(1);
    expect((document.querySelector('input[type=password]') as HTMLInputElement).value).toBe('');
  });

  it('POSTs the add form and clears the token', async () => {
    stub([], () => Response.json(host, { status: 201 }));
    render(<GitHostsPage />);
    await screen.findByText(t('admin.git.empty'));
    fireEvent.change(screen.getByLabelText(t('admin.git.name')), { target: { value: 'Corp GitLab' } });
    fireEvent.change(screen.getByLabelText(t('admin.git.baseUrl')), { target: { value: 'https://git.corp.example' } });
    fireEvent.change(screen.getByLabelText(t('admin.git.token')), { target: { value: 'glpat-secret' } });
    fireEvent.click(screen.getByLabelText(t('admin.git.allowUserTokens')));
    fireEvent.click(screen.getByRole('button', { name: t('admin.git.save') }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      url: '/api/admin/git-hosts',
      method: 'POST',
      body: {
        kind: 'gitlab',
        name: 'Corp GitLab',
        baseUrl: 'https://git.corp.example',
        allowUserTokens: true,
        token: 'glpat-secret',
      },
    });
    await screen.findByText(t('admin.git.saved'));
    expect((screen.getByLabelText(t('admin.git.token')) as HTMLInputElement).value).toBe('');
  });

  it('editing the URL without a token is refused client-side', async () => {
    stub([host]);
    render(<GitHostsPage />);
    fireEvent.click(await screen.findByRole('button', { name: t('admin.git.edit') }));
    fireEvent.change(screen.getByLabelText(t('admin.git.baseUrl')), { target: { value: 'https://other.example' } });
    fireEvent.click(screen.getByRole('button', { name: t('admin.git.save') }));
    expect(await screen.findByText(t('admin.git.baseUrlNeedsToken'))).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('editing: the cancel button says Cancel; the keep hint only when the stored token is readable', async () => {
    stub([host, { ...host, id: 'h2', name: 'Broken', tokenUnreadable: true }]);
    render(<GitHostsPage />);

    const [first, second] = await screen.findAllByRole('button', { name: t('admin.git.edit') });
    expect(first.closest('td')!.className).not.toMatch(/\bflex\b/);
    expect(first.parentElement!.tagName).toBe('DIV');

    fireEvent.click(first);
    expect(screen.getByRole('button', { name: t('admin.git.cancel') })).toBeTruthy();
    expect(screen.queryByRole('button', { name: t('admin.git.add') })).toBeNull();
    expect(screen.getByText(t('admin.git.token.keep', { last4: '1234' }), { exact: false })).toBeTruthy();

    fireEvent.click(second);
    expect(screen.queryByText(t('admin.git.token.keep', { last4: '1234' }), { exact: false })).toBeNull();
  });

  it('shows the failure of a connection test', async () => {
    stub([host], () => Response.json({ ok: false, code: 'auth' }));
    render(<GitHostsPage />);
    fireEvent.click(await screen.findByRole('button', { name: t('admin.git.test') }));
    expect(await screen.findByText(t('admin.git.test.fail.auth'))).toBeTruthy();
    expect(calls[0]).toMatchObject({ url: '/api/admin/git-hosts/h1', method: 'POST', body: { action: 'test' } });
  });

  it('shows the namespace count when the test succeeds', async () => {
    // The shape `POST /api/admin/git-hosts/:id {action:'test'}` answers with: a count (see api.admin.git-hosts.spec.ts).
    stub([host], () => Response.json({ ok: true, namespaces: 2 }));
    render(<GitHostsPage />);
    fireEvent.click(await screen.findByRole('button', { name: t('admin.git.test') }));
    expect(await screen.findByText(t('admin.git.test.ok', { count: 2 }))).toBeTruthy();
  });

  it('deleting a host in use shows admin.git.inUse', async () => {
    stub([host], () => Response.json({ error: 'Host is in use' }, { status: 409 }));
    render(<GitHostsPage />);
    fireEvent.click(await screen.findByRole('button', { name: t('admin.git.delete') }));
    expect(await screen.findByText(t('admin.git.inUse'))).toBeTruthy();
    expect(calls[0]).toMatchObject({ url: '/api/admin/git-hosts/h1', method: 'DELETE' });
  });
});
