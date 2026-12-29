import { WORKDIR } from './parse.js';
import type { SandboxInfo, SandboxProvider } from './provider.js';

export interface ManagerConfig {
  image: string;
  cpus: number;
  memoryMb: number;
  pids: number;
  maxPerUser: number;
  maxGlobal: number;
  idleStopMs: number;
  preemptIdleMs: number;
  volumeTtlMs: number;
}

export class CapacityError extends Error {}
export class NotFoundError extends Error {}

type Entry = { info: SandboxInfo; lastUsed: number; stoppedAt?: number; evicted?: true };

export class SandboxManager {
  #entries = new Map<string, Entry>();

  // open() reads and changes the running set across awaits; serialise it so limits cannot be raced past.
  #queue: Promise<unknown> = Promise.resolve();

  // shortcut: the "fresh" set is in memory only; a service restart during a restore makes a half-restored volume count as whole — keep a marker on the volume if that happens.
  #fresh = new Set<string>();

  constructor(
    private provider: SandboxProvider,
    private config: ManagerConfig,
    private now: () => number = Date.now,
    private retain: (id: string) => Promise<boolean> = async () => false,
  ) {}

  /** Adopt sandboxes that survived a service restart. */
  async init() {
    for (const info of await this.provider.list()) {
      this.#entries.set(info.id, {
        info,
        lastUsed: this.now(),
        stoppedAt: info.running ? undefined : (info.stoppedAt ?? this.now()),
      });
    }
  }

  openById(owner: string, id: string): Promise<{ id: string; workdir: typeof WORKDIR; fresh: boolean }> {
    return this.#enqueue(() => this.#open(owner, id, id));
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => undefined);

    return result;
  }

  /** The quota follows whoever holds the lease. */
  assign(id: string, owner: string) {
    const entry = this.#entries.get(id);

    if (entry) {
      entry.info.owner = owner;
    }
  }

  isFresh(id: string) {
    return this.#fresh.has(id);
  }

  settle(id: string) {
    this.#fresh.delete(id);
  }

  info(id: string): SandboxInfo | undefined {
    const entry = this.#entries.get(id);

    return entry && { ...entry.info };
  }

  /**
   * Stopped to keep its owner within the per-user limit, and not opened since. Its page is told so instead of being
   * left to open it again: that would stop the workspace the user moved to, whose page would do the same in turn.
   */
  evicted(id: string) {
    return this.#entries.get(id)?.evicted === true;
  }

  async stopById(id: string) {
    const entry = this.#entries.get(id);

    if (!entry) {
      throw new NotFoundError('Sandbox not found');
    }

    await this.#stop(entry);
  }

  async #open(
    owner: string,
    chatId: string,
    id: string,
  ): Promise<{ id: string; workdir: typeof WORKDIR; fresh: boolean }> {
    const running = () => [...this.#entries.values()].filter((e) => e.info.running && e.info.id !== id);

    const mine = running()
      .filter((e) => e.info.owner === owner)
      .sort((a, b) => a.lastUsed - b.lastUsed);

    for (const entry of mine.slice(0, Math.max(0, mine.length - this.config.maxPerUser + 1))) {
      // Before the stop: a call under way while the container goes down must already be answered as evicted.
      entry.evicted = true;

      try {
        await this.#stop(entry);
      } catch (error) {
        delete entry.evicted;
        throw error;
      }
    }

    if (!this.#entries.get(id)?.info.running && running().length >= this.config.maxGlobal) {
      const idle = running()
        .filter((e) => this.now() - e.lastUsed > this.config.preemptIdleMs)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];

      if (!idle) {
        throw new CapacityError(`All ${this.config.maxGlobal} sandboxes are busy. Try again in a few minutes.`);
      }

      await this.#stop(idle);
    }

    const { createdVolume } = await this.provider.ensure({
      id,
      owner,
      chatId,
      image: this.config.image,
      cpus: this.config.cpus,
      memoryBytes: this.config.memoryMb * 1024 * 1024,
      pidsLimit: this.config.pids,
    });
    this.#entries.set(id, { info: { id, owner, chatId, running: true }, lastUsed: this.now() });

    if (createdVolume) {
      this.#fresh.add(id);
    }

    return { id, workdir: WORKDIR, fresh: this.#fresh.has(id) };
  }

  /** Whether a sandbox exists at all (used to gate TLS certificates for preview hosts). */
  has(id: string) {
    return this.#entries.has(id);
  }

  touch(id: string) {
    const entry = this.#entries.get(id);

    if (entry) {
      entry.lastUsed = this.now();
    }
  }

  async sweep() {
    for (const entry of [...this.#entries.values()]) {
      if (entry.info.running && this.now() - entry.lastUsed > this.config.idleStopMs) {
        await this.#stop(entry);
      } else if (!entry.info.running && this.now() - (entry.stoppedAt ?? this.now()) > this.config.volumeTtlMs) {
        // Fail closed: if the app cannot answer, keep the volume.
        if (await this.retain(entry.info.id).catch(() => true)) {
          entry.stoppedAt = this.now();
          continue;
        }

        await this.provider.destroy(entry.info.id, { removeVolume: true });
        this.#entries.delete(entry.info.id);
        this.#fresh.delete(entry.info.id);
      }
    }
  }

  async #stop(entry: Entry) {
    await this.provider.stop(entry.info.id);
    entry.info.running = false;
    entry.stoppedAt = this.now();
  }
}
