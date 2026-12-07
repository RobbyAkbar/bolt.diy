interface AutoSnapshotOptions {
  save: () => Promise<void>;
  subscribeFiles: (cb: () => void) => () => void;
  gitHash: () => Promise<string | null>;
  delayMs?: number;
  gitPollMs?: number;
}

/**
 * Saves the project after file or .git changes (debounced) and when the tab is hidden.
 * At most one save runs at a time; a change during a save queues exactly one more.
 */
// shortcut: a tab closed mid-upload loses at most the last ~30 s of changes; upgrade to a keepalive diff upload if that bites.
export function startAutoSnapshot(opts: AutoSnapshotOptions): () => void {
  const { save, subscribeFiles, gitHash, delayMs = 30_000, gitPollMs = 30_000 } = opts;

  let dirty = false;
  let running = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastGit: string | null | undefined;

  const run = async () => {
    if (running || stopped || !dirty) {
      return;
    }

    running = true;
    dirty = false;

    try {
      await save();
    } catch (error) {
      console.error('Autosave failed:', error);
      dirty = true; // retried by the next change, git poll tick, or the timer below
      schedule();
    } finally {
      running = false;
    }

    // A change that arrived mid-save is picked up by its own timer, or here if the timer fired meanwhile.
    if (dirty && timer === undefined) {
      schedule();
    }
  };

  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run();
    }, delayMs);
  };

  const markDirty = () => {
    dirty = true;
    schedule();
  };

  const unsubscribe = subscribeFiles(markDirty);

  const poll = setInterval(async () => {
    try {
      const hash = await gitHash();

      if (lastGit !== undefined && hash !== lastGit && !stopped) {
        markDirty();
      }

      lastGit = hash;
    } catch (error) {
      console.error('Autosave git poll failed:', error);
    }
  }, gitPollMs);

  const onVisibility = () => {
    if (document.visibilityState === 'hidden' && dirty) {
      clearTimeout(timer);
      timer = undefined;
      void run();
    }
  };

  document.addEventListener('visibilitychange', onVisibility);

  return () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(poll);
    unsubscribe();
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
