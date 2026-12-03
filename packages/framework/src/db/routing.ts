/**
 * Ports `laravel-rust-core-0.1.4/src/db/routing.rs`: the per-request, per-connection routing
 * state that `Context::current().database_routing(id)` resolves (`db.rs::Entry::routing`,
 * `db.rs:469-471`), which every query reads while acquiring its connection
 * (`query.rs::Source::acquire`, `query.rs:102-117`).
 *
 * The states live on the request's `Context` (`context/mod.rs:57`, `database_routing: States`),
 * which `foundation/context.ts` ports. Outside a context there is no routing state — as
 * `Context::current()` returns `None` outside one.
 */

import { Context } from "../foundation/context.ts";

/** `routing.rs::RoutingState`: one connection's read/write decisions for one request. */
export class RoutingState {
  /** `modified`: a write ran on the connection in this request. */
  modified = false;
  /** `force_write`: `use_write_connection_when_reading` overrode the reader for the request. */
  forceWrite = false;
  /** `transactions`: open transactions (and savepoints) on the connection. */
  transactions = 0;
  /** `reader`: the (group id, host index) the request's reads stick to. */
  reader: { group: number; index: number } | undefined;

  /** `routing.rs::uses_writer`: whether a read goes to the writer. */
  usesWriter(sticky: boolean): boolean {
    return this.transactions > 0 || this.forceWrite || (sticky && this.modified);
  }

  /** `routing.rs::mark_modified`: sticky reads stay on the writer once a write ran. */
  markModified(modified: boolean): void {
    if (modified) this.modified = true;
  }
}

/**
 * `routing.rs::States` (`routing.rs:5-17`), one per request `Context`, keyed by connection id.
 * `get` locks the map, creates the state on first use and clones its `Arc`.
 */
export class States {
  readonly #states = new Map<number, RoutingState>();

  get(id: number): RoutingState {
    let state = this.#states.get(id);
    if (state === undefined) {
      state = new RoutingState();
      this.#states.set(id, state);
    }
    return state;
  }
}

/** The single connection this slice registers has a fixed identity (`db.rs::Entry::id`). */
export const CONNECTION_ID = 1;

/**
 * `Context::current().map(|context| context.database_routing(id))` (`db.rs:469`): the request's
 * routing state for `id`, created on first use. `undefined` outside a context, as `Context::current()`
 * returns `None` there. `Context.current()` is a new handle on the context each time, as in Rust.
 */
export function routingState(id: number): RoutingState | undefined {
  return Context.current()?.databaseRouting(id);
}
