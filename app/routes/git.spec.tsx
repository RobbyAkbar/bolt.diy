import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Index from './git';
import { sessionStore, type Me } from '~/lib/stores/session';

vi.mock('remix-utils/client-only', () => ({ ClientOnly: ({ children }: any) => children() }));
vi.mock('~/components/chat/BaseChat', () => ({ BaseChat: () => <div>Plain chat</div> }));
vi.mock('~/components/git/GitUrlImport.client', () => ({ GitUrlImport: () => <div>Git URL import</div> }));
vi.mock('~/components/header/Header', () => ({ Header: () => null }));
vi.mock('~/components/ui/BackgroundRays', () => ({ default: () => null }));

describe('/git route', () => {
  afterEach(() => {
    cleanup();
    sessionStore.set({ status: 'loading', me: null });
  });

  it('mounts the URL import without a company git host', () => {
    render(<Index />);
    expect(screen.getByText('Git URL import')).toBeTruthy();
  });

  it('renders the plain chat with a company git host', () => {
    sessionStore.set({ status: 'ready', me: { userId: 'u1', features: { companyGit: true } } as unknown as Me });
    render(<Index />);
    expect(screen.queryByText('Git URL import')).toBeNull();
    expect(screen.getByText('Plain chat')).toBeTruthy();
  });
});
