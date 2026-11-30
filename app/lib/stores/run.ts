import { atom, computed, type ReadableAtom, type WritableAtom } from 'nanostores';
import { NON_WEB_PORTS, parseRunStatus, runCommand, type RunStatus } from '~/lib/run/types';
import type { Runtime } from '~/lib/runtime-adapter';

export class RunStore {
  #runtime: Promise<Runtime>;

  status = atom<RunStatus | undefined>(undefined);

  /** Process whose log the log tab shows. */
  logTarget = atom<string | undefined>(undefined);

  busy: ReadableAtom<boolean> = computed(this.status, (s) => s?.job?.state === 'running');

  /** `generation` is passed in (not imported) because WorkbenchStore constructs this store. */
  constructor(
    runtime: Promise<Runtime>,
    generation: ReadableAtom<number>,
    preferredPort: WritableAtom<number | undefined> = atom(undefined),
  ) {
    this.#runtime = runtime;

    // Status is kept: loading a chat bumps the generation after the sandbox pushed it, and pushes only repeat on change.
    generation.listen(() => this.logTarget.set(undefined));

    // Unconditional: runtimeKind is only set after the runtime resolves, and WebContainer's on('run-status') is a no-op.
    void runtime.then((rt) =>
      rt.on('run-status', (raw) => {
        const next = parseRunStatus(raw);

        if (!next) {
          return;
        }

        const chosen =
          next.processes.find((p) => p.preview) ?? next.processes.find((p) => p.port && !NON_WEB_PORTS.has(p.port));

        const was = this.status.get()?.processes.find((p) => p.name === chosen?.name);

        if (chosen?.port && chosen.state === 'running' && was?.state !== 'running') {
          preferredPort.set(chosen.port);
        }

        this.status.set(next);
      }),
    );
  }

  /** Progress arrives through `status`; this resolves with the runner's reply and only rejects when none came back. */
  async run(action: 'up' | 'down' | 'restart', names: string[] = []): Promise<RunStatus | undefined> {
    const proc = await (await this.#runtime).exec(runCommand(action, names, 0));

    let out = '';

    await proc.output.pipeTo(new WritableStream({ write: (chunk) => void (out += chunk) }));

    const code = await proc.exit;
    const last = out.trim().split('\n').at(-1) ?? '';

    if (code === 127) {
      throw new Error('The runner is not installed in this sandbox yet. Reopen the chat and retry.');
    }

    const reply = parseRunStatus(safeJson(last));

    if (code !== 0 && !reply) {
      throw new Error(out.trim() || `rakit-run exited with code ${code}`);
    }

    return reply;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
