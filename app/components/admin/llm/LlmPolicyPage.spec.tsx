import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LlmPolicyPage } from './LlmPolicyPage';

const oai = {
  provider: 'OpenAILike',
  enabled: true,
  baseUrl: 'http://llm.internal:8000/v1',
  dataLocation: 'local',
  hasKey: true,
  last4: '0001',
  keyUnreadable: false,
};
const anth = {
  provider: 'Anthropic',
  enabled: true,
  baseUrl: null,
  dataLocation: 'cloud',
  hasKey: true,
  last4: '0002',
  keyUnreadable: false,
};
const model = (provider: string, m: string, enabled = true) => ({
  provider,
  model: m,
  label: null,
  tier: 'B',
  contextWindow: 8192,
  enabled,
});

const base = () => ({
  policy: { mode: 'org', defaults: {}, noEgress: false, webTools: true },
  providers: [oai, anth],
  models: [
    model('OpenAILike', 'corp-coder'),
    model('OpenAILike', 'corp-small'),
    model('Anthropic', 'claude-test'),
    model('OpenAILike', 'off-model', false),
  ],
  quotas: [],
  knownProviders: [
    { name: 'OpenAILike', models: [] },
    { name: 'Anthropic', models: ['claude-x'] },
    { name: 'Groq', models: [] },
  ],
  users: [],
  keysEnabled: true,
  allowed: [
    { provider: 'OpenAILike', model: 'corp-coder' },
    { provider: 'OpenAILike', model: 'corp-small' },
    { provider: 'Anthropic', model: 'claude-test' },
  ],
});

let state: ReturnType<typeof base>;
let calls: { method: string; url: string; body: any }[];

beforeEach(() => {
  state = base();
  calls = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';

    if (method === 'GET') {
      return new Response(JSON.stringify(state), { status: 200 });
    }

    calls.push({ method, url, body: JSON.parse(String(init?.body)) });

    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('LlmPolicyPage', () => {
  it('shows the key masked and never pre-fills it', async () => {
    render(<LlmPolicyPage />);
    expect(await screen.findByText('••••0001')).toBeTruthy();
    expect(
      [...document.querySelectorAll('input[type=password]')].every((i) => (i as HTMLInputElement).value === ''),
    ).toBe(true);
  });

  it('saving a provider without typing a key sends no key field', async () => {
    render(<LlmPolicyPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save provider OpenAILike' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].url).toBe('/api/admin/llm/providers/OpenAILike');
    expect('key' in calls[0].body).toBe(false);
  });

  it('typing a key sends it once and clears the field; Delete sends key null', async () => {
    state.providers = [{ ...oai, hasKey: false, last4: '' }, anth];
    render(<LlmPolicyPage />);
    await screen.findByRole('button', { name: 'Save provider OpenAILike' });
    fireEvent.change(document.getElementById('provider-OpenAILike-key')!, { target: { value: 'sk-new-1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save provider OpenAILike' }));
    await waitFor(() => expect(calls[0]?.body.key).toBe('sk-new-1234'));
    expect((document.getElementById('provider-OpenAILike-key') as HTMLInputElement).value).toBe('');

    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' })[0]);
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].body.key).toBeNull();
  });

  it('with noEgress on, saving an enabled cloud provider sends it as disabled and keeps the key untouched', async () => {
    state.policy.noEgress = true;
    render(<LlmPolicyPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save provider Anthropic' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body.enabled).toBe(false);
    expect('key' in calls[0].body).toBe(false);
  });

  it('default selects offer only allowed models', async () => {
    render(<LlmPolicyPage />);
    fireEvent.keyDown(await screen.findByLabelText('Default model: agent'), { key: 'ArrowDown' });
    expect(screen.getAllByRole('menuitemradio').map((o) => o.textContent)).toEqual([
      'OpenAILike / corp-coder',
      'OpenAILike / corp-small',
      'Anthropic / claude-test',
    ]);
  });

  it('with noEgress on, a cloud provider cannot be enabled', async () => {
    state.policy.noEgress = true;
    render(<LlmPolicyPage />);

    const sw = await screen.findByRole('switch', { name: 'Provider Anthropic enabled' });
    expect(sw.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('Blocked: code stays inside the network')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Provider OpenAILike enabled' }).hasAttribute('disabled')).toBe(false);
  });

  it('turning noEgress on asks for confirmation in a dialog', async () => {
    render(<LlmPolicyPage />);
    fireEvent.click(await screen.findByRole('switch', { name: 'Code stays inside the network' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    await waitFor(() => expect(calls[0]?.body.noEgress).toBe(true));
    expect(calls[0].url).toBe('/api/admin/llm');
  });

  it('keeps model ids with slash, colon and capitals in the JSON body, not in the URL', async () => {
    state.models = [model('OpenAILike', 'Org/Llama:70B')];
    render(<LlmPolicyPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete model Org/Llama:70B' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({
      method: 'DELETE',
      url: '/api/admin/llm/models',
      body: { provider: 'OpenAILike', model: 'Org/Llama:70B' },
    });
  });

  it('an emptied quota limit cannot be saved; an explicit 0 still saves', async () => {
    state.quotas = [{ scope: 'global', scopeId: '*', tokenLimit: 1000 }] as any;
    render(<LlmPolicyPage />);

    const limit = await screen.findByRole('spinbutton', { name: 'Token limit of Global' });
    const save = screen.getByRole('button', { name: 'Save quota of Global' }) as HTMLButtonElement;

    fireEvent.change(limit, { target: { value: '' } });
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(calls).toHaveLength(0);

    fireEvent.change(limit, { target: { value: '0' } });
    fireEvent.click(save);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({
      method: 'PUT',
      url: '/api/admin/llm/quotas',
      body: { scope: 'global', scopeId: '*', tokenLimit: 0 },
    });
  });

  it('shows the server error from body.error', async () => {
    vi.stubGlobal('fetch', async (_u: string, init?: RequestInit) =>
      init?.method && init.method !== 'GET'
        ? new Response(JSON.stringify({ error: 'Nope' }), { status: 400 })
        : new Response(JSON.stringify(state), { status: 200 }),
    );
    render(<LlmPolicyPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save policy' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Failed: Nope');
  });
});
