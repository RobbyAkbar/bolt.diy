import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstRunOnboarding } from './FirstRunOnboarding';
import { sessionStore, type Me } from '~/lib/stores/session';

const mocks = vi.hoisted(() => ({ fetchUserSettings: vi.fn() }));

vi.mock('~/lib/persistence/db', () => ({
  openDatabase: () => Promise.resolve({ kind: 'server', userId: 'u1' }),
  isServerHistory: (db: any) => db?.kind === 'server',
  getAll: () => Promise.resolve([]),
}));
vi.mock('~/lib/persistence/serverSettings', () => ({ fetchUserSettings: mocks.fetchUserSettings }));
vi.mock('~/lib/stores/userSettings', () => ({
  initUserSettings: () => Promise.resolve(null),
  saveSecret: vi.fn(),
  serverKeysActive: () => false,
}));
vi.mock('~/lib/stores/settings', () => ({ providersStore: { get: () => ({}) }, updateProviderSettings: vi.fn() }));

const COMPLETED_KEY = 'bolt_onboarding_completed';

describe('FirstRunOnboarding when signed in', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => cleanup());

  it('stays closed and marks setup done when the account already has settings', async () => {
    mocks.fetchUserSettings.mockResolvedValue({ settings: { providers: {} }, keysEnabled: true, secrets: {} });
    render(<FirstRunOnboarding />);
    await waitFor(() => expect(localStorage.getItem(COMPLETED_KEY)).toBe('true'));
    expect(screen.queryByText('Welcome to RakIT')).toBeNull();
  });

  it('stays closed when the account has only a saved key', async () => {
    mocks.fetchUserSettings.mockResolvedValue({
      settings: null,
      keysEnabled: true,
      secrets: { OpenAI: { last4: '1234', unreadable: false, updatedAt: '' } },
    });
    render(<FirstRunOnboarding />);
    await waitFor(() => expect(localStorage.getItem(COMPLETED_KEY)).toBe('true'));
  });

  it('opens for a new account with nothing saved', async () => {
    mocks.fetchUserSettings.mockResolvedValue({ settings: null, keysEnabled: true, secrets: {} });
    render(<FirstRunOnboarding />);
    expect(await screen.findByText('Welcome to RakIT')).toBeTruthy();
    expect(localStorage.getItem(COMPLETED_KEY)).toBeNull();
  });

  it('org mode skips the provider step', async () => {
    sessionStore.set({
      status: 'ready',
      me: { userId: 'u1', features: { projects: false, orgModels: true } } as Me,
    });
    mocks.fetchUserSettings.mockResolvedValue({ settings: null, keysEnabled: true, secrets: {} });
    render(<FirstRunOnboarding />);
    expect(await screen.findByText('Welcome to RakIT')).toBeTruthy();
    expect(screen.queryByText(/Connect an AI provider/)).toBeNull();
    expect(screen.getByText(/Step 1 of 3/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText(/MCP servers/)).toBeTruthy();
    expect(screen.getByText(/Step 2 of 3/)).toBeTruthy();
    expect(screen.queryByText(/Connect an AI provider/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByText(/Your profile/)).toBeTruthy();
    expect(screen.queryByText(/Connect an AI provider/)).toBeNull();
    sessionStore.set({ status: 'loading', me: null });
  });
});
