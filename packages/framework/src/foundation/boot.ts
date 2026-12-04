/**
 * Ports `laravel-rust-0.1.4/src/foundation/boot.rs::Boot`: the one boot every request awaits.
 *
 * Rust keeps the boot as a `Shared` future that `WithServices` clones and awaits on every request
 * (`kernel.rs:59`); the first caller drives it and later callers get the finished result, which
 * is a poll that completes at once, not a wait. The same here: `run` hands back the pending
 * promise to a request that arrives while the boot is running, and `undefined` — nothing to wait
 * for — once it finished, so a booted application's requests don't yield.
 */

type Hook = () => void | Promise<void>;
type Scope = <T>(fn: () => T) => T;

export class Boot {
  readonly #hooks: readonly Hook[];
  #state: "idle" | "running" | "done" | "failed" = "idle";
  #pending: Promise<void> | undefined;
  #error: unknown;
  readonly #scope: Scope;

  constructor(hooks: readonly Hook[], scope: Scope = (fn) => fn()) {
    this.#hooks = hooks;
    this.#scope = scope;
  }

  /** `Boot::run` (`boot.rs:34`): `undefined` when the application is booted, else what to wait for. */
  run(): Promise<void> | undefined {
    if (this.#state === "done") return undefined;
    if (this.#state === "failed") return Promise.reject(this.#error);
    // Start the shared future in the application's non-request context. The first caller can be
    // a request; creating the async future there would make its AsyncLocalStorage context leak
    // into the memoized boot promise (notably on Deno).
    return (this.#pending ??= this.#scope(() => this.#boot()));
  }

  async #boot(): Promise<void> {
    this.#state = "running";
    try {
      for (const hook of this.#hooks) await hook();
      this.#state = "done";
    } catch (error) {
      this.#error = error;
      this.#state = "failed";
      throw error;
    }
  }
}
