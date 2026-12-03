/**
 * `laravel-rust-events-0.1.4/src/event/queued.rs` — queued listeners depend on `laravel_queue`.
 *
 * Skipped until the queue crate is ported: dispatch does not push jobs. Register synchronous
 * listeners instead, or call `QueuedListener.push` yourself once a queue exists.
 */

import type { EventKey } from "./event.ts";
import type { Event } from "./event.ts";

/** Shape of `QueuedListener` (`queued.rs:30-80`); no worker runs it in this slice. */
export interface QueuedListener<E = unknown> {
  readonly event: EventKey<E>;
  readonly name: string;
  handle(event: Event<E>): void | Promise<void>;
}

/**
 * Would push a queue job (`queued.rs` via `Dispatcher::__listen_queued`). Always rejects until
 * the queue subsystem exists.
 */
export function pushQueuedListener(_listener: QueuedListener): void {
  throw new Error(
    "queued event listeners require the queue crate; use Dispatcher.listen with a synchronous listener",
  );
}