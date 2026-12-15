import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EgressPage } from './EgressPage';
import { t } from '~/lib/i18n';

const rules = (action5: 'accept' | 'reject') => [
  { step: 1, action: 'reject', what: 'host' },
  { step: 2, action: 'accept', what: '10.0.0.2' },
  { step: 3, action: 'accept', what: '10.20.0.0/16' },
  { step: 4, action: 'reject', what: '10.0.0.0/8' },
  { step: 5, action: action5, what: 'internet' },
];

let body: unknown;

beforeEach(() => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status: 200 }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('EgressPage', () => {
  it('shows the five steps in order in a table and no controls', async () => {
    body = {
      source: '/etc/rakit/egress.env',
      config: { internet: 'on', dns: [], allow: [] },
      rules: rules('accept'),
      error: null,
    };
    render(<EgressPage />);

    const table = await screen.findByRole('table');

    const text = within(table)
      .getAllByRole('row')
      .slice(1)
      .map((r) => r.textContent ?? '');

    for (const [i, row] of text.entries()) {
      expect(row).toContain(t(`admin.egress.step.${i + 1}`));
    }

    expect(screen.getByText(t('admin.egress.internet.on'))).toBeTruthy();
    expect(document.querySelectorAll('button, input, select, textarea')).toHaveLength(0);

    const note = screen.getByText(t('admin.egress.howToChange'));
    expect(note.textContent).toContain('/etc/rakit/egress.env');
    expect(note.textContent).toContain('verify-sandbox-host.sh');
  });

  it('mode off shows the closed label', async () => {
    body = {
      source: '/etc/rakit/egress.env',
      config: { internet: 'off', dns: ['10.0.0.2'], allow: [] },
      rules: rules('reject'),
      error: null,
    };
    render(<EgressPage />);

    expect(await screen.findByText(t('admin.egress.internet.off'))).toBeTruthy();
  });

  it('shows the error in an alert', async () => {
    body = { source: '/etc/rakit/egress.env', config: null, rules: [], error: 'RAKIT_EGRESS_ALLOW bad' };
    render(<EgressPage />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(t('admin.egress.invalid', { error: 'RAKIT_EGRESS_ALLOW bad' }));
  });
});
