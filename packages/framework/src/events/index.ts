/**
 * `laravel-rust-events-0.1.4` — event dispatch for the application.
 *
 * Rust maps event types with `TypeId` and `#[derive(Event)]`; TypeScript uses **event classes**
 * (`EventKey<E>`) as keys. Listeners take `Event<E>`, which shares one payload across listeners
 * (`event/mod.rs:160-198`). Register with `Dispatcher.listen(OrderPlaced, handler, ...inject)`.
 */

export { type Event, type EventKey, eventKeyName, wrapEvent } from "./event.ts";
export {
  Dispatcher,
  type EventRegistration,
} from "./dispatcher.ts";
export {
  dispatch,
  dispatchBackground,
  dispatchErased,
  dispatchInstance,
  dispatchBackgroundInstance,
} from "./dispatch.ts";
export { fake, EventFake, Fakes } from "./fake.ts";
export {
  Created,
  Updated,
  Deleted,
  withoutEvents,
  fireModelEvent,
  modelEventKey,
} from "./lifecycle.ts";
export { type QueuedListener, pushQueuedListener } from "./queued.ts";

import { Fakes } from "./fake.ts";
import { Dispatcher } from "./dispatcher.ts";

/** Build the application's dispatcher, shared by every request's services clone. */
export function createDispatcher(): Dispatcher {
  return new Dispatcher(new Fakes());
}

export { Dispatcher as default };