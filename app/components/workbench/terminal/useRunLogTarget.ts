import { useStore } from '@nanostores/react';
import { useEffect, useState } from 'react';
import type { RunStatus } from '~/lib/run/types';
import { workbenchStore } from '~/lib/stores/workbench';

/**
 * Which process the Run tab shows. `run.logTarget` is a one-shot request (header dots): it is consumed here, so a
 * repeat click on the same dot fires again. The default (first failed process, else the first) is pinned until the
 * user picks, so status polls don't swap the log under them.
 */
export function useRunLogTarget(showRun: boolean, status: RunStatus | undefined, onRequest: () => void) {
  const request = useStore(workbenchStore.run.logTarget);
  const [picked, setPicked] = useState<string>();
  const [pinned, setPinned] = useState<string>();

  const targets = [...(status?.processes.map((p) => p.name) ?? []), ...(status?.setup ? ['setup'] : [])];

  const fallback = (
    status?.processes.find((p) => ['failed', 'exited', 'blocked'].includes(p.state)) ?? status?.processes[0]
  )?.name;

  useEffect(() => {
    if (request && showRun) {
      setPicked(request);
      onRequest();
      workbenchStore.run.logTarget.set(undefined);
    }
  }, [request, showRun]);

  useEffect(() => {
    if (!picked && !pinned && fallback) {
      setPinned(fallback);
    }
  }, [picked, pinned, fallback]);

  const pick = (name: string) => setPicked(name);
  const wanted = picked ?? pinned;

  return { targets, target: wanted && targets.includes(wanted) ? wanted : fallback, pick };
}
