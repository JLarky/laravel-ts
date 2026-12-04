/**
 * `crate::clock::system_now`, in milliseconds. Tests freeze it; production uses `Date.now`.
 * A frozen clock is process-wide, so tests that travel share a file and run one at a time.
 */

let frozen: number | undefined;

export function systemNow(): number {
  return frozen ?? Date.now();
}

export function freezeTime(ms = Date.now()): void {
  frozen = ms;
}

export function travel(ms: number): void {
  frozen = systemNow() + ms;
}

export function unfreeze(): void {
  frozen = undefined;
}

let queue: Promise<void> = Promise.resolve();

/** Run `fn` only after other clock users finish. Bun runs test files in one process. */
export function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(() => undefined, () => undefined);
  return run;
}
