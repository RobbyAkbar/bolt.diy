import { useStore } from '@nanostores/react';
import type { Terminal as XTerm } from '@xterm/xterm';
import { memo, useEffect, useRef } from 'react';
import { Terminal } from './Terminal';
import { NAME_RE } from '~/lib/run/types';
import { runtime } from '~/lib/runtime-adapter';
import { themeStore } from '~/lib/stores/theme';

/** Tails `rakit-run logs <name>` into a read-only terminal; the exec is killed on name change or unmount. */
export const RunLogTerminal = memo(({ name }: { name: string }) => {
  const theme = useStore(themeStore);
  const termRef = useRef<XTerm>(undefined);

  useEffect(() => {
    const term = termRef.current;

    if (!term || (name !== 'setup' && !NAME_RE.test(name))) {
      return undefined;
    }

    term.clear();

    let stopped = false;
    let kill: (() => void) | undefined;

    void (async () => {
      const proc = await (await runtime).exec(`rakit-run logs ${name} -f -n 200`);
      kill = () => proc.kill();

      if (stopped) {
        proc.kill();
        return;
      }

      const reader = proc.output.getReader();

      while (!stopped) {
        const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }));

        if (done || stopped) {
          break;
        }

        term.write(value ?? '');
      }
    })().catch(() => undefined);

    return () => {
      stopped = true;
      kill?.();
    };
  }, [name]);

  return (
    <Terminal
      id="run-log"
      className="modern-scrollbar h-full overflow-hidden"
      theme={theme}
      readonly
      onTerminalReady={(terminal) => (termRef.current = terminal)}
    />
  );
});
