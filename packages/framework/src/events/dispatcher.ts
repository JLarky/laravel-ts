/**
 * `laravel-rust-events-0.1.4/src/event/mod.rs` — `Dispatcher`: typed listeners in registration order.
 */

import type { ServiceKey } from "../foundation/container.ts";
import { Services } from "../foundation/container.ts";
import { type Event, type EventKey, eventKeyName, wrapEvent } from "./event.ts";
import { type Fakes, interceptFake } from "./fake.ts";

type ListenerCall = (payload: unknown, services: Services) => Promise<void>;

interface Registered {
  readonly call: ListenerCall;
  readonly atDispatch: boolean;
}

/** Manual discovery entry, replacing Rust `inventory` + `#[listener]` (`mod.rs:661-668`). */
export interface EventRegistration {
  readonly name: string;
  readonly register: (dispatcher: Dispatcher) => void;
}

/** `event/mod.rs:241-396` */
export class Dispatcher {
  readonly #listeners = new Map<EventKey<unknown>, Registered[]>();
  readonly #discovered = new Set<string>();
  readonly fakes: Fakes;

  constructor(fakes: Fakes) {
    this.fakes = fakes;
  }

  /** `Dispatcher::listen` (`mod.rs:266-272`) */
  listen<E>(
    event: EventKey<E>,
    listener: (event: Event<E>, ...deps: never[]) => void | Promise<void>,
    ...inject: ServiceKey<unknown>[]
  ): this {
    return this.#register(event, listener, inject, false);
  }

  /** `Dispatcher::listen_at_dispatch` (`mod.rs:291-297`) */
  listenAtDispatch<E>(
    event: EventKey<E>,
    listener: (event: Event<E>, ...deps: never[]) => void | Promise<void>,
    ...inject: ServiceKey<unknown>[]
  ): this {
    return this.#register(event, listener, inject, true);
  }

  /**
   * `Dispatcher::discover` (`mod.rs:343-356`): append listeners from a crate once, sorted by name.
   * Packages register `EventRegistration` values instead of macro inventory.
   */
  discover(crateName: string, registrations: readonly EventRegistration[]): this {
    if (this.#discovered.has(crateName)) return this;
    this.#discovered.add(crateName);
    const sorted = [...registrations].sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of sorted) entry.register(this);
    return this;
  }

  #register<E>(
    event: EventKey<E>,
    listener: (event: Event<E>, ...deps: never[]) => void | Promise<void>,
    inject: ServiceKey<unknown>[],
    atDispatch: boolean,
  ): this {
    const listenerName = listener.name || "listener";
    const call: ListenerCall = async (payload, services) => {
      const wrapped = wrapEvent(payload as E);
      const deps: unknown[] = [];
      for (const key of inject) {
        try {
          deps.push(await services.resolve(key));
        } catch {
          throw new Error(
            `\`${listenerName}\` couldn't resolve \`${key.name}\`: register it with the container`,
          );
        }
      }
      await intoResult(listener(wrapped, ...(deps as never[])));
    };
    const list = this.#listeners.get(event) ?? [];
    list.push({ call, atDispatch });
    this.#listeners.set(event, list);
    return this;
  }

  async run<E>(
    eventKey: EventKey<E>,
    payload: E,
    services: Services,
    selected: (listener: Registered) => boolean,
  ): Promise<void> {
    const intercepted = interceptFake(this.fakes, eventKey, payload);
    if (intercepted) return;

    await this.#runListeners(eventKey, payload, services, selected);
  }

  async #runListeners<E>(
    eventKey: EventKey<E>,
    payload: E,
    services: Services,
    selected: (listener: Registered) => boolean,
  ): Promise<void> {
    const listeners = this.#listeners.get(eventKey);
    if (listeners === undefined) return;
    for (const listener of listeners) {
      if (!selected(listener)) continue;
      await listener.call(payload, services);
    }
  }

  /** True when any listener for this type is marked `at_dispatch` (`mod.rs:386-395` path). */
  runsAtDispatch<E>(eventKey: EventKey<E>): boolean {
    const listeners = this.#listeners.get(eventKey);
    return listeners?.some((l) => l.atDispatch) ?? false;
  }

  eventTypeCount(): number {
    return this.#listeners.size;
  }

  kindName<E>(eventKey: EventKey<E>): string {
    return eventKeyName(eventKey);
  }
}

async function intoResult(result: void | Promise<void>): Promise<void> {
  await result;
}
