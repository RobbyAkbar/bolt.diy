import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RunControls, SETUP_RUN_PROMPT } from './RunControls';
import type { RunProcessStatus, RunStatus } from '~/lib/run/types';
import { runtimeKind } from '~/lib/runtime-adapter/choice';
import { workbenchStore } from '~/lib/stores/workbench';

const mocks = vi.hoisted(() => ({ toastError: vi.fn(), toastInfo: vi.fn() }));

vi.mock('react-toastify', () => ({ toast: { error: mocks.toastError, info: mocks.toastInfo } }));

vi.mock('~/lib/stores/workbench', async () => {
  const { atom, computed } = await import('nanostores');
  const status = atom<RunStatus | undefined>(undefined);

  return {
    workbenchStore: {
      run: {
        status,
        busy: computed(status, (s) => s?.job?.state === 'running'),
        logTarget: atom<string | undefined>(undefined),
        run: vi.fn(async () => undefined),
      },
      currentView: atom('code'),
      actionAlert: atom(undefined),
      toggleTerminal: vi.fn(),
      setSelectedFile: vi.fn(),
    },
  };
});

const run = workbenchStore.run as any;

const proc = (name: string, state: RunProcessStatus['state'], extra: Partial<RunProcessStatus> = {}) => ({
  name,
  state,
  ...extra,
});
const setStatus = (s: Partial<RunStatus>) =>
  act(() => run.status.set({ runner: 'r', config: 'ok', processes: [], ...s }));

describe('RunControls', () => {
  const sendMessage = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    runtimeKind.set('remote');
    run.status.set(undefined);
    run.logTarget.set(undefined);
    (workbenchStore.currentView as any).set('code');
    (workbenchStore.actionAlert as any).set(undefined);
  });

  it('renders nothing on webcontainer', () => {
    runtimeKind.set('webcontainer');
    setStatus({ processes: [proc('web', 'stopped')] });

    const { container } = render(<RunControls sendMessage={sendMessage} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('renders nothing without a status', () => {
    const { container } = render(<RunControls sendMessage={sendMessage} />);

    expect(container).toBeEmptyDOMElement();
  });

  it('sends the setup prompt when run.json is missing', () => {
    setStatus({ config: 'missing' });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    expect(sendMessage).toHaveBeenCalledWith(SETUP_RUN_PROMPT);
    expect(run.run).not.toHaveBeenCalled();
  });

  it('disables Run and opens run.json when it is invalid', () => {
    setStatus({ config: 'invalid', error: 'bad port' });
    render(<RunControls sendMessage={sendMessage} />);

    const runButton = screen.getByRole('button', { name: 'Run' });

    expect(runButton).toBeDisabled();
    expect(runButton).toHaveAttribute('title', 'bad port');

    fireEvent.click(screen.getByRole('button', { name: 'Open run.json' }));

    expect(workbenchStore.setSelectedFile).toHaveBeenCalledWith('/home/project/.rakit/run.json');
    expect(workbenchStore.currentView.get()).toBe('code');
  });

  it('shows Stop for running processes while run.json is invalid', () => {
    setStatus({ config: 'invalid', error: 'bad port', processes: [proc('web', 'running', { port: 3000 })] });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));

    expect(run.run).toHaveBeenCalledWith('down');
    expect(screen.getByRole('button', { name: 'web: running' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open run.json' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
  });

  it('shows Stop for running processes while run.json is missing', () => {
    setStatus({ config: 'missing', processes: [proc('web', 'running')] });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));

    expect(run.run).toHaveBeenCalledWith('down');
    expect(screen.queryByRole('button', { name: 'Run' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Restart' })).toBeNull();
  });

  it('offers Run when nothing is running', () => {
    setStatus({ processes: [proc('web', 'stopped')] });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));

    expect(run.run).toHaveBeenCalledWith('up');
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });

  it('offers Restart and Stop when something is running', () => {
    setStatus({ processes: [proc('web', 'running')] });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));

    expect(run.run).toHaveBeenNthCalledWith(1, 'restart');
    expect(run.run).toHaveBeenNthCalledWith(2, 'down');
  });

  it('shows the setup step and disables buttons while busy', () => {
    setStatus({
      processes: [proc('web', 'stopped')],
      job: { id: 'j', action: 'up', names: [], state: 'running', startedAt: 1 },
      setup: { state: 'running', step: 'npm install' },
    });
    render(<RunControls sendMessage={sendMessage} />);

    expect(screen.getByRole('button', { name: /Run/ })).toBeDisabled();
    expect(screen.getByText('npm install')).toBeInTheDocument();
  });

  it('shows one dot per process that opens its log', () => {
    setStatus({ processes: [proc('web', 'running'), proc('db', 'failed')] });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'db: failed' }));

    expect(screen.getByRole('button', { name: 'web: running' })).toBeInTheDocument();
    expect(run.logTarget.get()).toBe('db');
    expect(workbenchStore.toggleTerminal).toHaveBeenCalledWith(true);
  });

  it('toasts when run() rejects', async () => {
    run.run.mockRejectedValueOnce(new Error('no runner'));
    setStatus({ processes: [proc('web', 'stopped')] });
    render(<RunControls sendMessage={sendMessage} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });

    expect(mocks.toastError).toHaveBeenCalledWith('no runner');
  });

  const job = (id: string, state: 'running' | 'done') => ({
    id,
    action: 'up' as const,
    names: [],
    state,
    startedAt: 1, // far in the past: matching must not depend on clocks
  });

  const clickRunThen = (jobStatus: Partial<RunStatus>, before?: Partial<RunStatus>) => {
    setStatus({ processes: [proc('web', 'stopped')], ...before });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    setStatus({ ...jobStatus, job: job('j1', 'running') });
    setStatus({ ...jobStatus, job: job('j1', 'done') });
  };

  it('switches to preview after a successful Run', () => {
    clickRunThen({ processes: [proc('web', 'running', { port: 3000 })] });

    expect(workbenchStore.currentView.get()).toBe('preview');
    expect(workbenchStore.actionAlert.get()).toBeUndefined();
  });

  it('stays on the current view after a Run whose processes have no port', () => {
    clickRunThen({ processes: [proc('worker', 'running')] });

    expect(workbenchStore.currentView.get()).toBe('code');
  });

  it('does not arm when the run was busy', async () => {
    run.run.mockResolvedValueOnce({
      runner: 'r',
      config: 'ok',
      processes: [],
      busy: { action: 'down', names: [] },
    });
    setStatus({ processes: [proc('web', 'stopped')] });
    render(<RunControls sendMessage={sendMessage} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    });
    setStatus({ processes: [proc('web', 'running', { port: 3000 })], job: job('j1', 'running') });
    setStatus({ processes: [proc('web', 'running', { port: 3000 })], job: job('j1', 'done') });

    expect(mocks.toastInfo).toHaveBeenCalledWith('Another run job is in progress');
    expect(workbenchStore.currentView.get()).toBe('code');
  });

  it('matches the new job by id even when its startedAt is earlier than the click', () => {
    clickRunThen({ processes: [proc('web', 'running', { port: 3000 })] }, { job: job('old', 'done') });

    expect(workbenchStore.currentView.get()).toBe('preview');
  });

  it('ignores a done job that was already present before the click', () => {
    setStatus({ processes: [proc('web', 'stopped')], job: job('old', 'done') });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    setStatus({ processes: [proc('api', 'failed', { error: 'x' })], job: job('old', 'done') });

    expect(workbenchStore.currentView.get()).toBe('code');
    expect(workbenchStore.actionAlert.get()).toBeUndefined();
  });

  it('Stop disarms a pending Run watch', () => {
    setStatus({ processes: [proc('web', 'stopped')] });
    render(<RunControls sendMessage={sendMessage} />);
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    setStatus({ processes: [proc('web', 'running')] });
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    setStatus({ processes: [proc('web', 'running')], job: job('j1', 'done') });

    expect(workbenchStore.currentView.get()).toBe('code');
  });

  it('does not switch to preview for a job it did not start', () => {
    setStatus({ processes: [proc('web', 'running')] });
    render(<RunControls sendMessage={sendMessage} />);
    setStatus({
      processes: [proc('web', 'running')],
      job: { id: 'old', action: 'up', names: [], state: 'done', startedAt: 1 },
    });

    expect(workbenchStore.currentView.get()).toBe('code');
  });

  it('raises one alert with the log tail after a failed Run', () => {
    const alerts: unknown[] = [];

    workbenchStore.actionAlert.listen((a) => alerts.push(a));
    clickRunThen({ processes: [proc('api', 'failed', { error: 'boom', logTail: ['a', 'b'] })] });
    setStatus({
      processes: [proc('api', 'failed', { error: 'boom', logTail: ['a', 'b'] })],
      job: job('j1', 'done'),
    });

    expect(alerts).toEqual([{ type: 'error', title: 'Run failed: api', description: 'boom', content: 'a\nb' }]);
    expect(workbenchStore.currentView.get()).toBe('code');
  });
});
