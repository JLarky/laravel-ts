// Database driver, failed jobs, batches, and missing models.
// mysql://root@127.0.0.1:33062/chirper_ts_r8_queue — not the shared chirper_ts_test database.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { registerCache } from "../src/cache/index.ts";
import { configFromEnv } from "../src/db/config.ts";
import { db } from "../src/db/connection.ts";
import { DatabaseManager } from "../src/db/manager.ts";
import { Model } from "../src/db/model.ts";
import { Dispatcher } from "../src/events/index.ts";
import { Fakes as DispatcherFakes } from "../src/events/fake.ts";
import { App, Context, type AppConfig } from "../src/foundation/context.ts";
import {
  batch,
  bulk,
  databaseQueue,
  defineCallback,
  dispatch,
  job,
  queueTables,
  registerQueue,
  work,
  consoleSink,
  type QueueConfig,
} from "../src/queue/index.ts";

const DATABASE_URL = "mysql://root@127.0.0.1:33062/chirper_ts_r8_queue";

const appConfig: AppConfig = {
  env: "local",
  debug: false,
  key: undefined,
  url: "http://localhost",
  database: {},
  host: "0.0.0.0",
  port: 0,
};

const queueConfig: QueueConfig = {
  default: "database",
  connections: { database: databaseQueue(), sync: { driver: "sync" } },
  failed: { driver: "database", table: "failed_jobs" },
  batches: { table: "job_batches", jobsTable: "job_batch_jobs" },
};

class QueueUser extends Model {
  static override table = "queue_users";
  declare id: number;
  declare name: string;
}

class DbOk {}
job(DbOk, { name: "DbOk", handle: async () => {} });

let dbFailed = 0;
class DbFail {}
job(DbFail, {
  name: "DbFail",
  tries: 1,
  handle: async () => {
    dbFailed += 1;
    throw new Error("db-fail");
  },
});

let greeted = 0;
class GreetUser {
  user!: QueueUser;
}
job(GreetUser, {
  name: "GreetUser",
  fields: [{ name: "user", model: QueueUser }],
  handle: async () => {
    greeted += 1;
  },
});

let batchThen = 0;
const batchDone = defineCallback({
  name: "DbBatchDone",
  then: () => {
    batchThen += 1;
  },
  finally: () => {
    batchThen += 10;
  },
  catch: () => {
    batchThen += 100;
  },
});

function run<T>(fn: () => Promise<T>): Promise<T> {
  const app = new App(appConfig);
  registerCache(app.services);
  app.services.instance(DatabaseManager, new DatabaseManager([db], db.name));
  app.services.instance(Dispatcher, new Dispatcher(new DispatcherFakes()));
  registerQueue(app.services, queueConfig, false);
  return Context.create(app, undefined).scope(fn);
}

before(async () => {
  db.configure({ ...configFromEnv({ DATABASE_URL }), maxConnections: 4 });
  await db.execute("drop table if exists job_batch_jobs, job_batches, failed_jobs, jobs, queue_users, queue_notes");
  await db.transaction(async (tx) => {
    await queueTables().migrate(tx);
  });
  await db.execute("create table queue_users (id bigint unsigned not null primary key, name varchar(255) not null)");
  await db.execute("create table queue_notes (id bigint unsigned not null primary key)");
});

after(async () => {
  await db.execute("drop table if exists job_batch_jobs, job_batches, failed_jobs, jobs, queue_users, queue_notes");
  await db.close();
});

test("queue tables match the Rust MySQL migration", async () => {
  const columns = await db.query(
    "select table_name as t from information_schema.tables where table_schema = database() and table_name in ('jobs', 'failed_jobs', 'job_batches', 'job_batch_jobs') order by table_name",
  );
  assert.deepEqual(columns.map((row) => row.t), ["failed_jobs", "job_batch_jobs", "job_batches", "jobs"]);
  const jobId = await db.query(
    "select column_type as t from information_schema.columns where table_schema = database() and table_name = 'failed_jobs' and column_name = 'job_id'",
  );
  assert.equal(jobId[0]?.t, "varchar(36)");
});

test("a push stores the payload, and a rolled-back transaction drops it", async () => {
  await run(async () => {
    await dispatch(new DbOk()).onConnection("database").send();
  });
  const stored = await db.query("select payload from jobs");
  assert.equal(stored.length, 1);
  const text = String(stored[0]!.payload);
  assert.equal(text.includes(" "), false);
  const parsed = JSON.parse(text) as { version: number; job: string; data: unknown };
  assert.equal(parsed.version, 1);
  assert.equal(parsed.job, "DbOk");
  assert.deepEqual(parsed.data, {});
  await db.execute("delete from jobs");

  await run(async () => {
    await assert.rejects(
      () =>
        db.transaction(async () => {
          await db.execute("insert into queue_notes (id) values (1)");
          await dispatch(new DbOk()).onConnection("database").send();
          throw new Error("rollback");
        }),
      /rollback/,
    );
  });
  const notes = await db.query("select count(*) as c from queue_notes");
  const jobs = await db.query("select count(*) as c from jobs");
  assert.equal(Number(notes[0]!.c), 0);
  assert.equal(Number(jobs[0]!.c), 0);
});

test("after commit the job is visible, and bulk inserts every payload", async () => {
  await run(async () => {
    await db.transaction(async () => {
      await dispatch(new DbOk()).onConnection("database").send();
    });
  });
  const one = await db.query("select count(*) as c from jobs");
  assert.equal(Number(one[0]!.c), 1);
  await db.execute("delete from jobs");
  await run(async () => {
    await bulk([new DbOk(), new DbOk()]).onConnection("database").send();
  });
  const two = await db.query("select count(*) as c from jobs");
  assert.equal(Number(two[0]!.c), 2);
  await db.execute("delete from jobs");
});

test("reserve, release, and a renewal after release is lost", async () => {
  await run(async () => {
    await dispatch(new DbOk()).onConnection("database").send();
    const driver = await Context.expect("test").services().built((await import("../src/queue/manager.ts")).QueueManager)!.driver("database");
    const reserved = await driver.reserve(["default"]);
    assert.ok(reserved);
    assert.equal(reserved!.attempts(), 1);
    await reserved!.release(0);
    assert.equal(await reserved!.renew(), "lost");
    const sizes = await driver.sizes!("default");
    assert.equal(sizes?.pending, 1);
    assert.equal(sizes?.reserved, 0);
    await driver.clear("default");
  });
});

test("a failed job is stored, and a missing model deletes the job", async () => {
  dbFailed = 0;
  await run(async () => {
    await dispatch(new DbFail()).onConnection("database").send();
    await work({ connection: "database", stopWhenEmpty: true, sleepMs: 1 }, consoleSink(true));
  });
  assert.equal(dbFailed, 1);
  const failed = await db.query("select error from failed_jobs");
  assert.equal(failed.length, 1);
  assert.match(String(failed[0]!.error), /db-fail/);
  const left = await db.query("select count(*) as c from jobs");
  assert.equal(Number(left[0]!.c), 0);
  await db.execute("delete from failed_jobs");

  greeted = 0;
  await db.execute("insert into queue_users (id, name) values (1, 'Ada')");
  await run(async () => {
    const user = QueueUser.hydrate({ id: 1, name: "Ada" });
    const greet = new GreetUser();
    greet.user = user;
    await dispatch(greet).onConnection("database").send();
  });
  await db.execute("delete from queue_users");
  await run(async () => {
    await work({ connection: "database", stopWhenEmpty: true, sleepMs: 1 }, consoleSink(true));
  });
  assert.equal(greeted, 0);
  const gone = await db.query("select count(*) as c from jobs");
  assert.equal(Number(gone[0]!.c), 0);
});

test("a batch runs then and finally, and an empty batch does it immediately", async () => {
  batchThen = 0;
  await run(async () => {
    await batch([]).then(batchDone({})).finally(batchDone({})).send();
    assert.equal(batchThen, 11);
    batchThen = 0;
    await batch([new DbOk()]).then(batchDone({})).finally(batchDone({})).onConnection("database").send();
    await work({ connection: "database", stopWhenEmpty: true, sleepMs: 1 }, consoleSink(true));
    assert.equal(batchThen, 11);
  });
  const pending = await db.query("select pending_jobs, failed_jobs from job_batches");
  assert.ok(pending.every((row) => Number(row.pending_jobs) === 0));
  await db.execute("delete from job_batch_jobs");
  await db.execute("delete from job_batches");
  await db.execute("delete from jobs");
});

test("a delayed job counts as delayed, not pending", async () => {
  await run(async () => {
    await dispatch(new DbOk()).onConnection("database").delay(60_000).send();
    const driver = await Context.expect("test").services().built((await import("../src/queue/manager.ts")).QueueManager)!.driver("database");
    const sizes = await driver.sizes!("default");
    assert.equal(sizes?.delayed, 1);
    assert.equal(sizes?.pending, 0);
    await driver.clear("default");
  });
});
