import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RequirementsSummaryCard, RequirementsToolCard, requirementsToolLabel } from './RequirementsSummaryCard';
import type { Requirements } from '~/lib/common/requirements';
import { requirementsCardActions } from '~/lib/requirements/client';
import { currentProject, type OpenProject } from '~/lib/stores/project';

const doc: Requirements = {
  version: 1,
  summary: 'Aplikasi gudang',
  users: ['admin'],
  items: [
    {
      id: 'K-1',
      title: 'Catat barang masuk',
      story: 'Sebagai admin, saya ingin mencatat barang masuk.',
      acceptance: ['Barang tersimpan'],
      priority: 'must',
      status: 'proposed',
      origin: 'interview',
    },
    {
      id: 'K-2',
      title: 'Laporan stok',
      story: 'Sebagai pemilik, saya ingin melihat stok.',
      acceptance: [],
      priority: 'should',
      status: 'proposed',
      origin: 'interview',
    },
  ],
  data: [],
  screens: [],
  outOfScope: [],
  openQuestions: [],
};

describe('RequirementsSummaryCard', () => {
  afterEach(cleanup);

  const setup = (readOnly = false, started = true) => {
    const onBuild = vi.fn(async () => started);
    const onRevise = vi.fn();
    render(<RequirementsSummaryCard doc={doc} readOnly={readOnly} onBuild={onBuild} onRevise={onRevise} />);

    return {
      onBuild,
      onRevise,
      build: screen.getByRole('button', { name: 'Build the app' }) as HTMLButtonElement,
      revise: screen.getByRole('button', { name: 'Change first' }) as HTMLButtonElement,
    };
  };

  it('lists the item titles under the summary title', () => {
    setup();
    expect(screen.getByText('Requirements ready')).toBeTruthy();
    expect(screen.getByText('Catat barang masuk')).toBeTruthy();
    expect(screen.getByText('Laporan stok')).toBeTruthy();
  });

  it('Build the app calls onBuild once, even when clicked twice', () => {
    const { build, onBuild, onRevise } = setup();
    fireEvent.click(build);
    fireEvent.click(build);
    expect(onBuild).toHaveBeenCalledTimes(1);
    expect(onRevise).not.toHaveBeenCalled();
  });

  it('a build that could not start (broken requirements.json) leaves Build the app clickable again', async () => {
    const { build, onBuild } = setup(false, false);
    fireEvent.click(build);
    expect(build.disabled).toBe(true);

    await waitFor(() => expect(build.disabled).toBe(false));
    fireEvent.click(build);
    expect(onBuild).toHaveBeenCalledTimes(2);
  });

  it('a build that started keeps Build the app disabled', async () => {
    const { build } = setup();
    fireEvent.click(build);
    await Promise.resolve();
    await Promise.resolve();
    expect(build.disabled).toBe(true);
  });

  it('Change first calls onRevise', () => {
    const { revise, onBuild, onRevise } = setup();
    fireEvent.click(revise);
    expect(onRevise).toHaveBeenCalledTimes(1);
    expect(onBuild).not.toHaveBeenCalled();
  });

  it('readOnly (no lease) disables both buttons', () => {
    const { build, revise, onBuild, onRevise } = setup(true);
    expect(build.disabled).toBe(true);
    expect(revise.disabled).toBe(true);
    fireEvent.click(build);
    fireEvent.click(revise);
    expect(onBuild).not.toHaveBeenCalled();
    expect(onRevise).not.toHaveBeenCalled();
  });
});

describe('RequirementsToolCard', () => {
  afterEach(() => {
    cleanup();
    requirementsCardActions.set(null);
    currentProject.set(undefined);
  });

  const part = (done: boolean, output: unknown, toolName = 'requirements_update') => ({
    type: `tool-${toolName}`,
    toolCallId: 'r1',
    state: 'output-available',
    input: { document: doc, done },
    output,
  });

  it('shows the card only for a saved call that finished the interview', () => {
    const { rerender } = render(<RequirementsToolCard tool={part(false, { saved: true })} />);
    expect(screen.queryByText('Requirements ready')).toBeNull();

    rerender(<RequirementsToolCard tool={part(true, { isError: true, error: 'x' })} />);
    expect(screen.queryByText('Requirements ready')).toBeNull();

    rerender(<RequirementsToolCard tool={part(true, { saved: true }, 'agent_plan')} />);
    expect(screen.queryByText('Requirements ready')).toBeNull();

    rerender(<RequirementsToolCard tool={part(true, { saved: true, items: 2, done: true })} />);
    expect(screen.getByText('Requirements ready')).toBeTruthy();
  });

  it('runs the registered actions, and is read-only without the lease', () => {
    const actions = { build: vi.fn(async () => true), revise: vi.fn() };
    requirementsCardActions.set(actions);

    render(<RequirementsToolCard tool={part(true, { saved: true })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Change first' }));
    fireEvent.click(screen.getByRole('button', { name: 'Build the app' }));
    expect(actions.revise).toHaveBeenCalledTimes(1);
    expect(actions.build).toHaveBeenCalledTimes(1);

    cleanup();
    currentProject.set({ id: 'p1', name: 'Gudang', role: 'viewer', held: false } as unknown as OpenProject);
    render(<RequirementsToolCard tool={part(true, { saved: true })} />);
    expect((screen.getByRole('button', { name: 'Build the app' }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('requirementsToolLabel', () => {
  it('names the requirements_update call in plain words, not by its tool name', () => {
    expect(requirementsToolLabel('input-available')).toBe('Recording requirements');
    expect(requirementsToolLabel('output-available')).toBe('Requirements recorded');
    expect(requirementsToolLabel('output-error')).toBe('Requirements not saved');
  });
});
