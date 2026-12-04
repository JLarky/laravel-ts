/**
 * `laravel-rust-events-0.1.4/src/event/mod.rs` — `dispatch`, `dispatch_background`, `dispatch_erased`.
 *
 * Broadcasting (`crate::broadcast::dispatch`) is not ported on this slice; listeners run synchronously
 * in the caller's async context. Transaction hold until commit (`hold`, `mod.rs:497-518`) is skipped
 * until the db layer ports `after_commit` (`db/callbacks.rs`).
 */

import { capturedTransaction } from "../db/scope.ts";
import { Context } from "../foundation/context.ts";
import type { Services } from "../foundation/container.ts";
import { Dispatcher } from "./dispatcher.ts";
import type { EventKey } from "./event.ts";
import { interceptFake } from "./fake.ts";
import { pushQueuedListeners } from "./queued.ts";

function dispatcherOf(services: Services): Dispatcher {
  const dispatcher = services.built(Dispatcher);
  if (dispatcher === undefined) {
    throw new Error("the application was built without a `Dispatcher`, which is a bug in Laravel");
  }
  return dispatcher;
}

/**
 * Dispatch an event and await its listeners in registration order (`mod.rs:407-448`).
 * The first listener error stops the rest; cancelled work is left to the runtime (no explicit abort handle).
 */
export async function dispatch<E>(event: E, eventKey: EventKey<E>): Promise<void> {
  return dispatchWithContext(event, eventKey, "laravel::event::dispatch()");
}

async function dispatchWithContext<E>(
  event: E,
  eventKey: EventKey<E>,
  helper: string,
): Promise<void> {
  const context = Context.expect(helper);
  const dispatcher = dispatcherOf(context.services());

  // When inside a transaction, only `at_dispatch` listeners would run immediately in Rust.
  // Without `after_commit`, run all listeners now unless every listener defers (not modeled).
  if (capturedTransaction() !== undefined && !dispatcher.runsAtDispatch(eventKey)) {
    // Skipped: defer non-at_dispatch listeners until commit (`mod.rs:489-492`).
  }

  await dispatcher.run(eventKey, event, context.services(), () => true);
  await pushQueuedListeners(eventKey, event, dispatcher.fakes.records(eventKey));
}

/**
 * `dispatch_background` (`mod.rs:552-588`): schedule listeners without awaiting them.
 * Uses a microtask in the current context instead of Tokio background admission.
 */
export function dispatchBackground<E>(event: E, eventKey: EventKey<E>): void {
  const context = Context.expect("laravel::event::dispatch_background()");
  const dispatcher = dispatcherOf(context.services());
  if (interceptFake(dispatcher.fakes, eventKey, event)) return;

  const run = () => {
    context.scope(() => {
      void dispatcher.run(eventKey, event, context.services(), () => true).catch((error) => {
        console.error("background event dispatch failed", error);
      });
    });
  };
  queueMicrotask(run);
}

/** Model lifecycle and other layers below the typed API (`mod.rs:450-464`). */
export async function dispatchErased<E>(event: E, eventKey: EventKey<E>): Promise<void> {
  return dispatch(event, eventKey);
}

/** Convenience matching `#[derive(Event)]`'s `.dispatch().await` (`mod.rs:127-131`). */
export async function dispatchInstance<E>(event: E, eventKey: EventKey<E>): Promise<void> {
  return dispatch(event, eventKey);
}

export function dispatchBackgroundInstance<E>(event: E, eventKey: EventKey<E>): void {
  dispatchBackground(event, eventKey);
}