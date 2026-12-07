import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openDatabase = vi.fn();

vi.mock('~/lib/persistence/db', () => ({
  openDatabase: () => openDatabase(),
  isServerHistory: (db: any) => !!db && db.kind === 'server',
}));

vi.mock('react-toastify', () => ({ toast: { error: vi.fn(), info: vi.fn(), dismiss: vi.fn() } }));

const server = { kind: 'server', userId: 'u1' };
const reply = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

let fetchMock: ReturnType<typeof vi.fn>;

async function load(db: unknown, settings: unknown = null, keys = true) {
  openDatabase.mockResolvedValue(db);
  fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'PUT' ? { ok: true, status: 204 } : reply({ settings, keysEnabled: keys, secrets: {} }),
  );
  vi.stubGlobal('fetch', fetchMock);

  const user = await import('./userSettings');
  const store = await import('./settings');

  return { user, store };
}

const puts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT');

describe('userSettings', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('local mode changes nothing', async () => {
    const { user, store } = await load({});
    const before = JSON.stringify(store.providersStore.get());

    expect(await user.initUserSettings()).toBeNull();
    expect(user.userSettingsMode.get()).toBe('local');
    expect(JSON.stringify(store.providersStore.get())).toBe(before);
    expect(fetchMock).not.toHaveBeenCalledWith('/api/user-settings', expect.anything());
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves pending on its own, with no component mounted', async () => {
    const { user } = await load(server);

    expect(user.userSettingsMode.get()).toBe('pending');
    await vi.advanceTimersByTimeAsync(0);
    expect(user.userSettingsMode.get()).toBe('server');
  });

  it('server mode applies account providers', async () => {
    localStorage.setItem('provider_settings', JSON.stringify({ Anthropic: { settings: { enabled: true } } }));

    const { user, store } = await load(server, {
      providers: { OpenAI: { enabled: true, baseUrl: 'https://x' } },
      selectedProvider: 'OpenAI',
      selectedModel: 'm',
    });

    expect(await user.initUserSettings()).toEqual({ userId: 'u1', settings: expect.anything() });
    expect(store.providersStore.get().OpenAI.settings).toEqual({ enabled: true, baseUrl: 'https://x' });
    expect(store.providersStore.get().Anthropic.settings.enabled).toBe(false);
    expect(user.accountSelection.get()).toEqual({ provider: 'OpenAI', model: 'm' });
  });

  it('updates in server mode PUT once after the debounce and skip localStorage', async () => {
    const { user, store } = await load(server, { providers: {} });
    await user.initUserSettings();

    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    store.updateProviderSettings('OpenAI', { enabled: true });
    store.updateProviderSettings('Anthropic', { enabled: true });

    await vi.advanceTimersByTimeAsync(799);
    expect(puts()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);

    expect(puts()).toHaveLength(1);

    const body = JSON.parse(puts()[0][1].body);
    expect(body.providers.OpenAI.enabled).toBe(true);
    expect(body.providers.Anthropic.enabled).toBe(true);
    expect(setItem).not.toHaveBeenCalledWith('provider_settings', expect.anything());
  });

  it('a change made while pending survives the load', async () => {
    const { user, store } = await load(server, { providers: { OpenAI: { enabled: false } } });

    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    store.updateProviderSettings('OpenAI', { enabled: true });
    await user.initUserSettings();
    expect(setItem).not.toHaveBeenCalledWith('provider_settings', expect.anything());

    expect(store.providersStore.get().OpenAI.settings.enabled).toBe(true);
    await vi.advanceTimersByTimeAsync(800);
    expect(JSON.parse(puts()[0][1].body).providers.OpenAI.enabled).toBe(true);
  });

  it('serverKeysActive is false when keysEnabled is false', async () => {
    const { user } = await load(server, { providers: {} }, false);
    await user.initUserSettings();

    expect(user.userSettingsMode.get()).toBe('server');
    expect(user.serverKeysActive()).toBe(false);
  });

  it('a new account (null settings) starts with every provider disabled', async () => {
    localStorage.setItem('provider_settings', JSON.stringify({ Anthropic: { settings: { enabled: true } } }));

    const { user, store } = await load(server, null);
    await user.initUserSettings();

    expect(store.providersStore.get().Anthropic.settings.enabled).toBe(false);
  });

  it('never PUTs settings after a failed load', async () => {
    const { toast } = await import('react-toastify');
    const { user, store } = await load(server);
    fetchMock.mockResolvedValue({ ok: false, status: 500 });

    expect(await user.initUserSettings()).toEqual({ userId: 'u1', settings: null });
    expect(toast.error).toHaveBeenCalledWith('Could not load settings from your account.');
    expect(user.userSettingsMode.get()).toBe('server');

    store.updateProviderSettings('OpenAI', { enabled: true });
    await vi.advanceTimersByTimeAsync(1000);

    expect(store.providersStore.get().OpenAI.settings.enabled).toBe(true);
    expect(puts()).toHaveLength(0);
  });

  it('falls back to local when the database cannot be opened', async () => {
    const { user } = await load(server);
    openDatabase.mockRejectedValue(new Error('boom'));

    expect(await user.initUserSettings()).toBeNull();
    expect(user.userSettingsMode.get()).toBe('local');
  });
});
