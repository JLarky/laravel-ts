// Port of `laravel-rust-0.1.4/tests/storage.rs` (local, read-through, fakes; no S3/Cloud).
import assert from "node:assert/strict";
import { link, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import process from "node:process";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { AppError } from "../src/storage/app-error.ts";
import {
  InvalidPath,
  NotFound,
  TooLarge,
} from "../src/storage/error.ts";
import {
  defaultFilesystems,
  localDisk,
  readThroughDisk,
} from "../src/storage/config.ts";
import { App, Context } from "../src/foundation/context.ts";
import type { AppConfig } from "../src/foundation/config.ts";
import { StorageManager } from "../src/storage/manager.ts";
import type { FilesystemsConfig } from "../src/storage/config.ts";

const appConfig: AppConfig = {
  env: "testing",
  debug: false,
  url: "http://localhost",
  database: {},
  host: "0.0.0.0",
  port: 8000,
};

function withContext<T>(fn: () => Promise<T>): Promise<T> {
  return Context.create(new App(appConfig), undefined).scope(fn);
}

async function collect(gen: AsyncGenerator<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const entry of gen) out.push(entry);
  return out;
}

function fixtureRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "storage-test-"));
}

function fixtureConfig(): FilesystemsConfig {
  const config = defaultFilesystems();
  config.disks.set("primary", localDisk("primary"));
  config.disks.set("fallback", localDisk("fallback"));
  config.disks.set("through", readThroughDisk("primary", "fallback"));
  config.disks.set(
    "no-copy",
    readThroughDisk("primary", "fallback", "disabled"),
  );
  config.disks.set(
    "strict",
    readThroughDisk("primary", "fallback", "required"),
  );
  return config;
}

test("lookup is lazy and validates cycles", async () => {
  const root = await fixtureRoot();
  const manager = new StorageManager(fixtureConfig(), root);
  manager.disk("through");
  assert.throws(() => manager.disk("unknown"), (e) => e instanceof AppError && String(e).includes("isn't defined"));
  const cyclic = defaultFilesystems();
  cyclic.disks.set("a", readThroughDisk("b", "local"));
  cyclic.disks.set("b", readThroughDisk("a", "local"));
  assert.throws(() => new StorageManager(cyclic, root).disk("a"));
  await rm(root, { recursive: true, force: true });
});

test("local files metadata json limits and directories", async () => {
  const root = await fixtureRoot();
  await withContext(async () => {
  const manager = new StorageManager(fixtureConfig(), root);
  const disk = manager.disk("primary");
  await disk.put("reports/one.json", `{"count":2}`);
  await disk.put("hello.txt", "hello");
  assert.equal(new TextDecoder().decode(await disk.get("hello.txt")), "hello");
  assert.equal(await disk.size("hello.txt"), 5);
  assert.equal(await disk.mimeType("hello.txt"), "text/plain");
  assert.ok(await disk.lastModified("hello.txt"));
  assert.deepEqual(await disk.json<{ count: number }>("reports/one.json"), { count: 2 });
  const tooLarge = await disk.getWithLimit("hello.txt", 4).catch((e) => e);
  assert.ok(tooLarge instanceof AppError && tooLarge.is(TooLarge));
  assert.equal(new TextDecoder().decode(await disk.getWithLimit("hello.txt", 5)), "hello");
  const absent = await disk.get("absent").catch((e) => e);
  assert.ok(absent instanceof AppError && absent.is(NotFound));
  assert.ok(await disk.missing("absent"));
  assert.deepEqual(await collect(disk.files("")), ["hello.txt"]);
  assert.deepEqual(await collect(disk.directories("")), ["reports"]);
  let files = await collect(disk.allFiles(""));
  files.sort();
  assert.deepEqual(files, ["hello.txt", "reports/one.json"]);
  await disk.makeDirectory("empty/child");
  let dirs = await collect(disk.allDirectories(""));
  dirs.sort();
  assert.deepEqual(dirs, ["empty", "empty/child", "reports"]);
  await disk.deleteDirectory("reports");
  await disk.delete("hello.txt");
  await disk.delete("hello.txt");
  await disk.deleteDirectory("absent");
  await assert.rejects(() => disk.deleteDirectory(""), (e) => e instanceof AppError);
  });
  await rm(root, { recursive: true, force: true });
});

test("invalid paths are rejected", async () => {
  const root = await fixtureRoot();
  await withContext(async () => {
  const disk = new StorageManager(fixtureConfig(), root).disk("primary");
  for (const bad of ["../outside", "/absolute", "real/../../x", "a\\b", "bad\0name"]) {
    const err = await disk.put(bad, "no").catch((e) => e);
    assert.ok(err instanceof AppError && err.is(InvalidPath));
    assert.ok(err.is(InvalidPath));
    const path = err.downcast(InvalidPath)!.path;
    assert.equal(path, bad);
  }
  });
  await rm(root, { recursive: true, force: true });
});

test("S3 disk without feature errors like Rust", () => {
  const root = "/tmp";
  const config = defaultFilesystems();
  config.disks.set("s3", {
    driver: "s3",
    config: { bucket: "b", region: "us-east-1" },
  });
  const manager = new StorageManager(config, root);
  assert.throws(
    () => manager.disk("s3"),
    (e) => e instanceof AppError && String(e).includes("enable the `s3` feature"),
  );
});

test("local confinement rejects symlink escapes and identity aliases", async () => {
  if (process.platform === "win32") return;
  const root = await fixtureRoot();
  await withContext(async () => {
    const manager = new StorageManager(fixtureConfig(), root);
    const disk = manager.disk("primary");
    await disk.put("real/file.txt", "safe");
    const outside = await mkdtemp(path.join(tmpdir(), "storage-outside-"));
    await writeFile(path.join(outside, "secret.txt"), "secret");
    await symlink(outside, path.join(root, "primary", "escape"));
    assert.ok(await disk.get("escape/secret.txt").catch((e) => e instanceof AppError));
    assert.ok(await disk.put("escape/secret.txt", "overwrite").catch((e) => e instanceof AppError));
    assert.ok(await disk.delete("escape/secret.txt").catch((e) => e instanceof AppError));
    assert.equal(await readFile(path.join(outside, "secret.txt"), "utf8"), "secret");
    await symlink("real", path.join(root, "primary", "alias"));
    assert.ok(await disk.moveTo("real/file.txt", "alias/file.txt").catch((e) => e));
    await link(
      path.join(root, "primary", "real", "file.txt"),
      path.join(root, "primary", "hardlink"),
    );
    assert.ok(await disk.copy("real/file.txt", "hardlink").catch((e) => e));
    const alias = await manager.build({ driver: "local", config: { root: path.join(root, "primary") } });
    assert.ok(await disk.moveToDisk(alias, "real/file.txt").catch((e) => e));
    assert.equal(new TextDecoder().decode(await disk.get("real/file.txt")), "safe");
    for (const bad of ["../outside", "/absolute", "real/../../escape", "real\\file", "bad\0name"]) {
      const invalid = await disk.put(bad, "no").catch((e) => e);
      assert.ok(invalid instanceof AppError && invalid.is(InvalidPath));
      assert.equal(invalid.status, 500);
      assert.ok((await disk.get(bad).catch((e) => e)) instanceof AppError);
    }
    await rm(outside, { recursive: true, force: true });
  });
  await rm(root, { recursive: true, force: true });
});

test("fakes are isolated", async () => {
  const root = await fixtureRoot();
  await withContext(async () => {
  const manager = new StorageManager(fixtureConfig(), root);
  const primary = await manager.fake("primary");
  await primary.put("file", "one");
  await primary.assertContents("file", "one");
  manager.disk("primary");
  await assert.rejects(() => manager.fake("primary"));
  });
  await rm(root, { recursive: true, force: true });
});