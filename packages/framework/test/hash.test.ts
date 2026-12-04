// Password hashing from `laravel-rust-core` `src/hash/tests.rs` and `laravel-rust` `tests/hashing.rs`.
import assert from "node:assert/strict";
import { inspect } from "node:util";
import test from "node:test";
import { Application, type AppConfig } from "../src/foundation/index.ts";
import {
  check,
  hashingFromEnv,
  make,
  MAX_PASSWORD_BYTES,
  needsRehash,
  Password,
  PasswordHash,
  PasswordTooLong,
} from "../src/hash/index.ts";
import { KEY } from "./session-support.ts";

const PHP_2Y = "$2y$04$a00sXhTyLarJluVqJv6oIe39zZcRUDrmRAo3aeIuOn4SVlee0IjP2";
const PHP_2B = "$2b$04$abcdefghijklmnopqrstuuq8DwlpszTVmH1ckl/VPV38Vwtq3col2";
const PHP_LONG = "$2y$04$3TvZ7w7aj8oYRam51lfLJuIPRKDdK87PweCFSEONM2VjNL9cLDrB.";

function rounds(config: AppConfig, cost: number): AppConfig {
  return { ...config, key: KEY, env: "testing", url: "http://localhost", hashing: { rounds: cost }, debug: true };
}

test("PHP bcrypt hashes verify, including a password bcrypt truncates at 72 bytes", async () => {
  const php2a = PHP_2B.replace("$2b$", "$2a$");
  for (const hash of [PHP_2Y, PHP_2B, php2a]) {
    assert.equal(await check("secret-password", hash), true, hash);
    assert.equal(await check("secret-passwore", hash), false, hash);
  }

  const first72 = "a".repeat(72);
  assert.equal(await check(`${first72}TAIL-ONE`, PHP_LONG), true);
  assert.equal(await check(`${first72}OTHER`, PHP_LONG), true);
  assert.equal(await check("a".repeat(71), PHP_LONG), false);

  const truncated = PHP_2Y.slice(0, 59);
  const argon = "$argon2id$v=19$m=65536,t=4,p=1$c29tZXNhbHQ$RdescudvJCsgt3ub+b+dWRWJTmaaJObG";
  const buggy = PHP_2B.replace("$2b$", "$2x$");
  const badCost = PHP_2Y.replace("$04$", "$99$");
  for (const hash of ["", "secret-password", truncated, argon, buggy, badCost]) {
    assert.equal(await check("secret-password", hash), false, hash);
  }
});

test("make stores a $2y$ hash at the configured cost and redacts it", async () => {
  const app = Application.configure()
    .withConfig((config) => rounds(config, 4))
    .withRouting((routing) => {
      routing.routes((route) => {
        route.get("/make", async () => {
          const first = await make("secret-password");
          const second = await make(Password.from("secret-password"));
          assert.equal(first.asString().length, 60);
          assert.ok(first.asString().startsWith("$2y$04$"), first.asString());
          assert.notEqual(first.asString(), second.asString());
          assert.equal(await check("secret-password", first), true);
          assert.equal(await check("other-password", first), false);
          assert.equal(needsRehash(first), false);
          assert.equal(needsRehash(PHP_2B), true);
          assert.equal(needsRehash("$2y$05$a00sXhTyLarJluVqJv6oIe39zZcRUDrmRAo3aeIuOn4SVlee0IjP2"), true);
          assert.equal(needsRehash(""), true);
          assert.equal(needsRehash("secret-password"), true);
          assert.equal(inspect(first), "PasswordHash([redacted])");
          assert.equal(inspect(Password.from("secret-password")), "Password([redacted])");
          assert.equal(inspect(PasswordHash.from(PHP_2Y)), "PasswordHash([redacted])");

          const accented = "é".repeat(36);
          assert.equal(new TextEncoder().encode(accented).byteLength, MAX_PASSWORD_BYTES);
          const hashed = await make(accented);
          assert.equal(await check(accented, hashed), true);
          return new Response("ok");
        });
      });
    })
    .create();

  const response = await app.handle(new Request("http://localhost/make"));
  assert.equal(response.status, 200, await response.text());
});

test("a password longer than 72 bytes is a 422", async () => {
  const app = Application.configure()
    .withConfig((config) => rounds(config, 4))
    .withRouting((routing) => {
      routing.routes((route) => {
        route.get("/long", async () => {
          await make(`${"é".repeat(36)}a`);
          return new Response("hashed");
        });
      });
    })
    .create();

  const response = await app.handle(new Request("http://localhost/long"));
  assert.equal(response.status, 422);
  assert.match(await response.text(), /The password may not be longer than 72 bytes/);
  const error = new PasswordTooLong();
  assert.equal(error.status, 422);
});

test("the default cost is 12 and an illegal cost refuses to start", async () => {
  assert.equal(hashingFromEnv(undefined).rounds, 12);
  assert.equal(hashingFromEnv("").envError, undefined);
  for (const value of ["3", "32", "twelve"]) {
    const parsed = hashingFromEnv(value);
    assert.equal(parsed.rounds, 12);
    assert.match(parsed.envError ?? "", /BCRYPT_ROUNDS/);
    assert.throws(
      () => Application.configure().withConfig((config) => ({ ...config, hashing: parsed })).create(),
      /BCRYPT_ROUNDS/,
    );
  }

  assert.throws(
    () => Application.configure().withConfig((config) => ({ ...config, hashing: { rounds: 40 } })).create(),
    /the application's password hashing is invalid: bcrypt's rounds must be between 4 and 31, not 40/,
  );

  const app = Application.configure()
    .withConfig((config) => ({ ...rounds(config, 12) }))
    .withRouting((routing) => {
      routing.routes((route) => {
        route.get("/cost", async () => new Response((await make("secret-password")).asString()));
      });
    })
    .create();
  const hash = await (await app.handle(new Request("http://localhost/cost"))).text();
  assert.ok(hash.startsWith("$2y$12$"), hash);
});
