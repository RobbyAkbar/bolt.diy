import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TemplatesPage } from './TemplatesPage';
import { t } from '~/lib/i18n';

// The full `Templates` shape, as `GET /api/admin/templates` sends it.
const synced = {
  id: 't1',
  slug: 'web-internal',
  name: 'Web Internal',
  description: null,
  whenToUse: null,
  stackTags: [],
  icon: null,
  gitHostId: 'h1',
  repoPath: 'corp/web',
  ref: 'main',
  subdir: '',
  audience: 'developer',
  status: 'hidden',
  manifest: {
    version: 1,
    variables: [{ key: 'APP_NAME', label: 'App name' }],
    variableFiles: [],
    generator: { command: 'dotnet new x -n {{APP_NAME}}', requires: ['dotnet'] },
    setup: [],
    protectedPaths: ['Dockerfile', 'eng/**'],
  },
  syncedSha: 'abcdef0123456789abcdef0123456789abcdef01',
  updatedBy: 'u1',
  updatedAt: 1,
};

const unsynced = { ...synced, id: 't2', slug: 'api', name: 'API', manifest: null, syncedSha: null };
const builtin = { slug: 'dotnet-react', name: 'Internal .NET + React app' };

type Call = { url: string; method: string; body: any };

let calls: Call[];
let state: { templates: unknown[]; hosts: unknown[]; builtins: unknown[] };

function stub(templates: unknown[], answer: (c: Call) => Response = () => Response.json({ ok: true })) {
  calls = [];
  state = { templates, hosts: [{ id: 'h1', name: 'GL' }], builtins: [{ ...builtin, installed: false }] };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';

    if (method === 'GET') {
      return Response.json(state);
    }

    const call = { url, method, body: init?.body ? JSON.parse(init.body as string) : undefined };
    calls.push(call);

    return answer(call);
  });
}

const click = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }));
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

const pick = (label: string, option: string) => {
  fireEvent.keyDown(screen.getByLabelText(label), { key: 'ArrowDown' });
  fireEvent.click(screen.getByRole('menuitemradio', { name: option }));
};

async function add() {
  await waitFor(() => expect(screen.getByLabelText(t('admin.templates.host')).textContent).toBe('GL'));
  type(t('admin.templates.repoPath'), 'corp/web');
  type(t('admin.templates.ref'), 'main');
  type(t('admin.templates.subdir'), 'apps/web');
  type(t('admin.templates.name'), 'Web Internal');
  pick(t('admin.templates.audience'), t('admin.templates.audience.all'));
  await click(t('admin.templates.add'));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TemplatesPage', () => {
  it('lists source, short SHA and counts', async () => {
    stub([
      synced,
      unsynced,
      { ...synced, id: 't3', name: 'Bawaan', gitHostId: null, repoPath: null, ref: null, syncedSha: 'builtin-1' },
    ]);
    render(<TemplatesPage />);
    expect(await screen.findByText('Web Internal')).toBeTruthy();
    expect(screen.getAllByText('corp/web@main')).toHaveLength(2);
    expect(screen.getByText(t('admin.templates.builtinSource'))).toBeTruthy();
    expect(screen.getAllByText('abcdef01')).toHaveLength(1);

    // A built-in version is no commit: shown whole.
    expect(screen.getByText('builtin-1')).toBeTruthy();
    expect(screen.getByText(t('admin.templates.unsynced'))).toBeTruthy();
    expect(
      screen.getAllByText(
        t('admin.templates.counts', { variables: 1, protected: 2, generator: t('admin.templates.yes') }),
      ),
    ).toHaveLength(2);
  });

  it('Add posts the typed fields, then syncs the new id', async () => {
    stub([], (c) => Response.json(synced, { status: c.url === '/api/admin/templates' ? 201 : 200 }));
    render(<TemplatesPage />);
    await add();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toEqual([
      {
        url: '/api/admin/templates',
        method: 'POST',
        body: {
          gitHostId: 'h1',
          repoPath: 'corp/web',
          ref: 'main',
          subdir: 'apps/web',
          name: 'Web Internal',
          audience: 'all',
        },
      },
      { url: '/api/admin/templates/t1', method: 'POST', body: { op: 'sync' } },
    ]);
    expect((screen.getByLabelText(t('admin.templates.repoPath')) as HTMLInputElement).value).toBe('');
  });

  it('shows the manifest detail of a failed sync after Add', async () => {
    stub([], (c) => {
      if (c.url === '/api/admin/templates') {
        state.templates = [unsynced];
        return Response.json(unsynced, { status: 201 });
      }

      return Response.json({ error: 'x', code: 'bad-manifest', detail: 'version must be 1' }, { status: 400 });
    });
    render(<TemplatesPage />);
    await add();
    expect(await screen.findByText('.rakit/template.json is invalid: version must be 1')).toBeTruthy();
  });

  it('the status checkbox always says what ticking it means', async () => {
    stub([synced, { ...synced, id: 't4', slug: 'on', name: 'On', status: 'active' }]);
    render(<TemplatesPage />);
    await screen.findByText('Web Internal');

    const boxes = screen.getAllByLabelText(t('admin.templates.status.active')) as HTMLInputElement[];
    expect(boxes.map((box) => box.checked)).toEqual([false, true]);
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  });

  it('activating an unsynced row shows the not-synced message', async () => {
    stub([unsynced], () => Response.json({ error: 'x', code: 'not-synced' }, { status: 409 }));
    render(<TemplatesPage />);
    fireEvent.click(await screen.findByRole('checkbox'));
    expect(await screen.findByText('Sync it before activating')).toBeTruthy();
    expect(calls).toEqual([{ url: '/api/admin/templates/t2', method: 'PATCH', body: { status: 'active' } }]);
  });

  it('changes the audience; an unmapped code shows the server error', async () => {
    stub([synced], () => Response.json({ error: 'Template not found.', code: 'missing' }, { status: 404 }));
    render(<TemplatesPage />);
    await screen.findByText('Web Internal');
    pick(`${t('admin.templates.audience')}: Web Internal`, t('admin.templates.audience.business'));
    expect(await screen.findByText('Template not found.')).toBeTruthy();
    expect(calls[0]).toMatchObject({ url: '/api/admin/templates/t1', method: 'PATCH', body: { audience: 'business' } });
  });

  it('Delete asks first, then deletes', async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    vi.stubGlobal('confirm', confirm);
    stub([synced], () => Response.json({ error: 'x', code: 'in-use' }, { status: 409 }));
    render(<TemplatesPage />);
    await click(t('admin.templates.delete'));
    expect(calls).toHaveLength(0);
    await click(t('admin.templates.delete'));
    expect(await screen.findByText(t('admin.templates.error.in-use'))).toBeTruthy();
    expect(calls).toEqual([{ url: '/api/admin/templates/t1', method: 'DELETE', body: undefined }]);
  });

  it('installs the built-in, which leaves the list after reload', async () => {
    stub([], () => {
      state.builtins = [{ ...builtin, installed: true }];
      return Response.json({ ...synced, gitHostId: null }, { status: 201 });
    });
    render(<TemplatesPage />);
    await click(t('admin.templates.install'));
    await waitFor(() => expect(screen.queryByRole('button', { name: t('admin.templates.install') })).toBeNull());
    expect(calls).toEqual([{ url: '/api/admin/templates', method: 'POST', body: { builtin: 'dotnet-react' } }]);
  });
});
