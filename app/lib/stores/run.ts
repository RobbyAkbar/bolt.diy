import { atom, computed, type ReadableAtom } from 'nanostores';
import { parseRunStatus, runCommand, type RunStatus } from '~/lib/run/types';
import type { Runtime } from '~/lib/runtime-adapter';
import { runtimeKind } from '~/lib/runtime-adapter/choice';

export class RunStore {
  #runtime: Promise<Runtime>;

  status = atom<RunStatus | undefined>(undefined);

  /** Process whose log the log tab shows. */
  logTarget = atom<string | undefined>(undefined);

  busy: ReadableAtom<boolean> = computed(this.status, (s) => s?.job?.state === 'running');

  /** `generation` is passed in (not imported) because WorkbenchStore constructs this store. */
  constructor(runtime: Promise<Runtime>, generation: ReadableAtom<number>) {
    this.#runtime = runtime;
    generation.listen(() => {
      this.status.set(undefined);
      this.logTarget.set(undefined);
    });

    if (runtimeKind.get() === 'remote') {
      void runtime.then((rt) =>
        rt.on('run-status', (raw) => this.status.set(parseRunStatus(raw) ?? this.status.get())),
      );
    }
  }

  /** Progress and results arrive through `status`; this only rejects when no status came back. */
  async run(action: 'up' | 'down' | 'restart', names: string[] = []): Promise<void> {
    const proc = await (await this.#runtime).exec(runCommand(action, names, 0));

    let out = '';

    await proc.output.pipeTo(new WritableStream({ write: (chunk) => void (out += chunk) }));

    const code = await proc.exit;
    const last = out.trim().split('\n').at(-1) ?? '';

    if (code === 127) {
      throw new Error('The runner is not installed in this sandbox yet. Reopen the chat and retry.');
    }

    if (code !== 0 && !parseRunStatus(safeJson(last))) {
      throw new Error(out.trim() || `rakit-run exited with code ${code}`);
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
