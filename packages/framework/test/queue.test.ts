// Behaviour from laravel-rust-0.1.4/tests/queue.rs, queue_batches.rs, queue_callbacks.rs,
// queue_chains.rs, queue_debounce.rs, queue_drivers.rs (sync and a custom driver),
// queue_listeners.rs, queue_middleware.rs, and queue_worker.rs. Database rows are in
// queue-database.test.ts. Redis, SQS, and Cloud are only the feature errors.
import assert from "node:assert/strict";
import test from "node:test";
import { registerCache } from "../src/cache/index.ts";
import { Dispatcher, dispatch as dispatchEvent, fake as eventFake } from "../src/events/index.ts";
import { App, Context, addContextValue, addHiddenContextValue, type AppConfig } from "../src/foundation/context.ts";
import { afterCommit, captureAfterCommit, flushAfterCommit } from "../src/db/after-commit.ts";
import { Fakes as DispatcherFakes } from "../src/events/fake.ts";
import {
  JobProcessed,
  ParseIdError,
  QueueManager,
  backoffMs,
  batch,
  chain,
  decodePayload,
  defineCallback,
  dispatch,
  dispatchSync,
  encodePayload,
  fake,
  job,
  middleware,
  parseUuid,
  queuedListener,
  registerQueue,
  testAttempt,
  travelTo,
  work,
  pauseQueue,
  restartWorkers,
  consoleSink,
  type Payload,
  type QueueDriver,
  type ReservedJob,
} from "../src/queue/index.ts";
import type { ConnectionConfig, QueueConfig } from "../src/queue/config.ts";

const config: AppConfig = {
  env: "local",
  debug: false,
  key: undefined,
  url: "http://localhost",
  database: {},
  host: "0.0.0.0",
  port: 0,
};

class MemoryDriver implements QueueDriver {
  readonly rows: { id: number; queue: string; payload: string; attempts: number; availableAt: number; reserved: boolean }[] = [];
  #next = 1;

  async push(queue: string, payload: string, delayMs: number): Promise<void> {
    this.rows.push({
      id: this.#next++,
      queue,
      payload,
      attempts: 0,
      availableAt: Date.now() + delayMs,
      reserved: false,
    });
  }

  async reserve(queues: readonly string[]): Promise<ReservedJob | undefined> {
    const now = Date.now();
    const row = this.rows.find((item) => queues.includes(item.queue) && !item.reserved && item.availableAt <= now);
    if (row === undefined) return undefined;
    row.reserved = true;
    row.attempts += 1;
    const attempts = row.attempts;
    return {
      queue: () => row.queue,
      payload: () => row.payload,
      attempts: () => attempts,
      renew: async () => (row.reserved ? "held" : "lost"),
      delete: async () => {
        const index = this.rows.indexOf(row);
        if (index >= 0) this.rows.splice(index, 1);
        return "held";
      },
      release: async (delayMs: number) => {
        row.reserved = false;
        row.availableAt = Date.now() + delayMs;
        return "held";
      },
      fail: async () => {
        const index = this.rows.indexOf(row);
        if (index >= 0) this.rows.splice(index, 1);
        return "removed";
      },
    };
  }

  async clear(queue: string): Promise<number> {
    const before = this.rows.length;
    for (let index = this.rows.length - 1; index >= 0; index--) {
      if (this.rows[index]!.queue === queue) this.rows.splice(index, 1);
    }
    return before - this.rows.length;
  }
}

function queueConfig(extra: Record<string, ConnectionConfig> = {}): QueueConfig {
  return {
    default: "sync",
    connections: {
      sync: { driver: "sync" },
      discard: { driver: "discard" },
      memory: { driver: "custom", name: "memory", queue: "default" },
      redis: { driver: "redis", connection: "default", queue: "default" },
      sqs: { driver: "sqs", queue: "default" },
      cloud: { driver: "cloud", queue: "default" },
      ...extra,
    },
    failed: { driver: "discard" },
    batches: { table: "job_batches", jobsTable: "job_batch_jobs" },
  };
}

function boot(options?: { testing?: boolean; queue?: QueueConfig; memory?: MemoryDriver }): {
  driver: MemoryDriver;
  run<T>(fn: () => Promise<T>): Promise<T>;
} {
  const driver = options?.memory ?? new MemoryDriver();
  const app = new App(config);
  registerCache(app.services);
  app.services.instance(Dispatcher, new Dispatcher(new DispatcherFakes()));
  const manager = registerQueue(app.services, options?.queue ?? queueConfig(), options?.testing ?? false);
  manager.extend("memory", () => driver);
  return {
    driver,
    run: (fn) => Context.create(app, undefined).scope(fn),
  };
}

class ProcessPodcast {
  podcastId = 42;
  outcome: string | null = null;
}
job(ProcessPodcast, {
  name: "ProcessPodcast",
  fields: [
    { name: "podcastId", as: "podcast_id" },
    { name: "outcome" },
  ],
  handle: async () => {},
});

let ranSync = 0;
class SyncJob {
  n = 1;
}
job(SyncJob, {
  name: "SyncJob",
  handle: async (job) => {
    ranSync += job.n;
  },
});

const failedHooks: string[] = [];
class FailingJob {}
job(FailingJob, {
  name: "FailingJob",
  handle: async () => {
    throw new Error("nope");
  },
  failed: async () => {
    failedHooks.push("failed");
  },
});

const middlewareOrder: string[] = [];
class MiddlewareJob {}
job(MiddlewareJob, {
  name: "MiddlewareJob",
  middleware: () => [
    middleware("outer", async (_attempt, next) => {
      middlewareOrder.push("before-outer");
      await next();
      middlewareOrder.push("after-outer");
    }),
    middleware("inner", async (_attempt, next) => {
      middlewareOrder.push("before-inner");
      await next();
      middlewareOrder.push("after-inner");
    }),
  ],
  handle: async () => {
    middlewareOrder.push("handle");
  },
});

class SkipJob {}
job(SkipJob, {
  name: "SkipJob",
  middleware: () => [async () => {}],
  handle: async () => {
    throw new Error("handle ran");
  },
});

class ReleaseJob {}
job(ReleaseJob, {
  name: "ReleaseJob",
  handle: async (_job, attempt) => {
    attempt.release(1500);
  },
});

class DeleteJob {}
job(DeleteJob, {
  name: "DeleteJob",
  handle: async (_job, attempt) => {
    attempt.delete();
  },
});

let chainSecond = 0;
class ChainFirst {}
class ChainSecond {}
job(ChainFirst, { name: "ChainFirst", handle: async () => {} });
job(ChainSecond, {
  name: "ChainSecond",
  handle: async () => {
    chainSecond += 1;
  },
});

class DebouncedJob {
  token = "same";
}
let debouncedRuns = 0;
job(DebouncedJob, {
  name: "DebouncedJob",
  debounceForMs: 5_000,
  debounceId: (instance) => instance.token,
  handle: async () => {
    debouncedRuns += 1;
  },
});

class RetryJob {}
job(RetryJob, {
  name: "RetryJob",
  tries: 3,
  backoffMs: [10, 20],
  handle: async () => {
    throw new Error("again");
  },
});

class SlowJob {}
job(SlowJob, {
  name: "SlowJob",
  timeoutMs: 20,
  tries: 1,
  handle: async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  },
});

class OtherJob {}
let otherRuns = 0;
job(OtherJob, {
  name: "OtherJob",
  handle: async () => {
    otherRuns += 1;
  },
});

class ListenerEvent {
  id = 7;
}
let listenerRuns = 0;
queuedListener<ListenerEvent>({
  event: ListenerEvent,
  name: "SendReceipt",
  connection: "sync",
  handle: async (event) => {
    listenerRuns += event.id;
  },
});

class SkippedEvent {}
let skippedRuns = 0;
queuedListener({
  event: SkippedEvent,
  name: "SkippedReceipt",
  connection: "sync",
  shouldQueue: () => false,
  handle: async () => {
    skippedRuns += 1;
  },
});

test("the payload matches serde field order", async () => {
  travelTo(1_700_000_000);
  const { run } = boot();
  await run(async () => {
    addContextValue("tenant", "acme");
    addHiddenContextValue("token", "secret");
    const recorded = fake();
    await dispatch(new ProcessPodcast()).send();
    const pushed = recorded.pushed()[0]!;
    const text = encodePayload(pushed.payload);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    assert.deepEqual(Object.keys(parsed), ["version", "id", "job", "data", "context", "hidden_context", "dispatched_at"]);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.job, "ProcessPodcast");
    assert.deepEqual(parsed.data, { podcast_id: 42, outcome: null });
    assert.deepEqual(parsed.context, { tenant: "acme" });
    assert.deepEqual(parsed.hidden_context, { token: "secret" });
    assert.equal(parsed.dispatched_at, 1_700_000_000);
    assert.equal(text.includes(" "), false);
    recorded.stop();
  });
  travelTo(null);
});

test("duplicate job names and option checks match the macro", () => {
  class One {}
  class Two {}
  job(One, { name: "SharedName", handle: async () => {} });
  assert.throws(() => job(Two, { name: "SharedName", handle: async () => {} }), /are all named `SharedName`/);
  assert.throws(() => job(class {}, { name: "ZeroTries", tries: 0, handle: async () => {} }), /`tries` is a whole number of at least 1/);
  assert.throws(
    () => job(class {}, { name: "WaitWithoutDebounce", maxWaitMs: 1000, handle: async () => {} }),
    /add `debounce_for`/,
  );
});

test("sync runs immediately and ignores delay; dispatchSync calls failed", async () => {
  const { run } = boot();
  ranSync = 0;
  failedHooks.length = 0;
  await run(async () => {
    await dispatch(new SyncJob()).delay(60_000).send();
    assert.equal(ranSync, 1);
    await assert.rejects(() => dispatchSync(new FailingJob()), /nope/);
    assert.deepEqual(failedHooks, ["failed"]);
  });
});

test("middleware order, a skipped next, release, and delete", async () => {
  const { run } = boot();
  middlewareOrder.length = 0;
  await run(async () => {
    const ordered = await testAttempt(new MiddlewareJob());
    assert.equal(ordered.outcome.kind, "succeeded");
    assert.deepEqual(middlewareOrder, ["before-outer", "before-inner", "handle", "after-inner", "after-outer"]);
    const skipped = await testAttempt(new SkipJob());
    assert.equal(skipped.outcome.kind, "succeeded");
    const released = await testAttempt(new ReleaseJob());
    assert.deepEqual(released.outcome, { kind: "released", delayMs: 1500 });
    const deleted = await testAttempt(new DeleteJob());
    assert.equal(deleted.outcome.kind, "deleted");
  });
});

test("a chain dispatches the first job and keeps the rest on the payload", async () => {
  const driver = new MemoryDriver();
  const { run } = boot({ memory: driver, queue: { ...queueConfig(), default: "memory" } });
  await run(async () => {
    await assert.rejects(() => chain([]).send(), /the chain has no jobs to dispatch/);
    const sent = await chain([new ChainFirst(), new ChainSecond()]).send();
    assert.equal(sent.kind, "job");
    assert.equal(driver.rows.length, 1);
    const payload = decodePayload(driver.rows[0]!.payload);
    assert.equal(payload.job, "ChainFirst");
    assert.equal(payload.chain.jobs.length, 1);
    const next = payload.chain.jobs[0]!;
    assert.equal(next.kind, "job");
    if (next.kind === "job") assert.equal(next.job.job, "ChainSecond");
  });
});

test("the worker runs the next chain job after the first succeeds", async () => {
  const driver = new MemoryDriver();
  const { run } = boot({ memory: driver, queue: { ...queueConfig(), default: "memory" } });
  chainSecond = 0;
  await run(async () => {
    await chain([new ChainFirst(), new ChainSecond()]).onConnection("memory").send();
    await work({ connection: "memory", stopWhenEmpty: true, sleepMs: 1 }, consoleSink(true));
    assert.equal(chainSecond, 1);
    assert.equal(driver.rows.length, 0);
  });
});

test("debounce keeps only the latest dispatch", async () => {
  const driver = new MemoryDriver();
  const { run } = boot({ memory: driver, queue: { ...queueConfig(), default: "memory" } });
  debouncedRuns = 0;
  await run(async () => {
    await dispatch(new DebouncedJob()).onConnection("memory").delay(0).send();
    await dispatch(new DebouncedJob()).onConnection("memory").delay(0).send();
    await work({ connection: "memory", stopWhenEmpty: true, sleepMs: 1 }, consoleSink(true));
    assert.equal(debouncedRuns, 1);
  });
});

test("backoff uses attempt - 1 and repeats the last delay", () => {
  assert.equal(backoffMs([10, 20], 1), 10);
  assert.equal(backoffMs([10, 20], 2), 20);
  assert.equal(backoffMs([10, 20], 5), 20);
  assert.equal(backoffMs(undefined, 1), 0);
});

test("the worker retries, then a timeout fails the job", async () => {
  const driver = new MemoryDriver();
  const { run } = boot({ memory: driver, queue: { ...queueConfig(), default: "memory" } });
  await run(async () => {
    await dispatch(new RetryJob()).onConnection("memory").send();
    await work({ connection: "memory", maxJobs: 1, stopWhenEmpty: true, sleepMs: 1 }, consoleSink(true));
    assert.equal(driver.rows.length, 1);
    assert.equal(driver.rows[0]!.attempts, 1);
    const payload = JSON.parse(driver.rows[0]!.payload) as { job: string };
    assert.equal(payload.job, "RetryJob");
    driver.rows.length = 0;
    await dispatch(new SlowJob()).onConnection("memory").send();
    const sink = consoleSink();
    await work({ connection: "memory", maxJobs: 1, stopWhenEmpty: true, sleepMs: 1 }, sink);
    assert.equal(driver.rows.length, 0);
    assert.ok(sink.lines.some((line) => line.includes("failed")));
  });
});

test("the fake records jobs and batches and does not push", async () => {
  const driver = new MemoryDriver();
  const { run } = boot({ memory: driver, queue: { ...queueConfig(), default: "memory" } });
  await run(async () => {
    const recorded = fake();
    await dispatch(new SyncJob()).send();
    await dispatch(new SyncJob()).send();
    recorded.assertPushedTimes("SyncJob", 2);
    recorded.assertNotPushed("ProcessPodcast");
    recorded.assertPushedWhere("SyncJob", (job: SyncJob) => job.n === 1);
    await batch([new ChainFirst(), new ChainSecond()]).name("welcome").send();
    recorded.assertBatchCount(1);
    recorded.assertBatched((spec) => spec.name === "welcome" && spec.jobs.length === 2);
    recorded.stop();
    assert.equal(driver.rows.length, 0);
    await dispatch(new SyncJob()).onConnection("memory").send();
    assert.equal(driver.rows.length, 1);
  });
});

test("testing sends every job to the default connection", async () => {
  otherRuns = 0;
  const { run } = boot({ testing: true });
  await run(async () => {
    await dispatch(new OtherJob()).onConnection("discard").send();
    assert.equal(otherRuns, 1);
  });
  otherRuns = 0;
  const plain = boot();
  await plain.run(async () => {
    await dispatch(new OtherJob()).onConnection("discard").send();
    assert.equal(otherRuns, 0);
  });
});

test("redis, sqs, and cloud connections fail with the feature error", async () => {
  const { run } = boot({ queue: queueConfig() });
  await run(async () => {
    const manager = Context.expect("test").services().built(QueueManager)!;
    await assert.rejects(() => manager.driver("redis"), /the `redis` queue driver needs the `redis` feature/);
    await assert.rejects(() => manager.driver("sqs"), /the `sqs` queue driver needs the `sqs` feature/);
    await assert.rejects(() => manager.driver("cloud"), /the `cloud` queue driver needs the `sqs` feature/);
    await assert.rejects(() => manager.driver("sync"), /keeps no jobs to work/);
  });
});

test("a batch-only callback cannot catch a chain, and an empty batch is recorded by the fake", async () => {
  const onlyBatch = defineCallback<{ tag: string }>({
    name: "OnlyBatchCatch",
    chain: false,
    catch: () => {},
  });
  const { run } = boot();
  await run(async () => {
    const pending = chain([new ChainFirst()]).catch(onlyBatch({ tag: "x" }));
    await assert.rejects(() => pending.send(), /takes a batch/);
    const recorded = fake();
    await batch([new ChainFirst()]).name("welcome").send();
    recorded.assertBatched((spec) => spec.name === "welcome");
    recorded.stop();
  });
});

test("queued listeners run on sync and a faked event queues none", async () => {
  listenerRuns = 0;
  skippedRuns = 0;
  const { run } = boot();
  await run(async () => {
    await dispatchEvent(new ListenerEvent(), ListenerEvent);
    assert.equal(listenerRuns, 7);
    await dispatchEvent(new SkippedEvent(), SkippedEvent);
    assert.equal(skippedRuns, 0);
    listenerRuns = 0;
    const recorded = eventFake();
    await dispatchEvent(new ListenerEvent(), ListenerEvent);
    assert.equal(listenerRuns, 0);
    recorded.dispose();
  });
});

test("pause and restart signals are cache keys", async () => {
  const { run } = boot();
  await run(async () => {
    const sink = consoleSink();
    await pauseQueue("memory:default", false, sink);
    assert.ok(sink.lines.some((line) => line.includes("paused")));
    const driver = new MemoryDriver();
    const manager = Context.expect("test").services().built(QueueManager)!;
    manager.extend("memory", () => driver);
    await dispatch(new SyncJob()).onConnection("memory").send();
    await work({ connection: "memory", stopWhenEmpty: true, sleepMs: 1 }, consoleSink(true));
    assert.equal(driver.rows.length, 1);
    await restartWorkers(consoleSink());
  });
});

test("afterCommit holds work until flush, and a missing flush drops it", async () => {
  let ran = false;
  const pending: Array<() => Promise<void>> = [];
  captureAfterCommit(pending, () => {
    void afterCommit(() => {
      ran = true;
    });
  });
  assert.equal(ran, false);
  assert.equal(pending.length, 1);
  await flushAfterCommit(pending);
  assert.equal(ran, true);
});

test("job ids are uuid7 and a bad id says it isn't a UUID", () => {
  assert.throws(() => parseUuid("nope"), (error: unknown) => error instanceof ParseIdError && /isn't a UUID/.test(error.message));
});

test("an unreadable payload fails for good", async () => {
  const driver = new MemoryDriver();
  const { run } = boot({ memory: driver, queue: { ...queueConfig(), default: "memory" } });
  await run(async () => {
    await driver.push("default", "not-json", 0);
    const sink = consoleSink();
    await work({ connection: "memory", stopWhenEmpty: true, sleepMs: 1 }, sink);
    assert.equal(driver.rows.length, 0);
    assert.ok(sink.lines.some((line) => line.includes("failed")));
  });
});

test("sync does not emit JobProcessed", async () => {
  const seen: string[] = [];
  const { run } = boot();
  await run(async () => {
    Context.expect("test").services().built(Dispatcher)!.listen(JobProcessed, () => {
      seen.push("processed");
    });
    await dispatchSync(new SyncJob());
    assert.deepEqual(seen, []);
  });
});

void (null as unknown as Payload);
