/**
 * The two task-locals a request's `Context` carries beside itself, which `Context::current()`
 * captures and `Context::scope` restores (`context/mod.rs:208-217`, `254-262`):
 *
 * - `callbacks::CURRENT` (`laravel-rust-core-0.1.4/src/db/callbacks.rs:90-133`): the transaction
 *   this task's queries join. `captured` reads it; `restore` re-enters it.
 * - `defaults::CURRENT` (`db/defaults.rs`): the default connection each database manager uses in
 *   this scope, by manager ID (`using_connection`). Every context shares it rather than copying.
 *
 * They live here, free of imports, so the `Context` and the db layer can both reach them.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Executor } from "./driver.ts";

/** `callbacks.rs::CURRENT`. `undefined` is the `None` that `restore` can enter. */
export const transactions = new AsyncLocalStorage<Executor | undefined>();

/** `callbacks::captured` (`callbacks.rs:90`): the transaction in scope, for a context to restore elsewhere. */
export function capturedTransaction(): Executor | undefined {
  return transactions.getStore();
}

/** `defaults::Defaults`: `(manager id, connection name)` pairs, shared by every context. */
export type Defaults = ReadonlyArray<readonly [number, string]>;

const NONE: Defaults = Object.freeze([]);
const defaults = new AsyncLocalStorage<Defaults>();

/** `defaults::current` (`defaults.rs:11`): the scope's defaults, empty outside one. */
export function currentDefaults(): Defaults {
  return defaults.getStore() ?? NONE;
}

/** `defaults::name` (`defaults.rs:15`): the default connection `manager` was told to use in this scope. */
export function defaultName(manager: number): string | undefined {
  const store = defaults.getStore();
  if (store === undefined) return undefined;
  for (const [id, name] of store) if (id === manager) return name;
  return undefined;
}

/** `defaults::using` (`defaults.rs:25`): run `fn` with `name` as `manager`'s default connection. */
export function usingDefault<T>(manager: number, name: string, fn: () => T): T {
  const next: Defaults = [...currentDefaults().filter(([id]) => id !== manager), [manager, name]];
  return defaults.run(next, fn);
}

/** `defaults::sync_scope` / `scope`: run `fn` with `scope`'s defaults. */
export function defaultsScope<T>(scope: Defaults, fn: () => T): T {
  return defaults.run(scope, fn);
}

/** `callbacks::restore` / `sync_restore`: run `fn` in a captured transaction scope. */
export function restoreTransaction<T>(scope: Executor | undefined, fn: () => T): T {
  return transactions.run(scope, fn);
}
