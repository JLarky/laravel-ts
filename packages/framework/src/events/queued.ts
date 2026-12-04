/**
 * `laravel-rust-events-0.1.4/src/event/queued.rs`.
 *
 * The registry lives here so `events` does not import `queue`. `queue/listeners.ts` installs the
 * pusher when the queue package loads. With no pusher, a registered listener throws the same
 * "needs the queue" error the stub used to.
 */

import type { EventKey } from "./event.ts";

export interface QueuedListener<E = unknown> {
  readonly event: EventKey<E>;
  readonly name: string;
  shouldQueue?: (event: unknown) => boolean | Promise<boolean>;
  dispatch: (event: unknown) => Promise<void>;
}

const listeners = new Map<EventKey<unknown>, QueuedListener[]>();

type Push = (listener: QueuedListener, event: unknown) => Promise<void>;
let pusher: Push | undefined;

/** Called once from `queue/listeners.ts`. */
export function installQueuedListenerPush(push: Push): void {
  pusher = push;
}

export function registerQueuedListener(listener: QueuedListener): void {
  const list = listeners.get(listener.event) ?? [];
  list.push(listener);
  listeners.set(listener.event, list);
}

/**
 * After synchronous listeners, when the event fake did not record the event
 * (`faked events queue no listeners`).
 */
export async function pushQueuedListeners<E>(eventKey: EventKey<E>, event: E, faked: boolean): Promise<void> {
  if (faked) return;
  const list = listeners.get(eventKey);
  if (list === undefined || list.length === 0) return;
  if (pusher === undefined) {
    throw new Error(
      "queued event listeners require the queue crate; use Dispatcher.listen with a synchronous listener",
    );
  }
  for (const listener of list) await pusher(listener, event);
}

/** @deprecated Register with `queuedListener` from `@laravel-ts/framework/queue`. */
export function pushQueuedListener(_listener: QueuedListener): void {
  throw new Error(
    "queued event listeners require the queue crate; use Dispatcher.listen with a synchronous listener",
  );
}
