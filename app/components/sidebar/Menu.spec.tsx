import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Menu } from './Menu.client';
import { t } from '~/lib/i18n';
import { sessionStore } from '~/lib/stores/session';

vi.mock('~/lib/persistence', () => ({
  db: undefined,
  deleteById: vi.fn(),
  getAll: vi.fn().mockResolvedValue([]),
  chatId: { get: () => undefined, subscribe: () => () => undefined },
  useChatHistory: () => ({ duplicateCurrentChat: vi.fn(), exportChat: vi.fn() }),
}));
vi.mock('./ProjectList.client', () => ({ ProjectList: () => null }));

const as = (role: string, companyGit = true) =>
  sessionStore.set({
    status: 'ready',
    me: {
      userId: 'me',
      name: 'Saya',
      email: null,
      role,
      runtimeMode: 'hybrid',
      features: { projects: true, orgModels: false, companyGit },
      logoutUrl: null,
    },
  } as never);

beforeEach(() => vi.stubGlobal('fetch', async () => Response.json({})));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Menu Repo link', () => {
  it.each(['admin', 'developer'])('is shown to %s', (role) => {
    as(role);
    render(<Menu />);
    expect(screen.getByText(t('repos.nav')).closest('a')).toHaveAttribute('href', '/repos');
  });

  it.each(['admin', 'developer'])('is not shown to %s without a company Git host', (role) => {
    as(role, false);
    render(<Menu />);
    expect(screen.queryByText(t('repos.nav'))).toBeNull();
  });

  it('is not shown to business users', () => {
    as('business');
    render(<Menu />);
    expect(screen.queryByText(t('repos.nav'))).toBeNull();
  });
});
