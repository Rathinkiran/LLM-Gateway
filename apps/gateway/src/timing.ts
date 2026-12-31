import { setTimeout as sleep } from 'node:timers/promises';

/** Waits, but stops early with the signal's own reason if it aborts. */
export async function pause(ms: number, signal: AbortSignal): Promise<void> {
  await sleep(ms, undefined, { signal }).catch(() => signal.throwIfAborted());
}

/** Stops waiting for `work` when the signal aborts, with the signal's own reason. The work itself goes on. */
export function orAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** Stops waiting for `work` after `ms`. The work itself is not cancelled. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`No answer within ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Connection errors often have an empty message and only a code. */
export function describeError(error: unknown): string {
  const { message, code } = error as { message?: string; code?: string };
  return message || code || String(error);
}

/** Remembers a failure for a moment, so an outage does not make every request wait for its own timeout. */
export class CoolOff {
  private until = 0;

  constructor(private readonly ms = 1000) {}

  get active(): boolean {
    return performance.now() < this.until;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active) throw new Error('Skipped, because it failed a moment ago');
    try {
      return await work();
    } catch (error) {
      this.until = performance.now() + this.ms;
      throw error;
    }
  }
}
