/**
 * `laravel-rust-database-0.1.4/src/model/lifecycle.rs` — model write events and `without_events`.
 * Create/update/delete on models are not on the chirper GET path; this module is ready when writes land.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { EventKey } from "./event.ts";
import { dispatchErased } from "./dispatch.ts";

/** `lifecycle.rs:376-399` */
export class Created<M> {
  model: M;
  constructor(model: M) {
    this.model = model;
  }
}

export class Updated<M> {
  model: M;
  /** Column names that changed; full `Changes<M>` parity comes with model hooks. */
  changedColumns: readonly string[];
  constructor(model: M, changedColumns: readonly string[] = []) {
    this.model = model;
    this.changedColumns = changedColumns;
  }
}

export class Deleted<M> {
  model: M;
  constructor(model: M) {
    this.model = model;
  }
}

const MUTED = new AsyncLocalStorage<true>();

/**
 * Run work without dispatching model events (`lifecycle.rs:405-427`). Hooks still run when ported.
 */
export function withoutEvents<T>(fn: () => T | Promise<T>): T | Promise<T> {
  return MUTED.run(true, fn);
}

/** `lifecycle.rs:429-439` — called after insert/update/delete once model writes exist. */
export async function fireModelEvent<M, E>(
  event: E,
  eventKey: EventKey<E>,
): Promise<void> {
  if (MUTED.getStore() === true) return;
  await dispatchErased(event, eventKey);
}

export function modelEventKey<M>(model: abstract new (...args: never[]) => M) {
  return {
    created: Created as unknown as EventKey<Created<M>>,
    updated: Updated as unknown as EventKey<Updated<M>>,
    deleted: Deleted as unknown as EventKey<Deleted<M>>,
  };
}