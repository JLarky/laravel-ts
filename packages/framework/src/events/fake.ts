/**
 * `laravel-rust-events-0.1.4/src/event/fake.rs` — record dispatches without running listeners.
 */

import type { EventKey } from "./event.ts";
import { eventKeyName, wrapEvent, type Event } from "./event.ts";
import { FakeGuard, FakeStack } from "./fake-stack.ts";
import { Context } from "../foundation/context.ts";
import { Dispatcher } from "./dispatcher.ts";

interface RecordingState {
  only: Set<EventKey<unknown>> | undefined;
  except: Set<EventKey<unknown>>;
  events: { name: string; payload: unknown; key: EventKey<unknown> }[];
}

class Recording {
  readonly #state: RecordingState = { only: undefined, except: new Set(), events: [] };

  state(): RecordingState {
    return this.#state;
  }
}

/** `fake.rs::Fakes` */
export class Fakes {
  readonly #stack = new FakeStack<Recording>();

  push(): FakeGuard<Recording> {
    return this.#stack.push(new Recording());
  }

  intercept<E>(key: EventKey<E>, payload: E): boolean {
    const recording = this.#stack.active();
    if (recording === undefined) return false;
    const state = recording.state();
    if (!records(state, key)) return false;
    state.events.push({ name: eventKeyName(key), payload, key });
    return true;
  }

  records<E>(key: EventKey<E>): boolean {
    const recording = this.#stack.active();
    if (recording === undefined) return false;
    return records(recording.state(), key);
  }
}

function records(state: RecordingState, key: EventKey<unknown>): boolean {
  if (state.except.has(key)) return false;
  if (state.only === undefined) return true;
  return state.only.has(key);
}

export function interceptFake<E>(fakes: Fakes, key: EventKey<E>, payload: E): boolean {
  return fakes.intercept(key, payload);
}

/** `EventFake` (`fake.rs:66-253`) */
export class EventFake {
  readonly #guard: FakeGuard<Recording>;

  constructor(guard: FakeGuard<Recording>) {
    this.#guard = guard;
  }

  /** Drop restores dispatch when nothing else references this fake (`fake.rs:50-58`). */
  dispose(): void {
    this.#guard[Symbol.dispose]();
  }

  only<E>(key: EventKey<E>): this {
    const state = this.#guard.recording.state();
    state.only ??= new Set();
    state.only.add(key);
    return this;
  }

  except<E>(key: EventKey<E>): this {
    this.#guard.recording.state().except.add(key);
    return this;
  }

  dispatched<E>(key: EventKey<E>): Event<E>[] {
    return this.#guard.recording
      .state()
      .events.filter((entry) => entry.key === key)
      .map((entry) => wrapEvent(entry.payload as E));
  }

  assertDispatched<E>(key: EventKey<E>): this {
    const count = this.count(key);
    if (count > 0) return this;
    throw new Error(
      `expected event \`${eventKeyName(key)}\` to be dispatched at least once; recorded events: ${JSON.stringify(this.recordedNames())}`,
    );
  }

  assertDispatchedWhere<E>(key: EventKey<E>, predicate: (event: E) => boolean): this {
    const events = this.dispatched(key);
    if (events.some((event) => predicate(event))) return this;
    throw new Error(
      `expected event \`${eventKeyName(key)}\` matching the predicate; recorded ${events.length} event(s) of this type`,
    );
  }

  assertDispatchedTimes<E>(key: EventKey<E>, expected: number): this {
    const actual = this.count(key);
    if (actual === expected) return this;
    throw new Error(
      `expected event \`${eventKeyName(key)}\` to be dispatched ${expected} time(s), but recorded ${actual}`,
    );
  }

  assertNotDispatched<E>(key: EventKey<E>): this {
    return this.assertDispatchedTimes(key, 0);
  }

  assertNotDispatchedWhere<E>(key: EventKey<E>, predicate: (event: E) => boolean): this {
    const events = this.dispatched(key);
    const matching = events.filter((event) => predicate(event)).length;
    if (matching === 0) return this;
    throw new Error(
      `unexpected event \`${eventKeyName(key)}\` matching the predicate: ${matching} of ${events.length} recorded event(s) of this type match`,
    );
  }

  assertNothingDispatched(): this {
    const names = this.recordedNames();
    if (names.length === 0) return this;
    throw new Error(`expected no events to be dispatched; recorded events: ${JSON.stringify(names)}`);
  }

  count<E>(key: EventKey<E>): number {
    return this.#guard.recording.state().events.filter((entry) => entry.key === key).length;
  }

  recordedNames(): string[] {
    return this.#guard.recording.state().events.map((entry) => entry.name);
  }
}

/** `laravel::event::fake()` (`fake.rs:50-58`) */
export function fake(): EventFake {
  const context = Context.expect("laravel::event::fake()");
  const dispatcher = context.services().built(Dispatcher);
  if (dispatcher === undefined) {
    throw new Error("the application was built without a `Dispatcher`, which is a bug in Laravel");
  }
  return new EventFake(dispatcher.fakes.push());
}