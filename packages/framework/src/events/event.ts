/**
 * `laravel-rust-events-0.1.4/src/event/mod.rs` — `Event<T>`: a read-only handle shared by every
 * listener of one dispatch. Rust keys listeners by `TypeId`; here the key is an event class
 * (`EventKey<E>`), which is the idiomatic TypeScript equivalent of a distinct Rust struct type.
 */

/** The listener map key: `TypeId` in Rust, the event class constructor in TypeScript. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EventKey<E> = abstract new (...args: any[]) => E;

const SHARED = Symbol("laravel.event.shared");

interface Shared<T> {
  readonly payload: T;
}

/**
 * An `Event<T>` dereferences to `T` in Rust; listeners read fields on the event directly. This
 * port wraps one shared payload and exposes fields through a proxy so `event.id` works, and
 * `clone()` copies the handle without cloning the payload (`mod.rs:179-198`).
 */
export type Event<T> = T & {
  clone(): Event<T>;
  readonly [SHARED]: Shared<T>;
};

export function eventKeyName<E>(key: EventKey<E>): string {
  return key.name || "anonymous event";
}

export function wrapEvent<T>(payload: T): Event<T> {
  const shared: Shared<T> = { payload };
  const clone = (): Event<T> => wrapEvent(shared.payload);
  if (payload !== null && typeof payload === "object") {
    const handler: ProxyHandler<object> = {
      get(target, prop, receiver) {
        if (prop === "clone") return clone;
        if (prop === SHARED) return shared;
        return Reflect.get(target, prop, receiver);
      },
    };
    return new Proxy(payload as object, handler) as Event<T>;
  }
  return Object.assign(Object.create(null), {
    valueOf: () => payload,
    toString: () => String(payload),
    clone,
    [SHARED]: shared,
  }) as Event<T>;
}