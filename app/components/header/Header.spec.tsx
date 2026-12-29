import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Header } from './Header';
import { llmPolicyStore, type ClientLlmPolicy } from '~/lib/stores/llmPolicy';

const org = {
  mode: 'org',
  noEgress: false,
  webTools: true,
  selectable: true,
  defaults: { agent: { provider: 'OpenAILike', model: 'corp-coder' } },
  models: [{ provider: 'OpenAILike', model: 'corp-coder', label: null, tier: 'B', contextWindow: 32768 }],
} as ClientLlmPolicy;

describe('Header', () => {
  it('toggles the sidebar from the header icon', () => {
    const onToggle = vi.fn();
    document.addEventListener('toggle-sidebar', onToggle);

    render(<Header />);
    fireEvent.click(screen.getByRole('button', { name: 'Toggle sidebar' }));

    expect(onToggle).toHaveBeenCalledOnce();
    document.removeEventListener('toggle-sidebar', onToggle);
  });

  it('shows the no-egress badge only when the policy says so', async () => {
    llmPolicyStore.set({ ...org, noEgress: true });
    render(<Header />);
    expect((await screen.findByRole('status')).textContent).toBe('Code stays inside the network');

    act(() => llmPolicyStore.set(org));
    expect(screen.queryByRole('status')).toBeNull();
    llmPolicyStore.set(null);
  });
});
