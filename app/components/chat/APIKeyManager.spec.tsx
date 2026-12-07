import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APIKeyManager } from './APIKeyManager';
import { keysEnabled, secretsStore, userSettingsMode } from '~/lib/stores/userSettings';

const mocks = vi.hoisted(() => ({ saveSecret: vi.fn(), removeSecret: vi.fn(), setSecureCookie: vi.fn() }));

// userSettings.ts starts a real load on import and settings.ts a timer; either would flip the mode mid-test.
vi.mock('~/lib/persistence/db', () => ({
  openDatabase: () => new Promise(() => undefined),
  isServerHistory: () => false,
}));
vi.mock('~/lib/stores/settings', () => ({
  providersStore: { get: () => ({}), set: vi.fn() },
  updateProviderSettings: vi.fn(),
}));
vi.mock('~/lib/stores/userSettings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/lib/stores/userSettings')>()),
  saveSecret: mocks.saveSecret,
  removeSecret: mocks.removeSecret,
  initUserSettings: () => Promise.resolve(null),
}));
vi.mock('~/lib/api/secure-cookies', () => ({ setSecureCookie: mocks.setSecureCookie }));

const provider = { name: 'OpenAI' } as any;

const renderManager = () => render(<APIKeyManager provider={provider} apiKey="" setApiKey={vi.fn()} />);

describe('APIKeyManager', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({ isSet: false }) }));
    userSettingsMode.set('server');
    keysEnabled.set(true);
    secretsStore.set({});
    mocks.saveSecret.mockReset().mockResolvedValue(undefined);
    mocks.removeSecret.mockReset().mockResolvedValue(undefined);
    mocks.setSecureCookie.mockReset();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the mask, never a value', () => {
    secretsStore.set({ OpenAI: { last4: 'a1b2', unreadable: false, updatedAt: 'x' } });

    const { container } = renderManager();
    expect(screen.getByText(/…a1b2/)).toBeTruthy();
    container.querySelectorAll('input').forEach((i) => expect(i.value).toBe(''));
  });

  it('short key shows Set', () => {
    secretsStore.set({ OpenAI: { last4: null, unreadable: false, updatedAt: 'x' } });
    renderManager();
    expect(screen.getByText('Set')).toBeTruthy();
  });

  it('unreadable shows the re-enter message', () => {
    secretsStore.set({ OpenAI: { last4: null, unreadable: true, updatedAt: 'x' } });
    renderManager();
    expect(screen.getByText(/Can't be read — enter it again/)).toBeTruthy();
  });

  it('Replace saves to the account, not the cookie', async () => {
    secretsStore.set({ OpenAI: { last4: 'a1b2', unreadable: false, updatedAt: 'x' } });

    const { container } = renderManager();
    fireEvent.click(screen.getByText('Replace'));

    const input = container.querySelector('input[type="password"]') as HTMLInputElement;
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'sk-new' } });
    await act(async () => {
      fireEvent.click(screen.getByTitle('Save API Key'));
    });
    await waitFor(() => expect(mocks.saveSecret).toHaveBeenCalledWith('OpenAI', 'sk-new'));
    expect(mocks.setSecureCookie).not.toHaveBeenCalled();
  });

  it('blank key is not saved', async () => {
    const { container } = renderManager();
    fireEvent.click(screen.getByText('Add'));
    fireEvent.change(container.querySelector('input[type="password"]')!, { target: { value: '   ' } });
    await act(async () => {
      fireEvent.click(screen.getByTitle('Save API Key'));
    });
    expect(mocks.saveSecret).not.toHaveBeenCalled();
    expect(container.querySelector('input[type="password"]')).toBeTruthy();
  });

  it('after Delete the env-key status is checked again', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ json: async () => ({ isSet: true }) })
      .mockResolvedValue({ json: async () => ({ isSet: false }) });
    vi.stubGlobal('fetch', fetchMock);
    mocks.removeSecret.mockImplementation(async () => secretsStore.set({}));
    secretsStore.set({ Foo: { last4: 'a1b2', unreadable: false, updatedAt: 'x' } });
    render(<APIKeyManager provider={{ name: 'Foo' } as any} apiKey="" setApiKey={vi.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      fireEvent.click(screen.getByText('Delete'));
    });
    await waitFor(() => expect(screen.getByText(/Not Set/)).toBeTruthy());
    expect(screen.queryByText(/environment variable/)).toBeNull();
  });

  it('labels the button Add without a saved key, and hides Get API Key once one is saved', () => {
    const withLink = { name: 'OpenAI', getApiKeyLink: 'http://x' } as any;
    const { unmount } = render(<APIKeyManager provider={withLink} apiKey="" setApiKey={vi.fn()} />);
    expect(screen.getByText('Add')).toBeTruthy();
    expect(screen.getByTitle('Get API Key')).toBeTruthy();
    unmount();

    secretsStore.set({ OpenAI: { last4: 'a1b2', unreadable: false, updatedAt: 'x' } });
    render(<APIKeyManager provider={withLink} apiKey="" setApiKey={vi.fn()} />);
    expect(screen.getByText('Replace')).toBeTruthy();
    expect(screen.queryByTitle('Get API Key')).toBeNull();
  });

  it('Delete removes the key from the account', async () => {
    secretsStore.set({ OpenAI: { last4: 'a1b2', unreadable: false, updatedAt: 'x' } });
    renderManager();
    await act(async () => {
      fireEvent.click(screen.getByText('Delete'));
    });
    await waitFor(() => expect(mocks.removeSecret).toHaveBeenCalledWith('OpenAI'));
  });

  it('local mode unchanged', async () => {
    userSettingsMode.set('local');
    keysEnabled.set(false);

    const { container } = renderManager();
    fireEvent.click(screen.getByTitle('Edit API Key'));
    fireEvent.change(container.querySelector('input[type="password"]')!, { target: { value: 'sk-local' } });
    await act(async () => {
      fireEvent.click(screen.getByTitle('Save API Key'));
    });
    await waitFor(() => expect(mocks.setSecureCookie).toHaveBeenCalled());
    expect(mocks.setSecureCookie.mock.calls[0].slice(0, 2)).toEqual([
      'apiKeys',
      JSON.stringify({ OpenAI: 'sk-local' }),
    ]);
    expect(mocks.saveSecret).not.toHaveBeenCalled();
  });
});
