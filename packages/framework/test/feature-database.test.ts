/**
 * Behaviour from `laravel-rust-0.1.4/tests/feature_database.rs`.
 * mysql://root@127.0.0.1:33062/chirper_ts_r9_feature
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { configFromEnv, db, detectDriver, listen, runMigrations } from "../src/db/index.ts";
import { Application } from "../src/foundation/index.ts";
import { json } from "../src/http/index.ts";
import { ShareFeatures, currentUser, everyone, featureTable } from "../src/feature/index.ts";
import {
  ButtonColor,
  Customer,
  Member,
  configure,
  customer,
  newApi,
  purchaseButton,
  request,
  resolutions,
} from "./feature-support.ts";

const DATABASE_URL = "mysql://root@127.0.0.1:33062/chirper_ts_r9_feature";

function databaseApp() {
  return withFeaturesTable(
    configure()
      .withEnv("FEATURE_STORE", "database")
      .withConfig((config) => ({ ...config, database: { DATABASE_URL } })),
  );
}

function withFeaturesTable(builder: ReturnType<typeof configure>) {
  return builder.withMigrations([featureTable()]).create();
}

async function reset(): Promise<void> {
  await db.execute("drop table if exists features, migrations");
  await runMigrations([featureTable()]);
}

async function statement(sql: string): Promise<void> {
  await db.execute(sql);
}

async function hasRow(match: Record<string, string>): Promise<boolean> {
  const keys = Object.keys(match);
  const rows = await db.query(
    `select * from \`features\` where ${keys.map((key) => `\`${key}\` = ?`).join(" and ")}`,
    keys.map((key) => match[key]!),
  );
  return rows.length > 0;
}

async function countRows(): Promise<number> {
  const rows = await db.query("select count(*) as c from `features`");
  return Number(rows[0]?.c ?? 0);
}

before(async () => {
  db.configure({ ...configFromEnv({ DATABASE_URL }), driver: detectDriver({ DATABASE_URL }) });
  await reset();
});

after(async () => {
  await db.execute("drop table if exists features, migrations").catch(() => undefined);
  await db.close();
});

test("values are rows of json keyed by name and scope", async () => {
  await reset();
  const application = databaseApp();
  await rowsContract(application);
});

async function rowsContract(application: Application): Promise<void> {
  const color = await application.scope(async () => new Member(1).features().value(purchaseButton));
  assert.equal(color, ButtonColor.SeafoamGreen);
  assert.equal(
    await hasRow({ name: "purchase-button", scope: "members|1", value: '"seafoam-green"' }),
    true,
  );
  assert.equal(await application.scope(async () => new Member(1).features().value(purchaseButton)), color);
  assert.equal(await resolutions(application), 1);

  await application.scope(async () => new Member(1).features().deactivate(purchaseButton));
  assert.equal(await hasRow({ scope: "members|1", value: "false" }), true);
  await application.scope(async () =>
    new Member(1).features().activateWith(purchaseButton, ButtonColor.TartOrange),
  );
  assert.equal(await hasRow({ scope: "members|1", value: '"tart-orange"' }), true);
  await application.scope(async () => new Member(1).features().forget(purchaseButton));
  assert.equal(await countRows(), 0);
}

test("a stored value that no longer decodes is resolved again", async () => {
  await reset();
  const application = databaseApp();
  await application.scope(async () => new Member(1).features().value(purchaseButton));
  await statement("UPDATE features SET value = '\"magenta\"'");
  const color = await application.scope(async () => new Member(1).features().value(purchaseButton));
  assert.equal(color, ButtonColor.SeafoamGreen);
  assert.equal(await resolutions(application), 2);
  assert.equal(await hasRow({ scope: "members|1", value: '"seafoam-green"' }), true);
  assert.equal(await countRows(), 1);
});

test("everyone updates stored rows and forget deletes them", async () => {
  await reset();
  const application = databaseApp();
  for (const id of [1, 2]) {
    await application.scope(async () => new Member(id).features().value(purchaseButton));
  }
  await application.scope(async () => everyone().activateWith(purchaseButton, ButtonColor.BlueSapphire));
  for (const scope of ["members|1", "members|2"]) {
    assert.equal(await hasRow({ scope, value: '"blue-sapphire"' }), true);
  }
  assert.equal(await countRows(), 2);
  assert.equal(
    await application.scope(async () => new Member(2).features().value(purchaseButton)),
    ButtonColor.BlueSapphire,
  );
  await application.scope(async () => everyone().forget(purchaseButton));
  assert.equal(await countRows(), 0);
});

test("purge keeps defined features with except-defined", async () => {
  await reset();
  const application = databaseApp();
  await application.scope(async () => new Member(2).features().active(newApi));
  await statement("INSERT INTO features (name, scope, value) VALUES ('retired', 'members|2', 'true')");
  await statement("INSERT INTO features (name, scope, value) VALUES ('removed', 'members|2', 'true')");

  const purged = await application.command("feature:purge removed");
  purged.assertSuccessful().assertErrorOutputContains("Feature `removed` purged.");
  assert.ok(!purged.errorOutput().includes("isn't defined"), purged.errorOutput());
  (await application.command("feature:purge --except-defined"))
    .assertSuccessful()
    .assertErrorOutputContains("Feature `retired` purged.");
  assert.equal(await hasRow({ name: "retired" }), false);
  assert.equal(await hasRow({ name: "new_api" }), true);
});

test("users are stored under their type name and id", async () => {
  await reset();
  const application = databaseApp();
  const response = await request(application, "/early-access", { user: customer(1) });
  assert.equal(await response.text(), "true");
  assert.equal(await hasRow({ name: "early_access", scope: "Customer|1", value: "true" }), true);
});

test("share_features reads every stored value with one query", async () => {
  await reset();
  const application = withFeaturesTable(
    configure()
      .withEnv("FEATURE_STORE", "database")
      .withConfig((config) => ({ ...config, database: { DATABASE_URL } }))
      .withRouting((routing) => {
        routing.routes((route) => {
          route.get("/shared-features", async () => {
            const user = currentUser<Customer>();
            if (user === undefined) throw new Error("expected a customer");
            return json(await user.features().all());
          }).middleware(new ShareFeatures(Customer));
        });
      }),
  );
  let reads = 0;
  listen((query) => {
    if (query.sql.includes("select `name`") && query.sql.includes("from `features`")) reads += 1;
  });
  const expected = { "checkout-color": "tart-orange", early_access: true, welcome_tour: false };

  const first = await request(application, "/shared-features", { user: customer(1) });
  assert.deepEqual(await first.json(), expected);
  assert.equal(reads, 1, "misses resolve after one read");
  for (const [name, scope] of [
    ["checkout-color", "Customer|1"],
    ["early_access", "Customer|1"],
    ["welcome_tour", "Customer|1"],
    ["maintenance_banner", "__laravel_global"],
    ["read_only", "__laravel_global"],
  ] as const) {
    assert.equal(await hasRow({ name, scope }), true, `${name} ${scope}`);
  }
  const resolved = await resolutions(application);

  const second = await request(application, "/shared-features", { user: customer(1) });
  assert.deepEqual(await second.json(), expected);
  assert.equal(reads, 2, "stored values take one read");
  assert.equal(await resolutions(application), resolved, "stored values don't resolve again");
});

test("the database store is the default", async () => {
  await reset();
  const application = configure()
    .withConfig((config) => ({
      ...config,
      env: "testing",
      debug: true,
      database: { DATABASE_URL },
      features: { store: { kind: "database" as const }, table: "features" },
    }))
    .withMigrations([featureTable()])
    .create();
  await application.scope(async () => new Member(2).features().active(newApi));
  assert.equal(await hasRow({ name: "new_api", scope: "members|2" }), true);
});

test("a missing features table fails the first check not the boot", async () => {
  await db.execute("drop table if exists features, migrations");
  const application = configure()
    .withConfig((config) => ({
      ...config,
      env: "testing",
      debug: true,
      database: { DATABASE_URL },
      features: { store: { kind: "database" as const }, table: "features" },
    }))
    .create();
  await application.boot();
  await assert.rejects(
    () => application.scope(async () => new Member(2).features().active(newApi)),
    (error: unknown) => {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
      const message = `${error instanceof Error ? error.message : String(error)} ${cause}`;
      assert.match(message, /features/i);
      assert.match(message, /exist|1146|doesn't exist|Unknown table/i);
      return true;
    },
  );
});
