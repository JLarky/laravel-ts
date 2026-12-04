/**
 * `queue/attempt.rs`. One run of a job. `release`, `delete`, and `fail` take effect once `handle`
 * returns, and a later request replaces an earlier one (`attempt.rs:213`).
 */

import type { ChainLink } from "./chain.ts";
import type { BatchId } from "./batch.ts";

/** What the job asked of the queue (`attempt.rs:60`). */
export type Requested =
  | { kind: "release"; delayMs: number }
  | { kind: "delete" }
  | { kind: "fail"; error: Error }
  | { kind: "settle"; error: Error };

/** Jobs added to the batch, and whether the attempt cancelled it (`batch.rs:323`). */
export interface BatchChanges {
  added: ChainLink[];
  cancel: boolean;
  /** Member ids the attempt chained onto a successful batch job (`payload.rs:204`). */
  chained: string[];
}

export interface Effects {
  requested?: Requested;
  chain: ChainLink[];
  batch: BatchChanges;
}

/**
 * `attempt.rs:40` `Attempt`. Durations are milliseconds, the same unit the cache subsystem uses.
 */
export class Attempt {
  readonly id: string;
  readonly name: string;
  readonly connection: string;
  readonly queue: string;
  /** This run's number, starting at 1 (`attempt.rs:110`). */
  readonly number: number;
  readonly #debounceId: string | undefined;
  readonly #batch: BatchId | undefined;
  readonly #effects: Effects;

  constructor(options: {
    id: string;
    name: string;
    connection: string;
    queue: string;
    number: number;
    debounceId?: string;
    batch?: BatchId;
    chain?: ChainLink[];
  }) {
    this.id = options.id;
    this.name = options.name;
    this.connection = options.connection;
    this.queue = options.queue;
    this.number = options.number;
    this.#debounceId = options.debounceId;
    this.#batch = options.batch;
    this.#effects = { chain: options.chain ? [...options.chain] : [], batch: { added: [], cancel: false, chained: [] } };
  }

  debounceId(): string | undefined {
    return this.#debounceId;
  }

  batchId(): BatchId | undefined {
    return this.#batch;
  }

  /** Put the job back to run after `delayMs`. The next run counts toward `tries` (`attempt.rs:122`). */
  release(delayMs: number): void {
    this.#request({ kind: "release", delayMs: Math.max(0, delayMs) });
  }

  /** Remove the job without retrying it or failing it (`attempt.rs:127`). The chain continues. */
  delete(): void {
    this.#request({ kind: "delete" });
  }

  /** Fail for good and run the `failed` hook (`attempt.rs:132`). */
  fail(error: Error): void {
    this.#request({ kind: "fail", error });
  }

  /**
   * Fail for good after the job handled the failure itself (`attempt.rs:143`). The worker deletes
   * the job and does not retry, store a failed job, run `failed`, or report the error again.
   */
  failSettled(error: Error): void {
    this.#request({ kind: "settle", error });
  }

  /** Run `jobs` before the rest of the chain (`attempt.rs:153`). They join only if this attempt succeeds or deletes. */
  prependToChain(jobs: ChainLink[]): void {
    this.#effects.chain.unshift(...jobs);
  }

  /** Run `jobs` after every job already in the chain (`attempt.rs:168`). */
  appendToChain(jobs: ChainLink[]): void {
    this.#effects.chain.push(...jobs);
  }

  /**
   * Add jobs to this job's batch (`attempt.rs:190`). They join only if this attempt succeeds or
   * deletes. A job that isn't in a batch fails for good.
   */
  addToBatch(jobs: ChainLink[]): void {
    if (this.#batch === undefined) {
      this.fail(new Error(`the job \`${this.name}\` added jobs to its batch, but it isn't one of a batch's jobs`));
      return;
    }
    this.#effects.batch.added.push(...jobs);
  }

  /** Cancel the batch once this attempt ends, however it ends (`attempt.rs:209`). */
  cancelBatch(): void {
    this.#effects.batch.cancel = true;
  }

  takeEffects(): Effects {
    const effects = {
      requested: this.#effects.requested,
      chain: this.#effects.chain,
      batch: this.#effects.batch,
    };
    this.#effects.requested = undefined;
    this.#effects.chain = [];
    this.#effects.batch = { added: [], cancel: false, chained: [] };
    return effects;
  }

  #request(requested: Requested): void {
    this.#effects.requested = requested;
  }
}
