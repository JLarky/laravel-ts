/**
 * Ports the part of `laravel-rust-core-0.1.4/src/container/services.rs` that a request pays for:
 * the application's `Services`, a map of slots keyed by type. A request's context reaches it through
 * `Context::services()`, the kernel inserts a clone of it into every request's extensions
 * (`kernel.rs:61`), and the db layer resolves `DatabaseManager` through it on every statement
 * (`db.rs:786` `manager()` → `container::built` → `Services::built`, `services.rs:268`).
 *
 * A slot is an instance, a singleton (a factory and the cell it fills the first time something
 * resolves it) or a transient (built anew on every resolution). Rust keys slots by `TypeId`; here
 * the key is the class. The dependency-cycle tracking of `BuildScope`, trait-object contracts,
 * `Container` handles, and provider/registrar bookkeeping are outside the slice: nothing on the
 * request path registers a service after boot.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type ServiceKey<T> = abstract new (...args: any[]) => T;

type Factory<T> = () => T | Promise<T>;

type Kind =
  | { readonly tag: "instance"; readonly service: unknown }
  | { readonly tag: "singleton"; readonly factory: Factory<unknown>; cell: { built: boolean; service: unknown } }
  | { readonly tag: "transient"; readonly factory: Factory<unknown> };

/** `services.rs::Slot`: one registered service. */
class Slot {
  readonly kind: Kind;
  readonly name: string;

  constructor(name: string, kind: Kind) {
    this.name = name;
    this.kind = kind;
  }

  /** `Slot::built` (`services.rs:37`): the service when it already exists. */
  built(): { service: unknown } | undefined {
    switch (this.kind.tag) {
      case "instance":
        return { service: this.kind.service };
      case "singleton":
        return this.kind.cell.built ? { service: this.kind.cell.service } : undefined;
      case "transient":
        return undefined;
    }
  }
}

/** `services.rs::Services`: the application's container. Clones share one set of slots. */
export class Services {
  readonly #slots = new Map<ServiceKey<unknown>, Slot>();

  /** `Services::insert` (`services.rs:280`): an already-built service. */
  instance<T>(key: ServiceKey<T>, service: T): void {
    this.#slots.set(key, new Slot(key.name, { tag: "instance", service }));
  }

  /** A singleton: built on its first resolution and shared from then on. */
  singleton<T>(key: ServiceKey<T>, factory: Factory<T>): void {
    this.#slots.set(key, new Slot(key.name, { tag: "singleton", factory, cell: { built: false, service: undefined } }));
  }

  /** A transient service, built anew on every resolution. */
  transient<T>(key: ServiceKey<T>, factory: Factory<T>): void {
    this.#slots.set(key, new Slot(key.name, { tag: "transient", factory }));
  }

  /** `Services::is_registered` (`services.rs:198`). */
  isRegistered<T>(key: ServiceKey<T>): boolean {
    return this.#slots.has(key);
  }

  /**
   * `Services::built` (`services.rs:268`): the service when it exists, without waiting for a
   * factory — what a synchronous helper such as `db::manager()` can use.
   */
  built<T>(key: ServiceKey<T>): T | undefined {
    const slot = this.#slots.get(key);
    if (slot === undefined) return undefined;
    const built = slot.built();
    return built === undefined ? undefined : (built.service as T);
  }

  /** `Services::resolve` (`services.rs:222`): the service, building it when its slot says to. */
  async resolve<T>(key: ServiceKey<T>): Promise<T> {
    const slot = this.#slots.get(key);
    if (slot === undefined) throw new Error(`there's no \`${key.name}\` service: register it with the container`);

    // A built service is returned as it is, before any factory runs (`services.rs:236`).
    const built = slot.built();
    if (built !== undefined) return built.service as T;

    const kind = slot.kind;
    if (kind.tag === "transient") return (await kind.factory()) as T;
    if (kind.tag === "singleton") {
      // Rust builds a singleton once behind a OnceCell-style init, so concurrent first resolutions share
      // one build. Cache the in-flight promise; a failed build clears it so the next call retries.
      const cell = kind.cell as typeof kind.cell & { pending?: Promise<unknown> };
      cell.pending ??= Promise.resolve(kind.factory()).then(
        (service) => {
          cell.service = service;
          cell.built = true;
          cell.pending = undefined;
          return service;
        },
        (error) => {
          cell.pending = undefined;
          throw error;
        },
      );
      return (await cell.pending) as T;
    }
    throw new Error("unreachable: an instance is always built");
  }
}
