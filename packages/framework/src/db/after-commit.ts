/**
 * `db/callbacks.rs` `after_commit`: run work once the current transaction commits, or now when
 * there is no transaction. A rollback drops the work (`callbacks.rs:40-70`).
 *
 * `Database.transaction` captures the list and flushes it after COMMIT, so a failed push does not
 * roll back the data that already committed (`AfterCommitError` in the queue docs).
 *
 * The list is only consulted inside `transaction`, so request paths that never open one pay nothing.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const slots = new AsyncLocalStorage<Array<() => Promise<void>>>();

/** Run `fn` against `pending`. `Database.transaction` flushes `pending` after commit. */
export function captureAfterCommit<T>(pending: Array<() => Promise<void>>, fn: () => T): T {
  return slots.run(pending, fn);
}

export async function flushAfterCommit(pending: Array<() => Promise<void>>): Promise<void> {
  const work = pending.splice(0, pending.length);
  for (const item of work) await item();
}

/**
 * `after_commit` (`callbacks.rs:22`). Inside a transaction the promise resolves when the work is
 * *held*, not when it runs. Outside one, `work` runs now.
 */
/** True while `Database.transaction` is holding work for commit (`callbacks.rs` `current`). */
export function holdingAfterCommit(): boolean {
  return slots.getStore() !== undefined;
}

export function afterCommit(work: () => Promise<void> | void): Promise<void> {
  const pending = slots.getStore();
  if (pending === undefined) return Promise.resolve().then(work);
  pending.push(() => Promise.resolve().then(work));
  return Promise.resolve();
}
