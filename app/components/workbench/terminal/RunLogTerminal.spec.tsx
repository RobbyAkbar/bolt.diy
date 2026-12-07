import { render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RunLogTerminal } from './RunLogTerminal';

const mocks = vi.hoisted(() => ({
  exec: vi.fn(),
  term: { write: vi.fn(), clear: vi.fn() },
}));

vi.mock('~/lib/runtime-adapter', () => ({ runtime: Promise.resolve({ exec: mocks.exec }) }));
vi.mock('~/lib/stores/theme', async () => ({ themeStore: (await import('nanostores')).atom('dark') }));
vi.mock('./Terminal', () => ({
  Terminal: ({ onTerminalReady }: any) => {
    onTerminalReady?.(mocks.term);

    return null;
  },
}));

function fakeProc() {
  let push!: (s: string) => void;

  const output = new ReadableStream<string>({ start: (c) => void (push = (s) => c.enqueue(s)) });

  return { output, exit: new Promise<number>(() => undefined), kill: vi.fn(), push };
}

describe('RunLogTerminal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('spawns rakit-run logs for the selected process', async () => {
    const p = fakeProc();
    mocks.exec.mockResolvedValue(p);
    render(<RunLogTerminal name="web" />);
    await waitFor(() => expect(mocks.exec).toHaveBeenCalledWith('rakit-run logs web -f -n 200'));
    p.push('hello');
    await waitFor(() => expect(mocks.term.write).toHaveBeenCalledWith('hello'));
  });

  it('kills the old stream when the process changes', async () => {
    const a = fakeProc();
    const b = fakeProc();
    mocks.exec.mockResolvedValueOnce(a).mockResolvedValueOnce(b);

    const { rerender, unmount } = render(<RunLogTerminal name="web" />);
    await waitFor(() => expect(mocks.exec).toHaveBeenCalledTimes(1));
    rerender(<RunLogTerminal name="setup" />);
    await waitFor(() => expect(a.kill).toHaveBeenCalled());
    await waitFor(() => expect(mocks.exec).toHaveBeenLastCalledWith('rakit-run logs setup -f -n 200'));
    expect(mocks.term.clear).toHaveBeenCalled();

    // output from the killed stream is ignored
    mocks.term.write.mockClear();
    a.push('stale');
    await new Promise((r) => setTimeout(r, 10));
    expect(mocks.term.write).not.toHaveBeenCalledWith('stale');

    unmount();
    await waitFor(() => expect(b.kill).toHaveBeenCalled());
  });

  it('refuses names that fail the regex', async () => {
    render(<RunLogTerminal name="web; rm -rf /" />);
    await new Promise((r) => setTimeout(r, 10));
    expect(mocks.exec).not.toHaveBeenCalled();
  });
});
