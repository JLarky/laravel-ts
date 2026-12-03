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

export class Boot {
  readonly #hooks: readonly Hook[];
  #state: "idle" | "running" | "done" | "failed" = "idle";
  #pending: Promise<void> | undefined;
  #error: unknown;

  constructor(hooks: readonly Hook[]) {
    this.#hooks = hooks;
  }

  /** `Boot::run` (`boot.rs:34`): `undefined` when the application is booted, else what to wait for. */
  run(): Promise<void> | undefined {
    if (this.#state === "done") return undefined;
    if (this.#state === "failed") return Promise.reject(this.#error);
    return (this.#pending ??= this.#boot());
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
