/**
 * `queue/fake.rs`. The fake records dispatches and does not push them (`fake.rs:71`). The newest
 * fake wins. Assertions assemble the job from the payload the way a worker would, using the models
 * as they were dispatched (`fake.rs:29`).
 */

import { Context } from "../foundation/context.ts";
import { Batch, type BatchSpec } from "./batch.ts";
import type { Payload } from "./payload.ts";
import { findRegistration } from "./job.ts";
import { queueManager } from "./manager.ts";

export interface Pushed {
  payload: Payload;
  connection: string;
  queue: string;
  delayMs: number;
}

interface State {
  only?: Set<string>;
  except: Set<string>;
  pushed: Pushed[];
  batches: BatchSpec[];
}

export class Fakes {
  readonly #stack: State[] = [];

  push(): State {
    const state: State = { except: new Set(), pushed: [], batches: [] };
    this.#stack.push(state);
    return state;
  }

  pop(state: State): void {
    const index = this.#stack.lastIndexOf(state);
    if (index >= 0) this.#stack.splice(index, 1);
  }

  #active(): State | undefined {
    return this.#stack[this.#stack.length - 1];
  }

  record(payload: Payload, connection: string, queue: string, delayMs: number): boolean {
    const state = this.#active();
    if (state === undefined || !wants(state, payload.job)) return false;
    state.pushed.push({ payload, connection, queue, delayMs });
    return true;
  }

  recordBatch(spec: BatchSpec): boolean {
    const state = this.#active();
    if (state === undefined) return false;
    state.batches.push(spec);
    return true;
  }

  findBatch(id: string): Batch | undefined {
    for (let index = this.#stack.length - 1; index >= 0; index--) {
      const spec = this.#stack[index]!.batches.find((batch) => batch.id === id);
      if (spec) {
        const total = spec.jobs.reduce((sum, chain) => sum + chain.jobs.length, 0);
        return new Batch({
          id: spec.id,
          name: spec.name,
          totalJobs: total,
          pendingJobs: total,
          failedJobs: 0,
          createdAt: "",
          options: spec.options,
        });
      }
    }
    return undefined;
  }
}

function wants(state: State, name: string): boolean {
  if (state.except.has(name)) return false;
  if (state.only === undefined) return true;
  return state.only.has(name);
}

/** `fake.rs:72` `QueueFake`. Call {@link QueueFake.stop} to restore the previous fake. */
export class QueueFake {
  readonly #state: State;
  readonly #fakes: Fakes;

  constructor(state: State, fakes: Fakes) {
    this.#state = state;
    this.#fakes = fakes;
  }

  stop(): void {
    this.#fakes.pop(this.#state);
  }

  only(...names: string[]): this {
    this.#state.only ??= new Set();
    for (const name of names) this.#state.only.add(name);
    return this;
  }

  except(...names: string[]): this {
    for (const name of names) this.#state.except.add(name);
    return this;
  }

  pushed(): readonly Pushed[] {
    return this.#state.pushed;
  }

  assertPushed(name: string): this {
    if (!this.#state.pushed.some((job) => job.payload.job === name)) {
      throw new Error(`expected a \`${name}\` job to be pushed`);
    }
    return this;
  }

  assertNotPushed(name: string): this {
    if (this.#state.pushed.some((job) => job.payload.job === name)) {
      throw new Error(`expected no \`${name}\` job to be pushed`);
    }
    return this;
  }

  assertPushedTimes(name: string, times: number): this {
    const count = this.#state.pushed.filter((job) => job.payload.job === name).length;
    if (count !== times) throw new Error(`expected \`${name}\` to be pushed ${times} times, got ${count}`);
    return this;
  }

  assertNothingPushed(): this {
    if (this.#state.pushed.length > 0) {
      throw new Error(`expected nothing to be pushed, got ${this.#state.pushed.length}`);
    }
    return this;
  }

  assertPushedWhere<T>(name: string, predicate: (job: T, pushed: Pushed) => boolean): this {
    const match = this.#state.pushed.some((pushed) => {
      if (pushed.payload.job !== name) return false;
      const job = findRegistration(name).assemble(pushed.payload.data, pushed.payload.rows) as T;
      return predicate(job, pushed);
    });
    if (!match) throw new Error(`expected a \`${name}\` job matching the predicate`);
    return this;
  }

  assertNotPushedWhere<T>(name: string, predicate: (job: T, pushed: Pushed) => boolean): this {
    const match = this.#state.pushed.some((pushed) => {
      if (pushed.payload.job !== name) return false;
      const job = findRegistration(name).assemble(pushed.payload.data, pushed.payload.rows) as T;
      return predicate(job, pushed);
    });
    if (match) throw new Error(`expected no \`${name}\` job matching the predicate`);
    return this;
  }

  assertNothingBatched(): this {
    if (this.#state.batches.length > 0) throw new Error("expected no batches");
    return this;
  }

  assertBatchCount(count: number): this {
    if (this.#state.batches.length !== count) {
      throw new Error(`expected ${count} batches, got ${this.#state.batches.length}`);
    }
    return this;
  }

  assertBatched(predicate: (batch: BatchSpec) => boolean): this {
    if (!this.#state.batches.some(predicate)) throw new Error("expected a batch matching the predicate");
    return this;
  }
}

/** `queue.rs` `fake()`. The active fake records every dispatch until {@link QueueFake.stop}. */
export function fake(): QueueFake {
  Context.expect("laravel::queue::fake()");
  const manager = queueManager();
  return new QueueFake(manager.fakes.push(), manager.fakes);
}
