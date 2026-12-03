/**
 * Ports `laravel-rust-core-0.1.4/src/testing/fake_stack.rs`: nested fakes with out-of-order drops.
 */

export class FakeStack<R> {
  readonly #stack: R[] = [];

  push(recording: R): FakeGuard<R> {
    this.#stack.push(recording);
    return new FakeGuard(this.#stack, recording);
  }

  active(): R | undefined {
    const last = this.#stack.at(-1);
    return last;
  }
}

export class FakeGuard<R> {
  readonly #stack: R[];
  readonly #recording: R;

  constructor(stack: R[], recording: R) {
    this.#stack = stack;
    this.#recording = recording;
  }

  get recording(): R {
    return this.#recording;
  }

  [Symbol.dispose](): void {
    const index = this.#stack.indexOf(this.#recording);
    if (index !== -1) this.#stack.splice(index, 1);
  }
}