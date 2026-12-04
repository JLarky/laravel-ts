/**
 * `queue/batch.rs` and `queue/batch/store.rs`. A batch dispatches every chain at once and calls
 * `then`, `catch`, and `finally` as jobs finish. Counts live in `job_batches`; each member's
 * status lives in `job_batch_jobs` (`store.rs:135`).
 *
 * `then` runs when `pending_jobs` hits 0 and the batch isn't cancelled. `finally` runs when
 * `pending_jobs - failed_jobs` hits 0 (`store.rs:198-214`). A failure with `allow_failures` off
 * cancels the batch.
 */

import { quote } from "../db/builder.ts";
import { defaultConnection } from "../db/manager.ts";
import { afterCommit } from "../db/after-commit.ts";
import { Context } from "../foundation/context.ts";
import {
  callCallback,
  type EncodedCallback,
} from "./callback.ts";
import {
  decodeBatchOptions,
  dispatchNext,
  emptyChain,
  encodeBatchOptions,
  encodeChain,
  encodeInstance,
  memberIds,
  type BatchOptionsState,
  type ChainLink,
  type ChainState,
} from "./chain.ts";
import { datetimeNow } from "./clock.ts";
import { queueManager } from "./manager.ts";
import { uuid7 } from "./uuid.ts";
import type { BatchChanges } from "./attempt.ts";
import { report } from "./events.ts";

export type BatchId = string;

export interface BatchSpec {
  id: string;
  name?: string;
  jobs: ChainState[];
  options: BatchOptionsState;
}

export type BatchEnded = "succeeded" | "failed" | "skipped";

/** `batch.rs:621` and the row `store.rs` reads back. */
export class Batch {
  readonly id: string;
  readonly name: string | undefined;
  readonly totalJobs: number;
  readonly pendingJobs: number;
  readonly failedJobs: number;
  readonly createdAt: string;
  readonly cancelledAt: string | undefined;
  readonly finishedAt: string | undefined;
  readonly options: BatchOptionsState;

  constructor(row: {
    id: string;
    name?: string;
    totalJobs: number;
    pendingJobs: number;
    failedJobs: number;
    createdAt: string;
    cancelledAt?: string;
    finishedAt?: string;
    options: BatchOptionsState;
  }) {
    this.id = row.id;
    this.name = row.name;
    this.totalJobs = row.totalJobs;
    this.pendingJobs = row.pendingJobs;
    this.failedJobs = row.failedJobs;
    this.createdAt = row.createdAt;
    this.cancelledAt = row.cancelledAt;
    this.finishedAt = row.finishedAt;
    this.options = row.options;
  }

  processedJobs(): number {
    return this.totalJobs - this.pendingJobs;
  }

  finished(): boolean {
    return this.finishedAt !== undefined;
  }

  cancelled(): boolean {
    return this.cancelledAt !== undefined;
  }

  progress(): number {
    if (this.totalJobs === 0) return 100;
    return Math.floor((this.processedJobs() / this.totalJobs) * 100);
  }
}

interface Reached {
  then: boolean;
  catch: boolean;
  finally: boolean;
  cancelled: boolean;
  options: BatchOptionsState;
}

class Store {
  readonly table: string;
  readonly jobsTable: string;

  constructor() {
    const config = queueManager().config.batches;
    this.table = config.table;
    this.jobsTable = config.jobsTable;
  }

  async create(spec: BatchSpec): Promise<"already" | "empty" | "pending"> {
    const existing = await defaultConnection().query(
      `select id from ${quote(this.table)} where id = ? limit 1`,
      [spec.id],
    );
    if (existing.length > 0) return "already";
    const members = spec.jobs.flatMap(memberIds);
    const now = datetimeNow();
    const options = JSON.stringify(encodeBatchOptions(spec.options));
    await defaultConnection().transaction(async () => {
      await defaultConnection().table(this.table).insert({
        id: spec.id,
        name: spec.name ?? null,
        total_jobs: members.length,
        pending_jobs: members.length,
        failed_jobs: 0,
        options,
        created_at: now,
        finished_at: members.length === 0 ? now : null,
      });
      await this.#insertMembers(spec.id, members);
    });
    return members.length === 0 ? "empty" : "pending";
  }

  async #insertMembers(batch: string, members: readonly string[]): Promise<void> {
    if (members.length === 0) return;
    const rows = members.map((job) => ({ batch_id: batch, job_id: job, status: "pending" }));
    await defaultConnection().table(this.jobsTable).insert(rows);
  }

  async add(id: string, members: readonly string[]): Promise<BatchOptionsState> {
    return defaultConnection().transaction(async () => {
      const updated = await defaultConnection().execute(
        `update ${quote(this.table)} set total_jobs = total_jobs + ?, pending_jobs = pending_jobs + ?, finished_at = null where id = ?`,
        [members.length, members.length, id],
      );
      if (updated.affectedRows === 0) throw new Error(`the batch \`${id}\` doesn't exist`);
      await this.#insertMembers(id, members);
      return this.#options(id);
    });
  }

  async record(
    id: string,
    member: string,
    ended: BatchEnded,
    rest: readonly string[],
    joined: readonly string[],
  ): Promise<Reached | undefined> {
    return defaultConnection().transaction(async () => {
      let changed = await this.#setStatus(id, member, "pending", ended);
      let retried = false;
      if (ended === "succeeded" && changed === 0) {
        retried = (await this.#setStatus(id, member, "failed", "succeeded")) > 0;
      }
      let skipped = 0;
      let revived = 0;
      if (ended === "failed" || ended === "skipped") skipped = await this.#moveAll(id, rest, "pending", "skipped");
      else if (ended === "succeeded" && retried) revived = await this.#moveAll(id, rest, "skipped", "pending");
      if (retried) changed = 1;
      if (changed === 0 && skipped === 0) return undefined;
      const joinedNow = ended === "succeeded" ? joined : [];
      await this.#insertMembers(id, joinedNow);
      const failedBy = ended === "failed" ? changed : ended === "succeeded" && retried ? -1 : 0;
      const pendingBy = (ended === "failed" ? 0 : changed) + skipped - revived - joinedNow.length;
      await defaultConnection().execute(
        `update ${quote(this.table)} set total_jobs = total_jobs + ?, pending_jobs = pending_jobs - ?, failed_jobs = failed_jobs + ? where id = ?`,
        [joinedNow.length, pendingBy, failedBy, id],
      );
      const rows = await defaultConnection().query(
        `select pending_jobs, failed_jobs, cancelled_at, finished_at, options from ${quote(this.table)} where id = ? limit 1`,
        [id],
      );
      const row = rows[0];
      if (row === undefined) return undefined;
      const pending = Number(row.pending_jobs);
      const failed = Number(row.failed_jobs);
      const wasPending = pending + pendingBy;
      const wasFailed = failed - failedBy;
      let cancelled = row.cancelled_at != null;
      const finished = row.finished_at != null;
      const options = decodeBatchOptions(JSON.parse(String(row.options)));
      const now = datetimeNow();
      const failedNow = ended === "failed" && changed > 0;
      if (failedNow && !options.allowFailures && !cancelled) {
        await defaultConnection().execute(
          `update ${quote(this.table)} set cancelled_at = ? where id = ?`,
          [now, id],
        );
        cancelled = true;
      }
      const finishedNow = pending - failed === 0;
      if (finishedNow !== finished) {
        await defaultConnection().execute(
          `update ${quote(this.table)} set finished_at = ? where id = ?`,
          [finishedNow ? now : null, id],
        );
      }
      return {
        then: !cancelled && wasPending > 0 && pending === 0,
        catch: failedNow && wasFailed === 0,
        finally: finishedNow && !finished,
        cancelled,
        options,
      };
    });
  }

  async #setStatus(batch: string, member: string, from: string, to: BatchEnded): Promise<number> {
    const status = to === "succeeded" ? "succeeded" : to === "failed" ? "failed" : "skipped";
    const result = await defaultConnection().execute(
      `update ${quote(this.jobsTable)} set status = ? where batch_id = ? and job_id = ? and status = ?`,
      [status, batch, member, from],
    );
    return result.affectedRows;
  }

  async #moveAll(batch: string, members: readonly string[], from: string, to: string): Promise<number> {
    if (members.length === 0) return 0;
    const marks = members.map(() => "?").join(", ");
    const result = await defaultConnection().execute(
      `update ${quote(this.jobsTable)} set status = ? where batch_id = ? and status = ? and job_id in (${marks})`,
      [to, batch, from, ...members],
    );
    return result.affectedRows;
  }

  async cancel(id: string): Promise<void> {
    await defaultConnection().execute(
      `update ${quote(this.table)} set cancelled_at = ? where id = ? and cancelled_at is null`,
      [datetimeNow(), id],
    );
  }

  async find(id: string): Promise<Batch | undefined> {
    const rows = await defaultConnection().query(
      `select id, name, total_jobs, pending_jobs, failed_jobs, created_at, cancelled_at, finished_at, options from ${quote(this.table)} where id = ? limit 1`,
      [id],
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    return new Batch({
      id: String(row.id),
      name: row.name == null ? undefined : String(row.name),
      totalJobs: Number(row.total_jobs),
      pendingJobs: Number(row.pending_jobs),
      failedJobs: Number(row.failed_jobs),
      createdAt: String(row.created_at),
      cancelledAt: row.cancelled_at == null ? undefined : String(row.cancelled_at),
      finishedAt: row.finished_at == null ? undefined : String(row.finished_at),
      options: decodeBatchOptions(JSON.parse(String(row.options))),
    });
  }

  async failedJobIds(id: string): Promise<string[]> {
    const rows = await defaultConnection().query(
      `select job_id from ${quote(this.jobsTable)} where batch_id = ? and status = 'failed' order by job_id`,
      [id],
    );
    return rows.map((row) => String(row.job_id));
  }

  async #options(id: string): Promise<BatchOptionsState> {
    const rows = await defaultConnection().query(
      `select options from ${quote(this.table)} where id = ? limit 1`,
      [id],
    );
    return decodeBatchOptions(JSON.parse(String(rows[0]?.options ?? "{}")));
  }

  async prune(kind: "finished" | "unfinished" | "cancelled", before: string): Promise<number> {
    const where =
      kind === "finished"
        ? "finished_at is not null and finished_at < ?"
        : kind === "unfinished"
          ? "finished_at is null and created_at < ?"
          : "cancelled_at is not null and created_at < ?";
    let deleted = 0;
    for (;;) {
      const rows = await defaultConnection().query(
        `select id from ${quote(this.table)} where ${where} order by id limit 200`,
        [before],
      );
      if (rows.length === 0) return deleted;
      const ids = rows.map((row) => String(row.id));
      const marks = ids.map(() => "?").join(", ");
      const result = await defaultConnection().transaction(async () => {
        await defaultConnection().execute(
          `delete from ${quote(this.jobsTable)} where batch_id in (${marks})`,
          ids,
        );
        return defaultConnection().execute(`delete from ${quote(this.table)} where id in (${marks})`, ids);
      });
      deleted += result.affectedRows;
    }
  }
}

/** `batch.rs:330` `settle`. */
export async function settleBatch(
  id: string,
  job: string,
  ended: BatchEnded | undefined,
  error: Error | undefined,
  rest: ChainState,
  changes: BatchChanges,
): Promise<void> {
  const store = new Store();
  if (changes.cancel) await store.cancel(id);
  if (ended === undefined) return;
  if (ended === "succeeded" && changes.added.length > 0) {
    const options = await store.add(id, changes.added.flatMap((link) => (link.kind === "job" ? [link.job.id] : [link.batch.id])));
    await pushChains(id, options, chainsOf(changes.added));
  }
  const reached = await store.record(id, job, ended, memberIds(rest), changes.chained);
  if (reached) await fire(id, reached, error);
}

export async function batchIsCancelled(id: string): Promise<boolean> {
  const batch = await new Store().find(id);
  return batch?.cancelled() === true;
}

export async function findBatch(id: string): Promise<Batch | undefined> {
  const manager = queueManager();
  const faked = manager.fakes.findBatch(id);
  if (faked) return faked;
  return new Store().find(id);
}

async function fire(id: string, reached: Reached, error: Error | undefined): Promise<void> {
  const batch = await new Store().find(id);
  if (batch === undefined) return;
  if (reached.catch) {
    const caught = error ?? new Error(`a batch in a chain of the batch \`${id}\` was cancelled`);
    for (const callback of reached.options.catch) {
      await callCallback(callback, { kind: "catch", batch, error: caught });
    }
    if (!reached.options.allowFailures && reached.options.continuation) {
      const { callChainCatch } = await import("./chain.ts");
      await callChainCatch(reached.options.continuation.chain, caught);
    }
  }
  if (reached.then) {
    for (const callback of reached.options.then) await callCallback(callback, { kind: "then", batch });
  }
  if (reached.finally) {
    for (const callback of reached.options.finally) await callCallback(callback, { kind: "finally", batch });
  }
  if (reached.finally && reached.options.continuation) {
    const continuation = reached.options.continuation;
    try {
      if (reached.cancelled) {
        if (continuation.memberOf) {
          await settleBatch(continuation.memberOf, id, "failed", error, emptyChain(), {
            added: [],
            cancel: false,
            chained: [],
          });
        }
        return;
      }
      await dispatchNext(continuation.chain, continuation.memberOf);
    } catch (caught) {
      report(caught);
    }
  }
}

function chainsOf(links: ChainLink[]): ChainState[] {
  return links.map((link) => (link.kind === "job" ? { jobs: [link], catch: [] } : { jobs: [{ kind: "batch", batch: link.batch }], catch: [] }));
}

async function pushChains(id: string, options: BatchOptionsState, jobs: ChainState[]): Promise<void> {
  const { sendEncoded } = await import("./dispatch.ts");
  const { dispatchBatchSpec } = await import("./batch.ts");
  for (let index = 0; index < jobs.length; index++) {
    const chain: ChainState = { ...jobs[index]!, jobs: [...jobs[index]!.jobs] };
    if (options.connection) chain.connection = options.connection;
    if (options.queue) chain.queue = options.queue;
    try {
      const first = chain.jobs.shift();
      if (first === undefined) continue;
      if (first.kind === "job") await sendEncoded(first.job, chain, id);
      else await dispatchBatchSpec(first.batch, chain, id, true);
    } catch (error) {
      await new Store().cancel(id);
      const unpushed = jobs.slice(index).flatMap(memberIds);
      if (unpushed.length > 0) {
        await new Store().record(id, unpushed[0]!, "skipped", unpushed.slice(1), []);
      }
      throw error;
    }
  }
}

/**
 * Dispatch a batch, optionally as a chain step (`BatchSpec::dispatch`, `batch.rs:116`).
 * `afterCommit` is true when the caller hasn't already deferred the work.
 */
export async function dispatchBatchSpec(
  spec: BatchSpec,
  continuation: ChainState | undefined,
  memberOf: string | undefined,
  committed = false,
): Promise<string> {
  const run = async () => {
    const manager = queueManager();
    if (continuation) spec.options.continuation = { chain: continuation, memberOf };
    if (manager.fakes.recordBatch(spec)) return spec.id;
    const store = new Store();
    const created = await store.create(spec);
    if (created === "already") return spec.id;
    if (created === "empty") {
      await fire(spec.id, {
        then: true,
        catch: false,
        finally: true,
        cancelled: false,
        options: spec.options,
      }, undefined);
      return spec.id;
    }
    await pushChains(spec.id, spec.options, spec.jobs);
    return spec.id;
  };
  if (committed) return run();
  let id = spec.id;
  await afterCommit(async () => {
    id = await run();
  });
  return id;
}

/** `queue.rs` `batch`. Each object becomes its own one-job chain. */
export function batch(jobs: readonly object[]): PendingBatch {
  const chains: ChainState[] = [];
  let failed: Error | undefined;
  for (const job of jobs) {
    try {
      chains.push({ jobs: [{ kind: "job", job: encodeInstance(job) }], catch: [] });
    } catch (error) {
      failed = error instanceof Error ? error : new Error(String(error));
      break;
    }
  }
  return new PendingBatch(failed ? [] : chains, failed);
}

export class PendingBatch {
  readonly id = uuid7();
  #name?: string;
  #jobs: ChainState[] = [];
  #options: BatchOptionsState = {
    allowFailures: false,
    then: [],
    catch: [],
    finally: [],
  };
  #failed?: Error;
  #sending?: Promise<string>;

  constructor(jobs: ChainState[], failed?: Error) {
    this.#jobs = jobs;
    this.#failed = failed;
  }

  name(name: string): this {
    this.#name = name;
    return this;
  }

  onConnection(connection: string): this {
    this.#options.connection = connection;
    return this;
  }

  onQueue(queue: string): this {
    this.#options.queue = queue;
    return this;
  }

  allowFailures(): this {
    this.#options.allowFailures = true;
    return this;
  }

  /**
   * Add a `then` callback, or adopt the pending batch when `await` calls `then` with a resolver.
   * A function argument is the promise callback (`dispatch.rs` `IntoFuture`); an encoded callback
   * is `PendingBatch::then`.
   */
  then(callback: EncodedCallback): this;
  then<TResult1 = string, TResult2 = never>(
    onfulfilled?: ((value: string) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2>;
  then(
    callback?: EncodedCallback | ((value: string) => unknown) | null,
    onrejected?: ((reason: unknown) => unknown) | null,
  ): this | Promise<unknown> {
    if (typeof callback === "function") return this.send().then(callback, onrejected);
    if (callback) this.#options.then.push(callback);
    return this;
  }

  catch(callback: EncodedCallback): this {
    this.#options.catch.push(callback);
    return this;
  }

  finally(callback: EncodedCallback): this {
    this.#options.finally.push(callback);
    return this;
  }

  send(): Promise<string> {
    return (this.#sending ??= this.#send());
  }

  async #send(): Promise<string> {
    if (this.#failed) throw this.#failed;
    Context.expect("laravel::queue::batch()");
    const spec: BatchSpec = { id: this.id, name: this.#name, jobs: this.#jobs, options: this.#options };
    return dispatchBatchSpec(spec, undefined, undefined);
  }
}

/** The batch tables, for `queue:retry-batch` and `queue:prune-batches`. */
export function openBatchStore(): {
  failedJobIds(id: string): Promise<string[]>;
  prune(kind: "finished" | "unfinished" | "cancelled", before: string): Promise<number>;
} {
  return new Store();
}

export function encodeStoredOptions(options: BatchOptionsState): string {
  return JSON.stringify(encodeBatchOptions(options));
}

export function chainJson(chain: ChainState): unknown {
  return encodeChain(chain) ?? {};
}
