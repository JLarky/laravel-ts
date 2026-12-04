/**
 * Queued listeners (`event/queued.rs`). The events package keeps the registry and calls
 * {@link installQueuedListenerPush} only after this module loads, so the Worker bundle does not
 * import the queue through `events`.
 *
 * A listener on the sync connection runs inside the dispatch and can fail it. Testing mode sends
 * the named connection to the default one (`queue.rs:426`).
 */

import type { EventKey } from "../events/event.ts";
import { installQueuedListenerPush, registerQueuedListener } from "../events/queued.ts";
import type { Attempt } from "./attempt.ts";
import { dispatch, dispatchSync } from "./dispatch.ts";
import { job, type JobOptions } from "./job.ts";
import { queueManager } from "./manager.ts";
import type { MiddlewareInput } from "./middleware.ts";

export interface QueuedListenerSpec<E> extends JobOptions {
  event: EventKey<E>;
  name: string;
  connection?: string;
  shouldQueue?: (event: E) => boolean | Promise<boolean>;
  handle: (event: E, attempt: Attempt) => void | Promise<void>;
  failed?: (event: E, error: Error, attempt: Attempt) => void | Promise<void>;
  middleware?: (event: E) => MiddlewareInput;
  debounceId?: (event: E) => string;
}

/** `#[queued]` as a registration: the class name is the job name. */
export function queuedListener<E>(spec: QueuedListenerSpec<E>): void {
  class Listener {
    event!: E;
  }
  Object.defineProperty(Listener, "name", { value: spec.name });
  job(Listener, {
    name: spec.name,
    queue: spec.queue,
    tries: spec.tries,
    maxErrors: spec.maxErrors,
    backoffMs: spec.backoffMs,
    timeoutMs: spec.timeoutMs,
    retryForMs: spec.retryForMs,
    debounceForMs: spec.debounceForMs,
    maxWaitMs: spec.maxWaitMs,
    failWhenMissingModels: spec.failWhenMissingModels,
    store: (instance) => ({ event: instance.event }),
    restore: (data) => Object.assign(new Listener(), { event: (data as { event: E }).event }),
    assemble: (data) => Object.assign(new Listener(), { event: (data as { event: E }).event }),
    handle: (instance, attempt) => spec.handle(instance.event, attempt),
    failed: (instance, error, attempt) => spec.failed?.(instance.event, error, attempt),
    middleware: (instance) => spec.middleware?.(instance.event) ?? [],
    debounceId: (instance) => spec.debounceId?.(instance.event) ?? "",
  });
  registerQueuedListener({
    event: spec.event,
    name: spec.name,
    shouldQueue: spec.shouldQueue as ((event: unknown) => boolean | Promise<boolean>) | undefined,
    dispatch: async (event) => {
      const instance = Object.assign(new Listener(), { event: event as E });
      const manager = queueManager();
      const connection = spec.connection ?? manager.defaultConnection();
      manager.connection(connection);
      if (manager.runsInline(connection)) {
        await dispatchSync(instance);
        return;
      }
      const pending = dispatch(instance).onConnection(connection);
      await (spec.queue === undefined ? pending : pending.onQueue(spec.queue)).send();
    },
  });
}

installQueuedListenerPush(async (entry, event) => {
  if (entry.shouldQueue && !(await entry.shouldQueue(event))) return;
  await entry.dispatch(event);
});
