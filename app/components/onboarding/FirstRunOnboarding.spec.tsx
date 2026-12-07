import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstRunOnboarding } from './FirstRunOnboarding';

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
});
